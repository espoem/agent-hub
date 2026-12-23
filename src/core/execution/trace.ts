/**
 * The record of what the hub did with a run and why: one row per step, readable by a person and by an agent.
 * The run id without dashes is a W3C trace id, so the agent's own telemetry joins without a mapping table.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from '../security';
import { type Explanation, explain } from './explain';
import type { Action, Observation, Run } from './run';
import { readRun } from './schema';

const traceId = (runId: string): string => runId.replaceAll('-', '');
const spanId = (runId: string, seq: number): string =>
	createHash('sha256').update(`${runId}/${seq}`).digest('hex').slice(0, 16);
export const traceparent = (runId: string, seq: number): string =>
	`00-${traceId(runId)}-${spanId(runId, seq)}-01`;

const now = () => new Date().toISOString();
type Row = {
	seq: number;
	attempt: number;
	state: Run['state'];
	actor: 'hub' | 'user';
	action: string;
	seen: string | null;
	started_at: string;
	ended_at: string | null;
	error: string | null;
	parts: string | null;
};

/** Milliseconds by part of a step, in the order in which they ran. */
export type Parts = Record<string, number>;

/** The newest steps, oldest first. */
const rows = (db: DatabaseSync, runId: string, limit: number, before = Number.MAX_SAFE_INTEGER) =>
	(
		db
			.prepare('SELECT * FROM steps WHERE run_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
			.all(runId, before, limit) as Row[]
	).toReversed();

const insert = (
	db: DatabaseSync,
	run: Run,
	seq: number,
	actor: 'hub' | 'user',
	action: object,
	seen: Observation | null,
) =>
	db
		.prepare(
			'INSERT INTO steps (run_id, seq, attempt, state, actor, action, seen, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
		)
		.run(
			run.id,
			seq,
			run.attempt,
			run.state,
			actor,
			JSON.stringify(action),
			seen && JSON.stringify(seen),
			now(),
		);

/** Written before the side effect. Waiting for the same thing again adds no row. */
export function beginStep(db: DatabaseSync, run: Run, action: Action, seen: Observation): number {
	const last = rows(db, run.id, 1)[0];
	const seq = last?.seq ?? 0;
	const same = last?.action === JSON.stringify(action) && last.attempt === run.attempt;
	if (action.do === 'wait' && same && last?.ended_at === null) return seq;
	closeWait(db, run, last);
	insert(db, run, seq + 1, 'hub', action, seen);
	return seq + 1;
}

/** Waiting ends when something else begins. Any other open step belongs to a hub that died in it. */
function closeWait(db: DatabaseSync, run: Run, last: Row | undefined): void {
	if (last?.action.startsWith('{"do":"wait"')) endStep(db, run, last.seq, null);
}

/** What a person did: canceled, answered, removed an obstacle. */
export function recordUser(db: DatabaseSync, run: Run, action: { do: string }): void {
	const last = rows(db, run.id, 1)[0];
	closeWait(db, run, last);
	const seq = (last?.seq ?? 0) + 1;
	insert(db, run, seq, 'user', action, null);
	endStep(db, run, seq, null);
}

/** An error outside any step. The same error again adds no row. */
export function recordError(db: DatabaseSync, run: Run, during: string, error: string): void {
	const last = rows(db, run.id, 1)[0];
	const action = { do: during };
	if (last?.action === JSON.stringify(action) && last.error === clean(error)) return;
	const seq = (last?.seq ?? 0) + 1;
	insert(db, run, seq, 'hub', action, null);
	endStep(db, run, seq, error);
}

const clean = (error: string) => redactSecrets(error).redacted.slice(0, 2000);

export function endStep(
	db: DatabaseSync,
	run: Run,
	seq: number,
	error: string | null,
	parts: Parts = {},
): void {
	db.prepare(
		'UPDATE steps SET ended_at = ?, error = ?, parts = ? WHERE run_id = ? AND seq = ? AND ended_at IS NULL',
	).run(
		now(),
		error && clean(error),
		Object.keys(parts).length > 0 ? JSON.stringify(parts) : null,
		run.id,
		seq,
	);
}

/** For agents: small, stable JSON. The newest steps come last; `before` reads older ones. */
export function traceJson(db: DatabaseSync, runId: string, limit = 20, before?: number) {
	const run = readRun(db, runId);
	const steps = rows(db, runId, limit, before).map((r) => ({
		seq: r.seq,
		span: spanId(runId, r.seq),
		attempt: r.attempt,
		state: r.state,
		actor: r.actor,
		action: JSON.parse(r.action) as Action,
		seen: r.seen === null ? null : (JSON.parse(r.seen) as Observation),
		ms: r.ended_at === null ? null : Date.parse(r.ended_at) - Date.parse(r.started_at),
		at: r.started_at,
		parts: r.parts === null ? null : (JSON.parse(r.parts) as Parts),
		error: r.error,
	}));
	const { id, taskId, cli, sessionId, ...facts } = run;
	return {
		run: id,
		trace: traceId(id),
		task: taskId,
		harness: cli,
		session: sessionId,
		...(trouble(steps.at(-1)) ?? explain(run, currentStep(db, run))),
		facts,
		saves: db
			.prepare(
				'SELECT attempt, commit_id AS "commit", final, created_at AS at FROM saves WHERE run_id = ? ORDER BY attempt, seq',
			)
			.all(id),
		questions: db
			.prepare('SELECT attempt, kind, subject, decision FROM approvals WHERE run_id = ?')
			.all(id),
		older: (steps[0]?.seq ?? 1) > 1 ? steps[0]?.seq : null,
		steps,
	};
}

/** Troubles that no state of the run shows. The work is safe, but only a person can end them. */
const TROUBLES: Record<string, string> = {
	close_place: 'Everything is saved, but its VM could not be removed.',
	observe: 'The VM answers, but its state cannot be read. The hub keeps trying.',
};
const trouble = (last?: { action: { do: string }; error: string | null }): Explanation | null => {
	const text = last?.error ? TROUBLES[last.action.do] : undefined;
	return text === undefined ? null : { now: text, needsUser: true };
};

/** The step the hub is in. A finished step, or one from before the last change, says nothing about now. */
export function currentStep(db: DatabaseSync, run: Run): Action | null {
	const last = rows(db, run.id, 1)[0];
	const open = last && last.ended_at === null && last.state === run.state;
	return open && last.attempt === run.attempt ? (JSON.parse(last.action) as Action) : null;
}

/** For people: one line per step. The whole error is in `traceJson`. */
export function traceText(db: DatabaseSync, runId: string): string {
	const t = traceJson(db, runId, 500);
	const lines = t.steps.map(({ at, actor, attempt, action, ms, error, parts }) => {
		const what = 'for' in action ? `${action.do} for ${action.for}` : action.do;
		const split = Object.entries(parts ?? {})
			.map(([name, took]) => `${name} ${(took / 1000).toFixed(1)}`)
			.join(', ');
		const time = ms === null ? 'not finished' : `${(ms / 1000).toFixed(1)} s`;
		return `${at.slice(11, 19)}  #${attempt}  ${(actor === 'user' ? `you: ${what}` : what).padEnd(24)} ${time}${split && ` (${split})`}${error ? `  ERROR ${error.split('\n', 1)[0]?.slice(0, 200)}` : ''}`;
	});
	return [
		`${t.run}  ${t.harness} session ${t.session ?? 'not reserved yet'}`,
		`${t.facts.state}${t.facts.failure ? ` (${t.facts.failure})` : ''}: ${t.now}${t.needsUser ? ' Needs you.' : ''}`,
		...lines,
	].join('\n');
}
