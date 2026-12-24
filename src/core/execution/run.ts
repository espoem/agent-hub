/**
 * One unattended run of an agent CLI in a devvm VM, and the only function that decides what happens next.
 *
 * The hub repeats: observe the place, call `decide`, do the one action. The same loop serves the normal
 * path and recovery after a crash of the hub, the VM or the agent, so there is no separate recovery code.
 */
import { z } from 'zod';
import { OBSTACLES } from './obstacle';

/** Source harnesses that can run unattended. The harness and its session id form one fact and never change. */
export const AGENT_CLIS = ['claude', 'opencode', 'pi', 'copilot', 'agy'] as const;
/** VM sizes in GiB. A run that hits the ceiling gets the next one. */
export const MEMORY_SIZES = [1, 2, 4, 8] as const;
export const nextSize = (memoryGiB: Run['memoryGiB']) =>
	MEMORY_SIZES.find((size) => size > memoryGiB);
export const RUN_STATES = [
	'queued',
	'active',
	'needs_input',
	'completed',
	'failed',
	'canceled',
] as const;
export const TERMINAL_STATES = ['completed', 'failed', 'canceled'] as const;
/** Every change of state the database accepts. The model check proves that exactly these happen. */
export const TRANSITIONS = {
	queued: ['active', 'failed', 'canceled'],
	active: ['queued', 'needs_input', 'completed', 'failed', 'canceled'],
	needs_input: ['queued', 'failed', 'canceled'],
	completed: [],
	failed: [],
	canceled: [],
} as const satisfies Record<(typeof RUN_STATES)[number], readonly (typeof RUN_STATES)[number][]>;
/** Why a run has not started yet. None of these ends the run. */
const WAITS = [
	'memory',
	'harness_busy',
	'harness_missing',
	'consent',
	'preparing',
	'no_vm',
	...OBSTACLES,
] as const;
export type Wait = (typeof WAITS)[number];
export const FAILURES = [
	'place_unavailable',
	'agent_error',
	'timeout',
	'verify_failed',
	'attempts_exhausted',
	'input_denied',
	'session_lost',
] as const;

const sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
const attemptNo = z.number().int().nonnegative();

