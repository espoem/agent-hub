/** What a person or an agent is told about a run. Total: every state and every action has a sentence. */
import type { Action, Run, Wait } from './run';

export type Explanation = {
	now: string;
	/** Only a person can move the run on. */
	needsUser: boolean;
};

const WAITING: Record<Wait | 'agent' | 'answer', Explanation> = {
	memory: { now: 'Waits until another run returns its memory.', needsUser: false },
	harness_busy: { now: 'Waits for another run on the same account to end.', needsUser: false },
	harness_missing: {
		now: 'Waits until its CLI is in the VM image.',
		needsUser: true,
	},
	login: { now: 'Waits for a login or an API key of its harness.', needsUser: true },
	preparing: {
		now: 'Waits until the image for its VM is ready. The first time takes minutes.',
		needsUser: false,
	},
	no_vm: { now: 'A VM cannot be made here. The hub keeps trying.', needsUser: true },
	credit: { now: 'Waits for credit on the account of its harness.', needsUser: true },
	quota: { now: 'Waits until the quota of its harness returns.', needsUser: false },
	model: { now: 'Waits for a model that its harness offers.', needsUser: true },
	consent: { now: 'Waits for permission to use this account unattended.', needsUser: true },
	agent: { now: 'The agent is working.', needsUser: false },
	answer: { now: 'Waits for an answer about a blocked host. Nothing is running.', needsUser: true },
};

/** What the user types to let the run go on. The hub cannot do it for them. */
const COMMANDS: Partial<Record<Wait | 'agent' | 'answer', (run: Run) => string>> = {
	consent: (run) => `--allow-unattended ${run.cli}`,
	login: (run) => `--save-key ${run.cli}`,
	answer: (run) => `--allow-hosts ${run.id}" or "npm run hub -- --deny-hosts ${run.id}`,
};
const waiting = (run: Run, reason: Wait | 'agent' | 'answer'): Explanation => {
	const { now, needsUser } = WAITING[reason];
	const command = COMMANDS[reason]?.(run);
	return { now: command ? `${now} Run "npm run hub -- ${command}".` : now, needsUser };
};

const DOING: Record<Exclude<Action['do'], 'wait' | 'none' | 'settle'>, string> = {
	open_place: 'Prepares a VM.',
	start_place: 'Starts the stopped VM again.',
	resize_place: 'Gives the VM more memory.',
	reserve_session: 'Reserves a session id.',
	import_session: 'Moves the saved session into the VM.',
	start_agent: 'Starts the agent.',
	stop_agent: 'Stops the agent.',
	checkpoint: 'Copies unfinished work and the session to the host.',
	save: 'Copies the work and the session to the host.',
	verify: 'Runs the checks on the saved work.',
	next_attempt: 'Tries again from the last saved work.',
	ask: 'Writes a question about a blocked host.',
	close_place: 'Removes the VM. Everything in it is saved.',
};

const FAILED: Record<NonNullable<Run['failure']>, string> = {
	place_unavailable: 'The VM stopped answering. It is kept, because it may hold unsaved work.',
	agent_error: 'The agent ended with an error.',
	timeout: 'The time limit passed.',
	verify_failed: 'The agent finished, but the checks failed.',
	attempts_exhausted: 'The agent died in every allowed attempt.',
	session_lost: 'The saved conversation cannot be read. The saved work is kept.',
	input_denied: 'The needed access was denied.',
};

/** Failures after which something is left that only a person can look at. */
const KEEPS_WORK = new Set<Run['failure']>(['place_unavailable', 'session_lost']);

/** `action` is the open step, or null when the hub is between two steps. */
export function explain(run: Run, action: Action | null): Explanation {
	if (run.failure !== null)
		return { now: FAILED[run.failure], needsUser: KEEPS_WORK.has(run.failure) };
	if (run.state === 'completed') return { now: 'Done. No check failed.', needsUser: false };
	if (run.state === 'canceled') return { now: 'Canceled.', needsUser: false };
	// Whatever the hub last did, this state has one meaning.
	if (run.state === 'needs_input') return waiting(run, 'answer');
	if (action === null) return { now: 'The hub decides what comes next.', needsUser: false };
	switch (action.do) {
		case 'wait':
			return waiting(run, action.for);
		case 'settle':
			return { now: `Ends as ${action.state}.`, needsUser: false };
		case 'none':
			throw new Error(`Run ${run.id} is ${run.state}, but has nothing to do.`);
		default:
			return { now: DOING[action.do], needsUser: false };
	}
}
