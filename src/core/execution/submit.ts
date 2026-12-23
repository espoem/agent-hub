/** What the entries of the hub do with runs: write one down, wait for it, stop it, answer its question. */
import type { DatabaseSync } from 'node:sqlite';
import { explain } from './explain';
import { isTerminal, nextAttempt, type Run, type Wait } from './run';
import { readRun, StaleRunError, updateRun } from './schema';
import { currentStep, recordUser } from './trace';

export type RunStatus = {
	id: string;
	/** What the run waits for, or null while the hub or the agent works on it. */
	waitsFor: Wait | 'answer' | null;
	text: string;
	needsUser: boolean;
};

export function statusOf(db: DatabaseSync, run: Run): RunStatus {
	const step = currentStep(db, run);
	const waitsFor =
		run.state === 'needs_input'
			? 'answer'
			: step?.do === 'wait' && step.for !== 'agent'
				? step.for
				: null;
	const { now, needsUser } = explain(run, step);
	return { id: run.id, waitsFor, text: now, needsUser };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads the run again when the hub changed it meanwhile. `change` returns null when there is nothing to do. */
function changeRun(db: DatabaseSync, id: string, change: (run: Run) => Run | null): boolean {
	for (;;) {
		const run = readRun(db, id);
		const after = change(run);
		if (after === null) return false;
		try {
			updateRun(db, run, after);
			return true;
		} catch (error) {
			if (!(error instanceof StaleRunError)) throw error;
		}
	}
}

/** The work saved so far stays. */
export function cancelRun(db: DatabaseSync, id: string): boolean {
	const asked = changeRun(db, id, (run) =>
		isTerminal(run.state) || run.stop !== null ? null : { ...run, stop: 'cancel' },
	);
	if (asked) recordUser(db, readRun(db, id), { do: 'cancel' });
	return asked;
}

/** Answers all open questions about blocked hosts. Only a person may do that. */
export function answerRun(
	db: DatabaseSync,
	id: string,
	decision: 'allow_run' | 'allow_repo' | 'deny',
): boolean {
	db.exec('BEGIN IMMEDIATE');
	try {
		const answered = changeRun(db, id, (run) =>
			run.state !== 'needs_input'
				? null
				: decision === 'deny'
					? { ...run, state: 'failed', failure: 'input_denied' }
					: nextAttempt(run),
		);
		if (answered) {
			db.prepare(
				"UPDATE approvals SET decision = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE run_id = ? AND decision IS NULL",
			).run(decision, id);
			recordUser(db, readRun(db, id), { do: decision });
		}
		db.exec('COMMIT');
		return answered;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

/**
 * Returns when the run is settled. It never gives up by itself: a run that waits is not a failed one. Each change
 * of its status goes to `onStatus`, and an aborted `signal` stops the run.
 */
export async function follow(
	db: DatabaseSync,
	id: string,
	{
		signal,
		onStatus,
		pollMs,
	}: { signal?: AbortSignal; onStatus: (status: RunStatus) => void; pollMs: number },
): Promise<Run> {
	let last = '';
	for (;;) {
		if (signal?.aborted) cancelRun(db, id);
		const run = readRun(db, id);
		if (isTerminal(run.state)) return run;
		const status = statusOf(db, run);
		if (status.text !== last) onStatus(status);
		last = status.text;
		await pause(pollMs);
	}
}
