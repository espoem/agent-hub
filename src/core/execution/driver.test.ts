import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { allowUnattended, forbidUnattended } from './consent';
import { startDriver } from './driver';
import type { DevvmHome } from './image';
import { AGENT_CLIS, isTerminal, type Run } from './run';
import { CONSENT_DDL, EXECUTION_DDL, readRun, updateRun } from './schema';
import { answerRun, cancelRun, statusOf } from './submit';
import { createRun, type Request } from './unattended';

const root = mkdtempSync(join(tmpdir(), 'driver-'));
// A stopped driver may still finish a write.
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const until = async (what: string, done: () => boolean) => {
	const end = Date.now() + 5000;
	while (!done()) {
		assert.ok(Date.now() < end, `waited in vain until ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
};

const request = (cli: Request['cli'], secret: string | null = null): Request => ({
	taskId: 't',
	repo: '/r',
	cli,
	prompt: 'p',
	model: 'mock/mock-1',
	effort: null,
	baseCommit: 'a'.repeat(40),
	maxAttempts: 1,
	memoryGiB: 1,
	settings: {
		cpus: 1,
		timeoutSeconds: 60,
		checkpointSeconds: 60,
		setup: 'true',
		verify: 'true',
		verifySeconds: 60,
		secret,
		hosts: [],
	},
});

const complete = (db: DatabaseSync, id: string) => {
	updateRun(db, readRun(db, id), {
		...readRun(db, id),
		sessionId: readRun(db, id).sessionId ?? id,
	});
	updateRun(db, readRun(db, id), { ...readRun(db, id), state: 'active' });
	updateRun(db, readRun(db, id), {
		...readRun(db, id),
		state: 'completed',
		savedAttempt: 1,
		exitCode: 0,
		verifiedAttempt: 1,
		verifyPassed: true,
	});
};

function setup(name: string, allowed: readonly Run['cli'][] = AGENT_CLIS) {
	const dir = join(root, name);
	const keys = new Set<string>();
	const state = { homeWorks: true, opened: 0, now: 0, most: 0, worked: [] as string[] };
	const home: DevvmHome = {
		slots: join(dir, 's'),
		saves: join(dir, 'saves'),
		sshConfig: '',
		async devvm(_folder, args) {
			const secrets = [...keys].map((key) => ({ name: key, saved: true }));
			return { stdout: JSON.stringify(args[0] === 'secret' ? { secrets } : { vms: [] }) };
		},
	};
	mkdirSync(home.slots, { recursive: true });
	const file = join(dir, 'hub.sqlite');
	const db = new DatabaseSync(file);
	db.exec(`PRAGMA foreign_keys = ON; ${EXECUTION_DDL} ${CONSENT_DDL}`);
	for (const cli of allowed) allowUnattended(db, cli);
	const drive = (at = db) =>
		startDriver(at, {
			openHome: async () => {
				state.opened += 1;
				if (!state.homeWorks) throw new Error('no devvm');
				return home;
			},
			limits: () => ({
				memoryBudgetGiB: 2,
				maxOpen: { claude: 2, opencode: 1, pi: 1, copilot: 1, agy: 1 },
			}),
			pollMs: 2,
			retryMs: 20,
			work: async (_db, _home, id) => {
				// As `continueRun` does it: the slot is taken at once and returned at the end.
				db.prepare('INSERT OR IGNORE INTO slots (id, run_id) VALUES (?, ?)').run(id, id);
				state.now += 1;
				state.most = Math.max(state.most, state.now);
				await new Promise((resolve) => setTimeout(resolve, 15));
				complete(db, id);
				state.worked.push(id);
				state.now -= 1;
				db.prepare('DELETE FROM slots WHERE run_id = ?').run(id);
				return readRun(db, id);
			},
		});
	const submit = (cli: Request['cli'], secret?: string) =>
		createRun(db, home, request(cli, secret));
	const waits = (id: string) => statusOf(db, readRun(db, id)).waitsFor;
	return { db, file, home, keys, state, drive, submit, waits };
}

test('eight runs of all CLIs finish, and never more than two work at a time', async () => {
	const { db, state, drive, submit } = setup('eight');
	const ids = [...AGENT_CLIS, 'claude', 'claude', 'pi'].map((cli) => submit(cli as Run['cli']));
	const driver = drive();
	await until('all ended', () => ids.every((id) => isTerminal(readRun(db, id).state)));
	driver.stop();
	assert.deepEqual(
		ids.map((id) => readRun(db, id).state),
		ids.map(() => 'completed'),
	);
	assert.equal(state.most, 2);
	assert.equal(state.worked.length, 8, 'no run worked twice');
});

test('a run says what it waits for and goes on when that is there', async () => {
	const { db, home, keys, state, drive, submit, waits } = setup('waits', []);
	const id = submit('claude', 'the-key');
	const driver = drive();
	await until('it waits for consent', () => waits(id) === 'consent');
	assert.equal(state.opened, 0, 'nothing is built for a run that may not start');
	assert.match(statusOf(db, readRun(db, id)).text, /--allow-unattended claude/);

	state.homeWorks = false;
	allowUnattended(db, 'claude');
	await until('it has no VM', () => waits(id) === 'no_vm');
	state.homeWorks = true;
	await until('it waits for its key', () => waits(id) === 'login');
	keys.add('the-key');
	await until('it is done', () => readRun(db, id).state === 'completed');

	forbidUnattended(db, 'claude');
	const later = createRun(db, home, request('claude'));
	await until('consent is gone', () => waits(later) === 'consent');
	driver.stop();
});

test('a second hub on the same database waits until the first one is gone', async () => {
	const { db, file, state, drive, submit } = setup('two');
	const first = drive();
	const one = submit('claude');
	await until('the first works', () => readRun(db, one).state === 'completed');
	const other = new DatabaseSync(file);
	const second = drive(other);
	const two = submit('pi');
	await until('it is done', () => readRun(db, two).state === 'completed');
	assert.deepEqual(state.worked, [one, two]);
	assert.equal(state.opened, 1, 'only the first hub opened devvm');
	first.stop();
	const three = submit('pi');
	await until('the second took over', () => readRun(db, three).state === 'completed');
	assert.equal(state.opened, 2);
	second.stop();
});

test('a run that already has a VM is left alone until devvm can be asked about it', async () => {
	const { db, state, drive, submit } = setup('resumed');
	const id = submit('claude');
	db.prepare('INSERT INTO slots (id, run_id) VALUES (?, ?)').run('slot', id);
	updateRun(db, readRun(db, id), { ...readRun(db, id), state: 'active' });
	state.homeWorks = false;
	const driver = drive();
	await until('devvm failed twice', () => state.opened >= 2);
	assert.equal(readRun(db, id).state, 'active');
	assert.equal(readRun(db, id).attempt, 1);
	driver.stop();
});

test('a canceled run that never had a VM ends without one', async () => {
	const { db, state, drive, submit } = setup('cancel', []);
	const id = submit('claude');
	assert.equal(cancelRun(db, id), true);
	assert.equal(cancelRun(db, id), false);
	const driver = drive();
	await until('it ended', () => readRun(db, id).state === 'canceled');
	driver.stop();
	assert.equal(state.opened, 0);
});

test('an answer about a blocked host starts one more attempt or ends the run', () => {
	const { db, submit } = setup('answer');
	const asking = (): string => {
		const id = submit('claude');
		updateRun(db, readRun(db, id), { ...readRun(db, id), state: 'active' });
		updateRun(db, readRun(db, id), {
			...readRun(db, id),
			state: 'needs_input',
			savedAttempt: 1,
			exitCode: 1,
			undecidedBlocks: 1,
		});
		db.prepare(
			"INSERT INTO approvals (run_id, attempt, kind, subject) VALUES (?, 1, 'host', 'x.y')",
		).run(id);
		return id;
	};
	const [yes, no] = [asking(), asking()];
	assert.match(statusOf(db, readRun(db, yes)).text, new RegExp(`--allow-hosts ${yes}`));
	assert.equal(answerRun(db, yes, 'allow_run'), true);
	assert.equal(answerRun(db, no, 'deny'), true);
	assert.equal(answerRun(db, no, 'allow_run'), false);
	const { state, attempt } = readRun(db, yes);
	assert.deepEqual([state, attempt], ['queued', 2]);
	assert.equal(readRun(db, no).failure, 'input_denied');
	const decisions = db.prepare('SELECT decision FROM approvals ORDER BY decision').all();
	assert.deepEqual(
		decisions.map((d) => d.decision),
		['allow_run', 'deny'],
	);
});
