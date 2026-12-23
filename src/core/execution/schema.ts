/** Tables of execution state. `run.ts` owns the rules; the constraints here repeat those that SQL can hold. */
import type { DatabaseSync } from 'node:sqlite';
import { type Obstacle, OBSTACLES, obstacleUntil } from './obstacle';
import {
	AGENT_CLIS,
	EFFORTS,
	FAILURES,
	isTerminal,
	MEMORY_SIZES,
	type Run,
	RUN_STATES,
	RunSchema,
	TERMINAL_STATES,
	TRANSITIONS,
} from './run';

/** Sandboxes of supervised runs. */
export const SANDBOXES = ['cplt', 'srt'] as const;

const oneOf = (column: string, values: readonly string[]) =>
	`CHECK (${column} IN (${values.map((v) => `'${v}'`).join(', ')}))`;

export const EXECUTION_DDL = `
CREATE TABLE runs (
  id               TEXT PRIMARY KEY CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*'),
  task_id          TEXT NOT NULL CHECK (task_id <> ''),
  repo             TEXT NOT NULL CHECK (repo LIKE '/%'),
  cli              TEXT NOT NULL ${oneOf('cli', AGENT_CLIS)},
  state            TEXT NOT NULL ${oneOf('state', RUN_STATES)},
  prompt           TEXT NOT NULL CHECK (prompt <> ''),
  model            TEXT NOT NULL CHECK (model GLOB '*[-/]*'),
  effort           TEXT ${oneOf('effort', EFFORTS)},
  base_commit      TEXT NOT NULL CHECK (length(base_commit) IN (40, 64) AND base_commit NOT GLOB '*[^0-9a-f]*'),
  session_id       TEXT CHECK (session_id <> ''),
  attempt          INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1 AND attempt <= max_attempts),
  max_attempts     INTEGER NOT NULL,
  stop             TEXT ${oneOf('stop', ['cancel', 'timeout'])},
  saved_attempt    INTEGER NOT NULL DEFAULT 0 CHECK (saved_attempt BETWEEN 0 AND attempt),
  exit_code        INTEGER,
  out_of_memory    INTEGER NOT NULL DEFAULT 0 CHECK (out_of_memory IN (0, 1)),
  memory_gib       INTEGER NOT NULL CHECK (memory_gib IN (${MEMORY_SIZES.join(', ')})),
  obstacle         TEXT ${oneOf('obstacle', OBSTACLES)},
  undecided_blocks INTEGER NOT NULL DEFAULT 0 CHECK (undecided_blocks >= 0),
  verified_attempt INTEGER NOT NULL DEFAULT 0 CHECK (verified_attempt BETWEEN 0 AND attempt),
  verify_passed    INTEGER CHECK (verify_passed IN (0, 1)),
  failure          TEXT ${oneOf('failure', FAILURES)},
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  settled_at       TEXT,
  UNIQUE (cli, session_id),
  CHECK (session_id IS NOT NULL OR (cli = 'agy' AND attempt = 1 AND saved_attempt = 0 AND state IN ('queued', 'failed', 'canceled'))),
  CHECK (out_of_memory = 0 OR (saved_attempt = attempt AND exit_code IS NULL)),
  CHECK (saved_attempt = attempt OR (exit_code IS NULL AND obstacle IS NULL)),
  CHECK (obstacle IS NULL OR exit_code IS NOT 0),
  CHECK (verified_attempt <= saved_attempt),
  CHECK (state <> 'completed' OR stop IS NULL),
  CHECK (state <> 'canceled' OR stop IS 'cancel'),
  CHECK (failure IS NOT 'timeout' OR stop IS 'timeout'),
  CHECK (undecided_blocks = 0 OR saved_attempt = attempt),
  CHECK (state <> 'needs_input' OR (saved_attempt = attempt AND undecided_blocks > 0 AND exit_code IS NOT NULL)),
  CHECK ((state = 'failed') = (failure IS NOT NULL)),
  CHECK ((verified_attempt = 0) = (verify_passed IS NULL)),
  CHECK (failure IS NULL OR failure <> 'verify_failed' OR (verified_attempt = attempt AND verify_passed = 0)),
  CHECK (state <> 'completed' OR (exit_code IS 0 AND verified_attempt = attempt AND verify_passed = 1)),
  CHECK ((state IN (${TERMINAL_STATES.map((s) => `'${s}'`).join(', ')})) = (settled_at IS NOT NULL))
) STRICT;
CREATE INDEX runs_open ON runs (state) WHERE settled_at IS NULL;

-- Settled runs are history: nothing may change them, not even a second process.
CREATE TRIGGER runs_settled_final BEFORE UPDATE ON runs WHEN OLD.settled_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'run is settled'); END;
CREATE TRIGGER runs_identity_final BEFORE UPDATE OF id, task_id, repo, cli, prompt, model, effort, base_commit ON runs
BEGIN SELECT RAISE(ABORT, 'run identity is fixed'); END;
CREATE TRIGGER runs_session_final BEFORE UPDATE OF session_id ON runs WHEN OLD.session_id IS NOT NULL AND NEW.session_id IS NOT OLD.session_id
BEGIN SELECT RAISE(ABORT, 'a session id is written once'); END;
CREATE TRIGGER runs_never_deleted BEFORE DELETE ON runs
BEGIN SELECT RAISE(ABORT, 'runs are history'); END;
CREATE TRIGGER runs_transitions BEFORE UPDATE OF state ON runs
WHEN OLD.state <> NEW.state AND OLD.state || '>' || NEW.state NOT IN (${Object.entries(TRANSITIONS)
	.flatMap(([from, to]) => to.map((t) => `'${from}>${t}'`))
	.join(', ')})
BEGIN SELECT RAISE(ABORT, 'no such change of state'); END;
CREATE TRIGGER runs_attempt_grows BEFORE UPDATE OF attempt ON runs WHEN NEW.attempt NOT IN (OLD.attempt, OLD.attempt + 1)
BEGIN SELECT RAISE(ABORT, 'attempts go up by one'); END;

-- Runs the user started in a terminal, read from the journal of the launcher, which works without the hub.
-- A row without an end belongs to a run that still goes on or whose launcher was killed.
CREATE TABLE supervised_runs (
  id               TEXT PRIMARY KEY,
  cli              TEXT NOT NULL ${oneOf('cli', AGENT_CLIS)},
  session_id       TEXT CHECK (session_id <> ''),
  sandbox          TEXT NOT NULL ${oneOf('sandbox', SANDBOXES)},
  project          TEXT NOT NULL CHECK (project LIKE '/%'),
  git_head         TEXT,
  started_at       TEXT NOT NULL,
  ended_at         TEXT,
  exit_code        INTEGER,
  changed_settings TEXT CHECK (json_valid(changed_settings)),
  CHECK ((ended_at IS NULL) = (exit_code IS NULL)),
  CHECK ((ended_at IS NULL) = (changed_settings IS NULL))
) STRICT;

-- One prepared VM folder. It serves one task and is then removed, never handed to another task.
CREATE TABLE slots (
  -- Name of the folder on the host.
  id         TEXT PRIMARY KEY,
  run_id     TEXT UNIQUE REFERENCES runs (id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

-- Copies on the host. A run's work and session outlive its VM.
CREATE TABLE saves (
  run_id        TEXT NOT NULL REFERENCES runs (id),
  attempt       INTEGER NOT NULL CHECK (attempt >= 1),
  seq           INTEGER NOT NULL CHECK (seq >= 1),
  commit_id     TEXT NOT NULL CHECK (length(commit_id) IN (40, 64)),
  export_sha256 TEXT NOT NULL CHECK (length(export_sha256) = 64),
  final         INTEGER NOT NULL CHECK (final IN (0, 1)),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (run_id, attempt, seq)
) STRICT, WITHOUT ROWID;

-- What stops a whole harness. Runs wait until the time passes or a person removes the row.
CREATE TABLE obstacles (
  cli    TEXT PRIMARY KEY ${oneOf('cli', AGENT_CLIS)},
  kind   TEXT NOT NULL ${oneOf('kind', OBSTACLES)},
  since  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  until  TEXT NOT NULL,
  -- Failures in a row. A run that works removes the row.
  tries  INTEGER NOT NULL CHECK (tries >= 1),
  run_id TEXT NOT NULL REFERENCES runs (id)
) STRICT, WITHOUT ROWID;

-- One row per step of the loop, written before the step and closed after it. A row without an end names
-- the step during which the hub died. A finished row never changes.
CREATE TABLE steps (
  run_id     TEXT NOT NULL REFERENCES runs (id),
  seq        INTEGER NOT NULL CHECK (seq >= 1),
  attempt    INTEGER NOT NULL CHECK (attempt >= 1),
  state      TEXT NOT NULL ${oneOf('state', RUN_STATES)},
  actor      TEXT NOT NULL ${oneOf('actor', ['hub', 'user'])},
  action     TEXT NOT NULL CHECK (json_valid(action)),
  seen       TEXT CHECK (json_valid(seen)),
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  error      TEXT,
  -- Milliseconds of each part of the step, to find what makes it slow.
  parts      TEXT CHECK (json_valid(parts)),
  CHECK (error IS NULL OR ended_at IS NOT NULL),
  PRIMARY KEY (run_id, seq)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER steps_final BEFORE UPDATE ON steps WHEN OLD.ended_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'a finished step is history'); END;

-- A question to the user. Unanswered rows are what \`undecided_blocks\` counts.
CREATE TABLE approvals (
  run_id     TEXT NOT NULL REFERENCES runs (id),
  attempt    INTEGER NOT NULL CHECK (attempt >= 1),
  kind       TEXT NOT NULL ${oneOf('kind', ['host', 'path'])},
  subject    TEXT NOT NULL CHECK (subject <> ''),
  decision   TEXT ${oneOf('decision', ['allow_run', 'allow_repo', 'deny'])},
  decided_at TEXT,
  CHECK ((decision IS NULL) = (decided_at IS NULL)),
  PRIMARY KEY (run_id, attempt, kind, subject)
) STRICT, WITHOUT ROWID;
`;