/** `auto` and bare names such as `haiku` change their meaning over time. */
const MODEL_ID = /^(?!auto$)(?=.*[-/])[\w.:/-]+$/;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Durable facts. Every `*Attempt` field names the last attempt for which that fact holds. */
export const RunSchema = z
	.strictObject({
		id: z.uuid(),
		taskId: z.string().min(1),
		/** Absolute path of the user's repository on the host. */
		repo: z.string().startsWith('/'),
		cli: z.enum(AGENT_CLIS),
		state: z.enum(RUN_STATES),
		prompt: z.string().min(1),
		/** Exact model id, never an alias or a CLI default: with an empty one opencode picked a model by itself. */
		model: z.string().regex(MODEL_ID),
		/** Null states that the model has no effort levels. */
		effort: z.enum(EFFORTS).nullable(),
		baseCommit: sha,
		/** Known before the first start. Null only until agy, which picks its own ids, has reserved one. */
		sessionId: z.string().min(1).nullable(),
		attempt: attemptNo.min(1),
		maxAttempts: attemptNo.min(1),
		stop: z.enum(['cancel', 'timeout']).nullable(),
		/** Work fetched to the host and session exported, together with how the agent ended. */
		savedAttempt: attemptNo,
		/** Exit code of the saved attempt; null when the agent died without one. */
		exitCode: z.number().int().nullable(),
		/** The kernel ended the saved attempt for lack of memory. */
		outOfMemory: z.boolean(),
		memoryGiB: z.literal(MEMORY_SIZES),
		/** Kept the agent of the saved attempt from working at all. */
		obstacle: z.enum(OBSTACLES).nullable(),
		undecidedBlocks: z.number().int().nonnegative(),
		verifiedAttempt: attemptNo,
		verifyPassed: z.boolean().nullable(),
		failure: z.enum(FAILURES).nullable(),
	})
	.superRefine((run, ctx) => {
		const need = (ok: boolean, message: string) => {
			if (!ok) ctx.addIssue({ code: 'custom', message });
		};
		need((run.state === 'failed') === (run.failure !== null), 'failure is set exactly when failed');
		need(
			!['opencode', 'pi'].includes(run.cli) || /^[^/]+\/./.test(run.model),
			'opencode and pi need provider/model',
		);
		need(run.attempt <= run.maxAttempts, 'attempt exceeds maxAttempts');
		need(
			Math.max(run.savedAttempt, run.verifiedAttempt) <= run.attempt,
			'a fact refers to a future attempt',
		);
		need(
			(run.verifiedAttempt === 0) === (run.verifyPassed === null),
			'verify result without attempt',
		);
		need(
			run.sessionId !== null
				|| (run.cli === 'agy'
					&& run.attempt === 1
					&& run.savedAttempt === 0
					&& ['queued', 'failed', 'canceled'].includes(run.state)),
			'work without a session id',
		);
		need(
			!run.outOfMemory || (run.savedAttempt === run.attempt && run.exitCode === null),
			'out of memory without a saved attempt that died',
		);
		need(
			run.savedAttempt === run.attempt || (run.exitCode === null && run.obstacle === null),
			'result of an attempt that is not saved',
		);
		need(run.obstacle === null || run.exitCode !== 0, 'obstacle although the agent succeeded');
		need(run.verifiedAttempt <= run.savedAttempt, 'verified before saved');
		need(run.state !== 'completed' || run.stop === null, 'completed although stopped');
		need(run.state !== 'canceled' || run.stop === 'cancel', 'canceled by nobody');
		need(run.failure !== 'timeout' || run.stop === 'timeout', 'timeout without a time limit');
		need(
			run.undecidedBlocks === 0 || run.savedAttempt === run.attempt,
			'questions left over from an earlier attempt',
		);
		need(
			run.state !== 'needs_input'
				|| (run.savedAttempt === run.attempt && run.undecidedBlocks > 0 && run.exitCode !== null),
			'needs_input without a question or with unsaved work',
		);
		need(
			run.failure !== 'verify_failed'
				|| (run.verifiedAttempt === run.attempt && run.verifyPassed === false),
			'verify_failed without a failed verification of this attempt',
		);
		need(
			run.state !== 'completed'
				|| (run.exitCode === 0 && run.verifiedAttempt === run.attempt && run.verifyPassed === true),
			'completed without saved work and session and a passed verification',
		);
	});
export type Run = z.infer<typeof RunSchema>;

/** What the place reports now. Nothing here is remembered by the hub. */
export type Observation = {
	/** `unprepared`: made, but not set up to the end. `unusable`: several actions in a row failed. */
	place: 'absent' | 'unprepared' | 'stopped' | 'ready' | 'unusable';
	/** State of the current attempt inside the place. `lost` means started, not running, no exit code. */
	agent: 'not_started' | 'alive' | 'exited' | 'lost';
	sessionPresent: boolean;
	exportAvailable: boolean;
	checkpointDue: boolean;
	/** The VM has less memory than the run asks for. */
	tooSmall: boolean;
	/** What the host lacks for opening a place now. */
	wait: Wait | null;
};

export type Action =
	| { do: 'open_place' | 'start_place' | 'resize_place' | 'reserve_session' | 'import_session' }
	| { do: 'stop_agent' | 'save' | 'checkpoint' | 'verify' | 'close_place' | 'none' }
	| { do: 'wait'; for: Wait | 'agent' | 'answer' }
	| { do: 'start_agent'; resume: boolean }
	| { do: 'next_attempt' }
	| { do: 'ask' }
	| { do: 'settle'; state: 'completed' | 'canceled' }
	| { do: 'settle'; state: 'failed'; failure: (typeof FAILURES)[number] };

export const isTerminal = (state: Run['state']): boolean =>
	(TERMINAL_STATES as readonly string[]).includes(state);

