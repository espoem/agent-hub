import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { type Run, RunSchema } from './run';
import { allowedHosts, EXECUTION_DDL, insertRun, readRun, recordSave, updateRun } from './schema';

const base: Run = {
	id: '11111111-2222-4333-8444-555555555555',
	taskId: 't',
	repo: '/r',
	cli: 'opencode',
	state: 'queued',
	prompt: 'p',
	model: 'p/m',
	effort: 'low',
	baseCommit: 'a'.repeat(40),
	sessionId: 's',
	attempt: 1,
	maxAttempts: 2,
	stop: null,
	savedAttempt: 0,
	exitCode: null,
	outOfMemory: false,
	memoryGiB: 1,
	obstacle: null,
	undecidedBlocks: 0,
	verifiedAttempt: 0,
	verifyPassed: null,
	failure: null,
};

const open = (path = ':memory:') => new DatabaseSync(path);

test('SQL and zod accept exactly the same runs', () => {
	const domain: { [K in keyof Run]?: Run[K][] } = {
		state: ['queued', 'active', 'needs_input', 'completed', 'failed', 'canceled'],
		attempt: [1, 2],
		savedAttempt: [0, 1, 2],
		verifiedAttempt: [0, 1, 2],
		verifyPassed: [null, true, false],
		failure: [null, 'agent_error', 'verify_failed'],
		cli: ['opencode', 'agy'],
		sessionId: [null, 's'],
		exitCode: [null, 0],
		outOfMemory: [false, true],
		undecidedBlocks: [0, 1],
		obstacle: [null, 'quota'],
		stop: [null, 'cancel', 'timeout'],
	};
	let runs: Run[] = [base];
	for (const [key, values] of Object.entries(domain))
		runs = runs.flatMap((r) => values.map((v) => ({ ...r, [key]: v }) as Run));
	const db = open();
	db.exec(EXECUTION_DDL);
	const columns = db
		.prepare('SELECT * FROM runs')
		.columns()
		.map((c) => c.name);
	assert.ok(columns.includes('settled_at'));
	const insert = db.prepare(
		`INSERT INTO runs (id, task_id, repo, prompt, model, max_attempts, memory_gib, base_commit, cli, state, session_id, attempt, saved_attempt, exit_code, out_of_memory, undecided_blocks, verified_attempt, verify_passed, failure, obstacle, stop, settled_at)
		 VALUES (?, 't', '/r', 'p', 'p/m', 2, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	let accepted = 0;
	for (const r of runs) {
		const terminal = ['completed', 'failed', 'canceled'].includes(r.state);
		db.exec('SAVEPOINT s');
		let sql = true;
		try {
			insert.run(
				r.id,
				r.baseCommit,
				r.cli,
				r.state,
				r.sessionId,
				r.attempt,
				r.savedAttempt,
				r.exitCode,
				Number(r.outOfMemory),
				r.undecidedBlocks,
				r.verifiedAttempt,
				r.verifyPassed === null ? null : Number(r.verifyPassed),
				r.failure,
				r.obstacle,
				r.stop,
				terminal ? 'x' : null,
			);
		} catch {
			sql = false;
		}
		db.exec('ROLLBACK TO s; RELEASE s');
		assert.equal(sql, RunSchema.safeParse(r).success, JSON.stringify(r));
		accepted += Number(sql);
	}
	assert.ok(accepted > 100 && accepted < runs.length);
});

test('a run survives the round trip, and a stale writer or a settled run cannot be changed', () => {
	const db = open();
	db.exec(EXECUTION_DDL);
	insertRun(db, base);
	const first = readRun(db, base.id);
	assert.deepEqual(first, base);
	const active: Run = { ...first, state: 'active' };
	updateRun(db, first, active);
	assert.throws(() => updateRun(db, first, { ...first, stop: 'cancel' }), /changed since/);
	updateRun(db, active, { ...active, state: 'canceled', stop: 'cancel' });
	assert.throws(() => db.exec('UPDATE runs SET exit_code = 1'), /settled/);
});

test('a second process that opens the database leaves active runs alone', () => {
	const dir = mkdtempSync(join(tmpdir(), 'runs-'));
	try {
		const path = join(dir, 'hub.sqlite');
		const one = open(path);
		one.exec(`PRAGMA journal_mode = WAL; ${EXECUTION_DDL}`);
		insertRun(one, { ...base, state: 'active' });
		const two = open(path);
		assert.equal(readRun(two, base.id).state, 'active');
		two.close();
		one.close();
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test('a slot serves one run and a run holds one slot', () => {
	const db = open();
	db.exec(`PRAGMA foreign_keys = ON; ${EXECUTION_DDL}`);
	insertRun(db, base);
	const add = (id: string, run: string | null) =>
		db.prepare('INSERT INTO slots (id, vm_name, run_id) VALUES (?, ?, ?)').run(id, `vm-${id}`, run);
	add('1', base.id);
	add('2', null);
	assert.throws(() => add('3', base.id), /UNIQUE/);
	assert.throws(() => add('4', 'nobody'), /FOREIGN KEY/);
});

test('a save is written whole or not at all, and asks once per host', () => {
	const db = open();
	db.exec(EXECUTION_DDL);
	const run: Run = { ...base, state: 'active' };
	insertRun(db, run);
	const saved = {
		commit: 'b'.repeat(40),
		exportSha256: 'c'.repeat(64),
		exitCode: 0,
		outOfMemory: false,
		timedOut: false,
		obstacle: null,
		output: '',
		blockedHosts: ['x.example', 'y.example'],
	};
	const rows = () => db.prepare('SELECT count(*) AS n FROM saves').get()?.n;
	assert.throws(() => recordSave(db, { ...run, stop: 'cancel' }, saved), /changed since/);
	assert.equal(rows(), 0);
	recordSave(db, run, saved);
	assert.equal(rows(), 1);
	const after = readRun(db, run.id);
	assert.equal(after.undecidedBlocks, 2);
	assert.equal(after.savedAttempt, 1);
});

test('allow_repo reaches later runs of the same repository only, allow_run no other run', () => {
	const db = open();
	db.exec(EXECUTION_DDL);
	const other = (n: number, repo: string): Run => ({
		...base,
		id: base.id.replace(/^1/, String(n)),
		sessionId: `s${n}`,
		repo,
	});
	for (const run of [base, other(2, '/r'), other(3, '/elsewhere')]) insertRun(db, run);
	const answer = db.prepare(
		"INSERT INTO approvals (run_id, attempt, kind, subject, decision, decided_at) VALUES (?, 1, 'host', ?, ?, 'x')",
	);
	answer.run(base.id, 'once.example', 'allow_run');
	answer.run(base.id, 'always.example', 'allow_repo');
	answer.run(base.id, 'never.example', 'deny');
	assert.deepEqual(allowedHosts(db, base), ['always.example', 'once.example']);
	assert.deepEqual(allowedHosts(db, other(2, '/r')), ['always.example']);
	assert.deepEqual(allowedHosts(db, other(3, '/elsewhere')), []);
});

test('the source harness and the session id cannot be changed, forgotten or mixed up', () => {
	const db = open();
	db.exec(EXECUTION_DDL);
	const run: Run = { ...base, cli: 'agy', sessionId: null };
	insertRun(db, run);
	assert.throws(() => updateRun(db, run, { ...run, state: 'active' }), /without a session id/);
	updateRun(db, run, { ...run, sessionId: 's' });
	for (const change of ["session_id = 'other'", 'session_id = NULL', "cli = 'pi'"])
		assert.throws(() => db.exec(`UPDATE runs SET ${change}`), /written once|identity is fixed/);
	assert.throws(() => db.exec('DELETE FROM runs'), /history/);
	const twin = { ...run, id: base.id.replace(/^1/, '2'), sessionId: 's' };
	assert.throws(() => insertRun(db, twin), /UNIQUE/);
});

test('a run states its exact model; aliases, defaults and a missing provider are refused', () => {
	const accepts = (cli: Run['cli'], model: string) =>
		RunSchema.safeParse({ ...base, cli, model }).success;
	for (const model of ['', 'auto', 'haiku']) assert.equal(accepts('claude', model), false, model);
	assert.equal(accepts('claude', 'claude-haiku-5-5'), true);
	assert.equal(accepts('pi', 'deepseek-v4.1-flash'), false);
	assert.equal(accepts('opencode', 'opencode-go/deepseek-v4.1-flash'), true);
	const { effort: _, ...unsaid } = base;
	assert.equal(RunSchema.safeParse(unsaid).success, false);
});