/** Harnesses that the user allowed to work unattended. */
export const CONSENT_DDL = `
CREATE TABLE consents (
  cli        TEXT PRIMARY KEY ${oneOf('cli', AGENT_CLIS)},
  granted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT, WITHOUT ROWID;
`;

const COLUMNS = {
	id: 'id',
	taskId: 'task_id',
	repo: 'repo',
	cli: 'cli',
	state: 'state',
	prompt: 'prompt',
	model: 'model',
	effort: 'effort',
	baseCommit: 'base_commit',
	sessionId: 'session_id',
	attempt: 'attempt',
	maxAttempts: 'max_attempts',
	stop: 'stop',
	savedAttempt: 'saved_attempt',
	exitCode: 'exit_code',
	outOfMemory: 'out_of_memory',
	memoryGiB: 'memory_gib',
	obstacle: 'obstacle',
	undecidedBlocks: 'undecided_blocks',
	verifiedAttempt: 'verified_attempt',
	verifyPassed: 'verify_passed',
	failure: 'failure',
} as const satisfies Record<keyof Run, string>;
const keys = Object.keys(COLUMNS) as (keyof Run)[];

const toSql = (value: Run[keyof Run]) => (typeof value === 'boolean' ? Number(value) : value);

export function readRun(db: DatabaseSync, id: string): Run {
	const row = db
		.prepare(`SELECT ${keys.map((k) => `${COLUMNS[k]} AS ${k}`).join(', ')} FROM runs WHERE id = ?`)
		.get(id);
	if (!row) throw new Error(`Run ${id} does not exist.`);
	return RunSchema.parse({
		...row,
		outOfMemory: row.outOfMemory === 1,
		verifyPassed: row.verifyPassed === null ? null : row.verifyPassed === 1,
	});
}