/** Pure. Total over every run and observation. */
export function decide(run: Run, seen: Observation): Action {
	const gone = seen.place === 'absent' || seen.place === 'unusable';
	if (isTerminal(run.state)) {
		// A VM that stopped answering may hold work nobody could save. It stays for the user to look at.
		return { do: gone || run.failure === 'place_unavailable' ? 'none' : 'close_place' };
	}
	if (run.state === 'needs_input') {
		if (run.stop !== null) return stopped(run.stop);
		// Everything is saved, so a question that waits until morning holds no VM.
		return gone ? { do: 'wait', for: 'answer' } : { do: 'close_place' };
	}
	const saved = run.savedAttempt === run.attempt;
	const verdict = saved ? judge(run) : null;
	// Only the checks need a VM once everything is on the host.
	if (verdict && verdict.do !== 'verify') return verdict;
	if (seen.place === 'unusable') return fail('place_unavailable');
	if (seen.place === 'absent' || seen.place === 'unprepared') {
		if (!saved && run.stop !== null) return stopped(run.stop);
		// `active` is written before the first start, so the place vanished with an unsaved attempt in it.
		if (!saved && run.state === 'active') return retry(run);
		return seen.wait === null ? { do: 'open_place' } : { do: 'wait', for: seen.wait };
	}
	if (seen.place === 'stopped') return { do: 'start_place' };
	// The checks ran out of memory, see `supervise`. The agent has ended, so the VM can restart.
	if (verdict) return seen.tooSmall ? { do: 'resize_place' } : verdict;

	switch (seen.agent) {
		case 'not_started':
			if (run.stop !== null) return stopped(run.stop);
			// Everything is saved before an attempt starts. A run that waits holds no memory, so two cannot block each other.
			if (seen.tooSmall || (seen.wait !== null && run.state === 'queued'))
				return { do: seen.wait === null ? 'resize_place' : 'close_place' };
			if (run.sessionId === null) return { do: 'reserve_session' };
			if (!seen.sessionPresent && seen.exportAvailable) return { do: 'import_session' };
			// agy continues only conversations that it made, so a new start under the known id is impossible.
			if (!seen.sessionPresent && run.cli === 'agy') return fail('session_lost');
			return { do: 'start_agent', resume: seen.sessionPresent };
		case 'alive':
			if (run.stop !== null) return { do: 'stop_agent' };
			return seen.checkpointDue ? { do: 'checkpoint' } : { do: 'wait', for: 'agent' };
		case 'lost':
		case 'exited':
			return { do: 'save' };
	}
}

/** Work and session are on the host; only now is the result judged. */
function judge(run: Run): Action {
	if (run.stop !== null) return stopped(run.stop);
	// The agent did not get to work. That costs no attempt.
	if (run.obstacle !== null) return { do: 'next_attempt' };
	if (run.exitCode === null) return retry(run);
	if (run.exitCode === 0 && run.verifiedAttempt < run.attempt) return { do: 'verify' };
	if (run.exitCode === 0 && run.verifyPassed) return { do: 'settle', state: 'completed' };
	// Agents often exit with 0 after giving up on a blocked host, so failed checks count as well.
	if (run.undecidedBlocks > 0) return { do: 'ask' };
	return fail(run.exitCode === 0 ? 'verify_failed' : 'agent_error');
}

const retry = (run: Run): Action =>
	run.attempt < run.maxAttempts ? { do: 'next_attempt' } : fail('attempts_exhausted');
const fail = (failure: (typeof FAILURES)[number]): Action => ({
	do: 'settle',
	state: 'failed',
	failure,
});
const stopped = (stop: 'cancel' | 'timeout'): Action =>
	stop === 'cancel' ? { do: 'settle', state: 'canceled' } : fail('timeout');

/**
 * The next attempt starts clean and, after the kernel ran out of memory, in a larger VM.
 * An answered question or a removed obstacle earns one attempt more.
 */
export const nextAttempt = (run: Run): Run => ({
	...run,
	attempt: run.attempt + 1,
	maxAttempts: Math.max(run.maxAttempts, run.attempt + 1),
	state: 'queued',
	exitCode: null,
	undecidedBlocks: 0,
	outOfMemory: false,
	obstacle: null,
	memoryGiB: run.outOfMemory ? (nextSize(run.memoryGiB) ?? run.memoryGiB) : run.memoryGiB,
});
