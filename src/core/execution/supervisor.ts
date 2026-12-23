/**
 * Repeats observe, decide, act until the run is settled and its VM is gone, or until it has to wait for anything
 * but its agent. Safe to stop and start at any point.
 */
import type { DatabaseSync } from 'node:sqlite';
import {
	type Action,
	decide,
	nextAttempt,
	nextSize,
	type Observation,
	type Run,
	type Wait,
} from './run';
import {
	allowedHosts,
	finalCommit,
	openObstacle,
	readRun,
	recordCheckpoint,
	recordSave,
	type Saved,
	StaleRunError,
	updateRun,
} from './schema';
import { beginStep, endStep, type Parts, recordError, traceparent } from './trace';

/** Measures one part of a step, for example the start of the VM within `open`. */
export type Measure = <T>(part: string, work: () => Promise<T>) => Promise<T>;

/** Where an unattended run works. Every method can be repeated after a crash in the middle of it. */
export interface Place {
	observe(run: Run): Promise<Observation>;
	open(run: Run, measure: Measure): Promise<unknown>;
	start(): Promise<unknown>;
	resize(run: Run): Promise<unknown>;
	/** The empty session is on the host before this returns its id. */
	reserveSession(run: Run): Promise<string>;
	importSession(run: Run): Promise<unknown>;
	startAgent(
		run: Run,
		resume: boolean,
		traceparent: string,
		allowedHosts: string[],
		measure: Measure,
	): Promise<unknown>;
	stopAgent(run: Run): Promise<unknown>;
	save(run: Run, measure: Measure): Promise<Saved>;
	postponeCheckpoint(): void;
	verify(run: Run, commit: string): Promise<'passed' | 'failed' | 'out_of_memory'>;
	close(): Promise<unknown>;
}

export type StepListener = (
	action: Action['do'],
	milliseconds: number,
	run: Run,
	error?: string,
) => void;

/** The VM may disappear in the middle of any action. Look again, but not forever. */
const MAX_FAILURES = 5;
/** A VM short of memory can be silent for a while and still finish its work. */
const GIVE_UP_MS = 120_000;
/** Longest pause after a failed step. */
const LONG_PAUSE_MS = 10_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function supervise(
	db: DatabaseSync,
	place: Place,
	id: string,
	waitFor: (run: Run) => Wait | null = () => null,
	onStep: StepListener = () => {},
	{ pollMs = 1000, longPauseMs = LONG_PAUSE_MS, giveUpMs = GIVE_UP_MS } = {},
): Promise<Run> {
	/** Failed steps in a row. A VM that needs one start or resize after another counts too. */
	let failures = 0;
	/** Not the last success: a computer that slept in between would have used up the time before the first failure. */
	let failingSince = 0;
	const countFailure = () => {
		if (failures === 0) failingSince = performance.now();
		failures += 1;
	};
	for (;;) {
		const run = readRun(db, id);
		const started = performance.now();
		let action: Action = { do: 'none' };
		let step = 0;
		const parts: Parts = {};
		const measure: Measure = async (part, work) => {
			const from = performance.now();
			try {
				return await work();
			} finally {
				parts[part] = Math.round(performance.now() - from);
			}
		};
		const write = (change: Partial<Run>) => updateRun(db, run, { ...run, ...change });
		try {
			const seen = await place.observe(run);
			seen.wait = waitFor(run) ?? openObstacle(db, run.cli);
			if (failures >= MAX_FAILURES && seen.agent !== 'alive') {
				// Nothing can be lost where nothing has run, so that is no reason to give up.
				if (['absent', 'unprepared'].includes(seen.place)) seen.wait = 'no_vm';
				else if (performance.now() - failingSince > giveUpMs) seen.place = 'unusable';
			}
			action = decide(run, seen);
			if (action.do !== 'none') step = beginStep(db, run, action, seen);
			switch (action.do) {
				case 'none':
					return run;
				case 'wait':
					// The one who called tries again when the reason may be gone, see `driver.ts`.
					if (action.for !== 'agent') return run;
					failures = 0;
					await pause(pollMs);
					continue;
				case 'open_place':
					await place.open(run, measure);
					break;
				case 'start_place':
					await place.start();
					break;
				case 'resize_place':
					await place.resize(run);
					break;
				case 'reserve_session':
					write({ sessionId: await place.reserveSession(run) });
					break;
				case 'import_session':
					await place.importSession(run);
					break;
				case 'start_agent':
					if (run.state !== 'active') write({ state: 'active' });
					await place.startAgent(
						run,
						action.resume,
						traceparent(run.id, step),
						allowedHosts(db, run),
						measure,
					);
					break;
				case 'stop_agent':
					await place.stopAgent(run);
					break;
				case 'checkpoint':
					recordCheckpoint(db, run, await place.save(run, measure));
					break;
				case 'save':
					recordSave(db, run, await place.save(run, measure));
					break;
				case 'verify': {
					const verdict = await place.verify(run, finalCommit(db, run));
					const larger = verdict === 'out_of_memory' ? nextSize(run.memoryGiB) : undefined;
					// The checks start again in a larger VM. The agent is done, so that costs no attempt.
					if (larger) write({ memoryGiB: larger });
					else write({ verifiedAttempt: run.attempt, verifyPassed: verdict === 'passed' });
					break;
				}
				case 'next_attempt':
					write(nextAttempt(run));
					break;
				case 'ask':
					write({ state: 'needs_input' });
					break;
				case 'settle':
					write({
						state: action.state,
						failure: action.state === 'failed' ? action.failure : null,
					});
					break;
				case 'close_place':
					await place.close();
					break;
			}
			if (['start_place', 'resize_place'].includes(action.do)) countFailure();
			else failures = 0;
			endStep(db, run, step, null, parts);
		} catch (error) {
			if (step > 0) endStep(db, run, step, String(error), parts);
			// The user stopped the run meanwhile. Read it again and decide anew.
			if (error instanceof StaleRunError) continue;
			if (step === 0) recordError(db, run, 'observe', String(error));
			if (action.do === 'checkpoint') place.postponeCheckpoint();
			else countFailure();
			onStep(action.do, performance.now() - started, run, String(error));
			await pause(Math.min(500 * failures, longPauseMs));
			continue;
		}
		onStep(action.do, performance.now() - started, run);
	}
}