export function insertRun(db: DatabaseSync, run: Run): void {
	RunSchema.parse(run);
	db.prepare(
		`INSERT INTO runs (${keys.map((k) => COLUMNS[k]).join(', ')}, settled_at) VALUES (${keys.map(() => '?').join(', ')}, ?)`,
	).run(...keys.map((k) => toSql(run[k])), settledAt(run));
}

export class StaleRunError extends Error {
	constructor(id: string) {
		super(`Run ${id} changed since it was read.`);
	}
}

/** Writes `after` only if the row still is what the caller decided on. */
export function updateRun(db: DatabaseSync, before: Run, after: Run): void {
	RunSchema.parse(after);
	const changed = keys.filter((k) => before[k] !== after[k]);
	if (changed.length === 0) return;
	const { changes } = db
		.prepare(
			`UPDATE runs SET ${changed.map((k) => `${COLUMNS[k]} = ?`).join(', ')}, settled_at = ? WHERE ${keys.map((k) => `${COLUMNS[k]} IS ?`).join(' AND ')}`,
		)
		.run(
			...changed.map((k) => toSql(after[k])),
			settledAt(after),
			...keys.map((k) => toSql(before[k])),
		);
	if (changes !== 1) throw new StaleRunError(before.id);
}

const settledAt = (run: Run) => (isTerminal(run.state) ? new Date().toISOString() : null);

/** What one copy of a run to the host produced. */
export type Saved = {
	commit: string;
	exportSha256: string;
	exitCode: number | null;
	outOfMemory: boolean;
	/** The VM ended the agent at the time limit. */
	timedOut: boolean;
	obstacle: Obstacle | null;
	/** End of the output, for the time at which a quota returns. */
	output: string;
	/** Hosts the proxy refused since the VM was made. */
	blockedHosts: string[];
};

const insertSave = (db: DatabaseSync, run: Run, saved: Saved, final: 0 | 1) =>
	db
		.prepare(
			`INSERT INTO saves (run_id, attempt, seq, commit_id, export_sha256, final)
			 SELECT ?1, ?2, 1 + count(*), ?3, ?4, ?5 FROM saves WHERE run_id = ?1 AND attempt = ?2`,
		)
		.run(run.id, run.attempt, saved.commit, saved.exportSha256, final);

export function recordCheckpoint(db: DatabaseSync, run: Run, saved: Saved): void {
	insertSave(db, run, saved, 0);
}

/** The end of an attempt: the copy, the questions about blocked hosts and the run change together. */
export function recordSave(db: DatabaseSync, run: Run, saved: Saved): void {
	db.exec('BEGIN IMMEDIATE');
	try {
		insertSave(db, run, saved, 1);
		const answered = db.prepare(
			"SELECT 1 FROM approvals WHERE run_id = ? AND kind = 'host' AND subject = ? AND decision IS NOT NULL",
		);
		const open = saved.blockedHosts.filter((host) => !answered.get(run.id, host));
		const ask = db.prepare(
			"INSERT INTO approvals (run_id, attempt, kind, subject) VALUES (?, ?, 'host', ?)",
		);
		for (const host of open) ask.run(run.id, run.attempt, host);
		updateRun(db, run, {
			...run,
			savedAttempt: run.attempt,
			exitCode: saved.exitCode,
			outOfMemory: saved.outOfMemory,
			obstacle: saved.obstacle,
			// An agent that spent its time on a blocked host gets the question first.
			stop: run.stop ?? (saved.timedOut && open.length === 0 ? 'timeout' : null),
			undecidedBlocks: open.length,
		});
		if (saved.obstacle !== null) {
			const tries = Number(
				db.prepare('SELECT tries FROM obstacles WHERE cli = ?').get(run.cli)?.tries ?? 0,
			);
			const until = obstacleUntil(saved.output, tries, Date.now());
			db.prepare(
				'INSERT INTO obstacles (cli, kind, until, tries, run_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (cli) DO UPDATE SET kind = excluded.kind, until = excluded.until, tries = excluded.tries, run_id = excluded.run_id',
			).run(run.cli, saved.obstacle, new Date(until).toISOString(), tries + 1, run.id);
		} else if (saved.exitCode === 0) db.prepare('DELETE FROM obstacles WHERE cli = ?').run(run.cli);
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export const openObstacle = (db: DatabaseSync, cli: Run['cli']): Obstacle | null =>
	(db
		.prepare('SELECT kind FROM obstacles WHERE cli = ? AND until > ?')
		.get(cli, new Date().toISOString())?.kind as Obstacle | undefined) ?? null;

export const finalCommit = (db: DatabaseSync, run: Run): string =>
	String(
		db
			.prepare(
				'SELECT commit_id FROM saves WHERE run_id = ? AND attempt = ? AND final = 1 ORDER BY seq DESC',
			)
			.get(run.id, run.attempt)?.commit_id,
	);

export const allowedHosts = (db: DatabaseSync, run: Run): string[] =>
	db
		.prepare(
			`SELECT DISTINCT subject FROM approvals JOIN runs ON runs.id = run_id
			 WHERE kind = 'host' AND ((run_id = ? AND decision = 'allow_run') OR (repo = ? AND decision = 'allow_repo'))
			 ORDER BY subject`,
		)
		.all(run.id, run.repo)
		.map((row) => String(row.subject));
