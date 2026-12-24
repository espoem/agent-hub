import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
	utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { replyInTime } from '../transports/mcpServer';
import { runBestOfN } from './bestOfN';
import { executeDagPlan } from './dag';
import { allowUnattended } from './execution/consent';
import type { CheckResult } from './execution/check';
import type { Driver } from './execution/driver';
import { isTerminal, type Run } from './execution/run';
import { readRun, recordSave, updateRun } from './execution/schema';
import { bring, snapshot } from './execution/snapshot';
import { beginStep } from './execution/trace';
import { runTask } from './runner';
import { HubStore, loadConfig } from './store';
import { recoverTasks } from './taskRecovery';
import { dispatchAndPersistTask } from './taskService';
import type { HubConfig } from './types';
import { checkPlaces, ensureDriver, stopDriver } from './vmAgent';

const root = mkdtempSync(join(tmpdir(), 'vm-agent-'));
const saves = join(root, 'vm', 'saves');
process.env.AGENT_HUB_VM_HOME = join(root, 'vm');
after(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
		cwd,
		encoding: 'utf8',
	}).trim();

function repository(name: string): string {
	const dir = join(root, name);
	mkdirSync(join(dir, 'sub'), { recursive: true });
	git(root, 'init', '-q', dir);
	writeFileSync(join(dir, 'a.txt'), 'old\n');
	writeFileSync(join(dir, 'gone.txt'), 'x\n');
	writeFileSync(join(dir, '.gitignore'), 'secret.txt\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-qm', 'one');
	return git(dir, 'rev-parse', '--show-toplevel');
}

type Agent = (run: Run, folder: string) => string | null;
/** What the checks of a run found, by name. */
type Outcomes = Record<string, CheckResult['outcome']>;

const judged = (outcomes: [string, string][]) =>
	outcomes.every(([, outcome]) => outcome === 'passed')
		? ({ state: 'completed', verifyPassed: true } as const)
		: ({ state: 'failed', failure: 'verify_failed', verifyPassed: false } as const);

const verifyOf = (run: Run): string =>
	JSON.parse(readFileSync(join(saves, `${run.id}.settings.json`), 'utf8')).verify;

/** Does the work of the VMs in folders of this test. The agent returns its answer, or null for a failure. */
function setup(
	agent: Agent,
	allowed: Run['cli'][],
	verdict: (run: Run, folder: string) => Outcomes = () => ({}),
) {
	const store = new HubStore(':memory:');
	const cfg: HubConfig = structuredClone(loadConfig());
	cfg.roleProfiles.implementer = {
		...cfg.roleProfiles.implementer,
		backends: ['claude-sub', 'copilot'],
	};
	cfg.roleProfiles.scout = { ...cfg.roleProfiles.scout, backends: ['claude-sub', 'copilot'] };
	for (const cli of allowed) allowUnattended(store.db, cli);
	const { db } = store;
	const work = (run: Run) => {
		const folder = mkdtempSync(join(root, 'work-'));
		git(run.repo, 'worktree', 'add', '-q', '--detach', folder, run.baseCommit);
		const answer = agent(run, folder);
		git(folder, 'add', '-A');
		git(folder, 'commit', '-q', '--allow-empty', '-m', 'work');
		const commit = git(folder, 'rev-parse', 'HEAD');
		git(folder, 'update-ref', `refs/agent-hub/runs/${run.id}`, commit);
		const outcomes = Object.entries(verdict(run, folder));
		git(run.repo, 'worktree', 'remove', '--force', folder);
		mkdirSync(saves, { recursive: true });
		const event = { type: 'assistant.message', data: { content: answer } };
		const out = run.cli === 'copilot' ? JSON.stringify(event) : answer;
		writeFileSync(join(saves, `${run.id}.1.log`), `==> out <==\n${out ?? ''}\n==> err <==\n`);
		const report = outcomes.map(
			([name, outcome]) => `agent-hub-check ${name} ${outcome} 7 ${btoa(`${name} said so`)}\n`,
		);
		writeFileSync(join(saves, `${run.id}.1.verify.log`), report.join(''));
		updateRun(db, run, { ...run, state: 'active' });
		recordSave(db, readRun(db, run.id), {
			commit,
			exportSha256: 'c'.repeat(64),
			exitCode: answer === null ? 1 : 0,
			outOfMemory: false,
			timedOut: false,
			obstacle: null,
			output: '',
			blockedHosts: [],
		});
		const saved = readRun(db, run.id);
		updateRun(
			db,
			saved,
			answer === null
				? { ...saved, state: 'failed', failure: 'agent_error' }
				: { ...saved, ...judged(outcomes), verifiedAttempt: 1 },
		);
	};
	const timer = setInterval(() => {
		for (const { id } of db.prepare('SELECT id FROM runs WHERE settled_at IS NULL').all()) {
			const run = readRun(db, String(id));
			if (run.stop !== null) updateRun(db, run, { ...run, state: 'canceled' });
			else if (db.prepare('SELECT 1 FROM consents WHERE cli = ?').get(run.cli)) work(run);
			else
				beginStep(
					db,
					run,
					{ do: 'wait', for: 'consent' },
					{
						place: 'absent',
						agent: 'not_started',
						sessionPresent: false,
						exportAvailable: false,
						checkpointDue: false,
						tooSmall: false,
						wait: 'consent',
					},
				);
		}
	}, 10);
	timer.unref();
	const driver: Driver = { stop: () => clearInterval(timer) };
	ensureDriver(
		store,
		() => cfg,
		() => driver,
	);
	const runs = () =>
		db
			.prepare('SELECT id FROM runs ORDER BY rowid')
			.all()
			.map(({ id }) => readRun(db, String(id)));
	return { store, cfg, runs };
}

const edit: Agent = (_run, folder) => {
	writeFileSync(join(folder, 'a.txt'), 'new\n');
	writeFileSync(join(folder, 'b.txt'), 'b\n');
	rmSync(join(folder, 'gone.txt'));
	return 'Done.';
};
const base = { contextId: 'c', sourceHarness: 'mcp', runGate: false } as const;

test('a snapshot holds what is in the folder now and changes nothing of the user', async () => {
	const repo = repository('snapshot');
	writeFileSync(join(repo, 'a.txt'), 'unsaved\n');
	writeFileSync(join(repo, 'sub', 'new.txt'), 'n\n');
	writeFileSync(join(repo, 'secret.txt'), 'never leaves\n');
	git(repo, 'add', 'a.txt');
	const before = [git(repo, 'status', '--porcelain'), git(repo, 'log', '--all', '--format=%H')];
	const shot = await snapshot(join(repo, 'sub'));
	assert.deepEqual([shot.repo, shot.inside], [repo, 'sub']);
	const files = git(repo, 'ls-tree', '-r', '--name-only', shot.commit).split('\n');
	assert.deepEqual(files, ['.gitignore', 'a.txt', 'gone.txt', 'sub/new.txt']);
	assert.equal(git(repo, 'show', `${shot.commit}:a.txt`), 'unsaved');
	assert.deepEqual(
		[git(repo, 'status', '--porcelain'), git(repo, 'log', '--all', '--format=%H')],
		before,
	);
	await assert.rejects(snapshot(root), /git init/);
	git(repo, 'commit', '-qam', 'two');
	rmSync(join(repo, 'sub'), { recursive: true });
	assert.equal((await snapshot(repo)).commit, git(repo, 'rev-parse', 'HEAD'));
});

test('a snapshot keeps the files that a sparse checkout leaves out', async () => {
	const repo = repository('sparse');
	git(repo, 'sparse-checkout', 'set', '--no-cone', '/sub/');
	assert.equal(existsSync(join(repo, 'a.txt')), false);
	mkdirSync(join(repo, 'sub'), { recursive: true });
	writeFileSync(join(repo, 'sub', 'new.txt'), 'n\n');
	const { commit } = await snapshot(repo);
	assert.equal(git(repo, 'diff', '--name-only', 'HEAD', commit), 'sub/new.txt');
});

test('a link to installed packages stays on the computer of the user', async () => {
	const repo = repository('linked');
	writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
	git(repo, 'commit', '-qam', 'ignore');
	symlinkSync(root, join(repo, 'node_modules'));
	assert.equal((await snapshot(repo)).commit, git(repo, 'rev-parse', 'HEAD'));
});

test('a snapshot sees a change that git could mistake for an unchanged file', async () => {
	const repo = repository('same-time');
	const file = join(repo, 'a.txt');
	// Same size and same time: only the age of the index tells git to read the file.
	const time = new Date('2026-01-01T00:00:00Z');
	git(repo, 'config', 'core.trustctime', 'false');
	utimesSync(file, time, time);
	git(repo, 'add', 'a.txt');
	utimesSync(join(repo, '.git', 'index'), time, time);
	writeFileSync(file, 'new\n');
	utimesSync(file, time, time);
	const { commit } = await snapshot(repo);
	assert.equal(git(repo, 'show', `${commit}:a.txt`), 'new');
});

test('work of a run replaces what an earlier run left in the worktree', async () => {
	const repo = repository('bring');
	const first = await snapshot(repo);
	writeFileSync(join(repo, 'extra.txt'), 'from an earlier run\n');
	const second = await snapshot(repo);
	await bring(repo, second.commit, first.commit);
	assert.equal(existsSync(join(repo, 'extra.txt')), false);
	assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('a writing task comes back as a patch, and the next request knows what was said', async () => {
	const repo = repository('write');
	const { store, cfg, runs } = setup(edit, ['claude']);
	const input = { ...base, role: 'implementer', cwd: repo, requireApproval: true };
	const { task } = await dispatchAndPersistTask(store, cfg, { ...input, prompt: 'Change a.txt' });
	assert.equal(task.state, 'input-required');
	assert.deepEqual(task.pending?.changedFiles, ['a.txt', 'b.txt', 'gone.txt']);
	assert.equal(task.outputText, 'Done.');
	assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'old\n');
	const [run] = runs();
	assert.deepEqual([run.cli, run.taskId, run.repo], ['claude', task.id, repo]);

	await dispatchAndPersistTask(store, cfg, { ...input, prompt: 'Now b.txt' });
	const { prompt } = runs()[1];
	assert.match(prompt, /Request: Change a\.txt[^]*Answer: Done\.[^]*Now:[^]*Now b\.txt$/);
	assert.equal(prompt.match(/Now b\.txt/g)?.length, 1);
	stopDriver(store);
});

test('the role decides whether a CLI may write, also when the caller names the CLI', async () => {
	const repo = repository('named');
	const { store, cfg, runs } = setup(edit, ['claude']);
	const ask = async (role: string) => {
		const input = { ...base, agent: 'claude-sub', role, prompt: 'Change a.txt', cwd: repo };
		const { task } = await dispatchAndPersistTask(store, cfg, input);
		return [task.state, task.role, task.pending?.changedFiles ?? null];
	};
	const changed = ['a.txt', 'b.txt', 'gone.txt'];
	assert.deepEqual(await ask('implementer'), ['input-required', 'implementer', changed]);
	assert.deepEqual(await ask('scout'), ['completed', 'scout', null]);
	assert.equal(runs().length, 2);
	assert.deepEqual(await ask('implementor'), ['failed', 'implementor', null]);
	assert.equal(runs().length, 2, 'a role that does not exist starts nothing');
	stopDriver(store);
});

test('a reading task leaves the folder of the user alone, whatever the agent does', async () => {
	const repo = repository('read');
	const { store, cfg } = setup(edit, ['claude']);
	const res = await runTask(
		cfg,
		{ ...base, role: 'scout', prompt: 'What is in a.txt?', cwd: repo },
		{},
		store,
	);
	assert.deepEqual([res.ok, res.text, res.diff], [true, 'Done.', '']);
	assert.equal(git(repo, 'status', '--porcelain'), '');
	stopDriver(store);
});

test('another CLI works when the first is not allowed or fails', async () => {
	const repo = repository('fallback');
	const blocked = setup(edit, ['copilot']);
	const req = { ...base, role: 'scout', prompt: 'p', cwd: repo };
	const other = await runTask(blocked.cfg, req, {}, blocked.store);
	assert.equal(other.handledBy, 'copilot');
	assert.equal(blocked.runs().length, 1, 'nothing was submitted for the blocked one');
	stopDriver(blocked.store);

	const failing = setup((run) => (run.cli === 'claude' ? null : 'Done.'), ['claude', 'copilot']);
	const second = await runTask(failing.cfg, req, {}, failing.store);
	assert.equal(second.handledBy, 'copilot');
	assert.match(second.fallbackTrace?.join() ?? '', /ended with an error/);
	stopDriver(failing.store);
});

test('work that nobody may do yet waits, the call returns, and the task is done after the consent', async () => {
	const repo = repository('consent');
	const { store, cfg, runs } = setup(edit, []);
	const taskId = 'waiting-task';
	let ended: Promise<unknown> = Promise.resolve();
	const reply = await replyInTime('c', 60, (hooks) => {
		const work = dispatchAndPersistTask(
			store,
			cfg,
			{ ...base, taskId, role: 'scout', prompt: 'p', cwd: repo },
			hooks,
		);
		ended = work;
		return work.then((): CallToolResult => ({ content: [] }));
	});
	const { status, taskId: named, summary } = reply.structuredContent ?? {};
	assert.deepEqual([status, named], ['working', taskId]);
	assert.match(String(summary), /--allow-unattended claude/);
	assert.equal(store.getTask(taskId)?.state, 'working');
	allowUnattended(store.db, 'claude');
	await ended;
	assert.equal(store.getTask(taskId)?.state, 'completed');
	assert.equal(runs().length, 1);
	stopDriver(store);
});

const repairs: Agent = (run, folder) => {
	writeFileSync(join(folder, 'a.txt'), run.prompt.includes('REPAIR') ? 'right\n' : 'wrong\n');
	return 'Done.';
};
const gated = { ...base, role: 'implementer', prompt: 'Change a.txt', runGate: true } as const;

test('work that failed its checks is repaired once, with what the checks said', async () => {
	const { store, cfg, runs } = setup(repairs, ['claude'], (_run, folder) => ({
		lint: 'passed',
		test: readFileSync(join(folder, 'a.txt'), 'utf8') === 'right\n' ? 'passed' : 'failed',
	}));
	const res = await runTask(cfg, { ...gated, cwd: repository('repair') }, {}, store);
	assert.deepEqual([res.ok, res.gateReport?.passed, res.gateReport?.retried], [true, true, true]);
	assert.match(res.diff ?? '', /\+right/);
	assert.equal(runs().length, 2);
	assert.match(runs()[1].prompt, /\[test\]\ntest said so/);
	assert.doesNotMatch(runs()[1].prompt, /\[lint\]/);
	assert.match(verifyOf(runs()[0]), /npm run lint[^]*npm run test/);
	stopDriver(store);
});

test('checks that could not run cost no repair and are not called a failure of the work', async () => {
	const { store, cfg, runs } = setup(edit, ['claude'], () => ({ lint: 'passed', test: 'not_run' }));
	const res = await runTask(cfg, { ...gated, cwd: repository('not-run') }, {}, store);
	assert.deepEqual([res.ok, res.gateReport?.passed, res.gateReport?.retried], [true, false, false]);
	assert.deepEqual(
		res.gateReport?.checks.map((c) => [c.outcome, c.outputTail]),
		[
			['passed', 'lint said so'],
			['not_run', 'test said so'],
		],
	);
	assert.equal(runs().length, 1);
	assert.match(res.diff ?? '', /\+new/);
	stopDriver(store);
});

test('a canceled task stops its run', async () => {
	const { store, cfg, runs } = setup(edit, []);
	const controller = new AbortController();
	const work = dispatchAndPersistTask(
		store,
		cfg,
		{ ...base, role: 'scout', prompt: 'p', cwd: repository('cancel') },
		{ signal: controller.signal, onRun: () => controller.abort() },
	);
	const { task } = await work;
	assert.deepEqual([task.state, runs()[0].state], ['canceled', 'canceled']);
	stopDriver(store);
});

test('best-of-n judges every attempt in its VM and without approval applies the winner', async () => {
	const repo = repository('contest');
	const { store, cfg, runs } = setup(edit, ['claude', 'copilot'], (run) => ({
		eval: run.cli === 'claude' ? 'failed' : 'passed',
	}));
	const { task, result } = await runBestOfN(
		store,
		cfg,
		{ prompt: 'Change a.txt', evalCmd: 'node --version', n: 2, cwd: repo, requireApproval: false },
		{},
	);
	assert.ok(runs().every((run) => verifyOf(run).includes('node --version')));
	assert.equal(result.winner?.agentId, 'copilot');
	assert.deepEqual(
		result.candidates.map((c) => [c.agentId, c.passed, c.exitCode]),
		[
			['copilot', true, 0],
			['claude-sub', false, 1],
		],
	);
	assert.equal(task?.state, 'completed');
	assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'new\n');
	assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
	stopDriver(store);
});

test('a finished DAG leaves refs and no folders', async () => {
	const repo = repository('dag');
	const { store, cfg } = setup(edit, ['claude']);
	const run = await executeDagPlan(
		store,
		cfg,
		{
			objective: 'Change a.txt',
			nodes: [
				{
					id: 'one',
					title: 'One',
					role: 'implementer',
					prompt: 'Change a.txt',
					dependsOn: [],
				},
			],
		},
		(req) => runTask(cfg, { ...req, cwd: repo, runGate: false }, {}, store),
	);
	const [node] = run.nodeResults;
	assert.equal(node.workDir, undefined);
	assert.equal(node.ref, `refs/agent-hub/dag/${run.id}/one`);
	assert.equal(git(repo, 'show', `${node.ref}:a.txt`), 'new');
	assert.match(run.synthesizedOutput, /not applied yet: one in refs\//);
	assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
	stopDriver(store);
});

test('after a crash of the hub the work of a task waits for approval, and a task without a run ends', async () => {
	const repo = repository('crash');
	const { store, cfg, runs } = setup(edit, []);
	const taskId = 'left-task';
	void dispatchAndPersistTask(store, cfg, {
		...base,
		taskId,
		role: 'implementer',
		prompt: 'p',
		cwd: repo,
	});
	while (store.getTask(taskId)?.state !== 'working')
		await new Promise((resolve) => setTimeout(resolve, 10));
	const left = store.getTask(taskId);
	assert.ok(left?.state === 'working');
	store.saveTask({ ...left, id: 'no-run' });
	allowUnattended(store.db, runs()[0].cli);
	while (!isTerminal(runs()[0].state)) await new Promise((resolve) => setTimeout(resolve, 10));
	store.saveTask(left);
	await recoverTasks(store, cfg);
	const task = store.getTask(taskId);
	assert.equal(task?.state, 'input-required');
	assert.deepEqual(task?.pending?.changedFiles, ['a.txt', 'b.txt', 'gone.txt']);
	assert.equal(store.getTask('no-run')?.state, 'failed');
	stopDriver(store);
});

test('a CLI has to say where it works', () => {
	const cfg: HubConfig = structuredClone(loadConfig());
	checkPlaces(cfg);
	const { vm, ...without } = cfg.backends['claude-sub'];
	assert.ok(vm);
	assert.throws(() => checkPlaces({ ...cfg, backends: { x: without } }), /backends\.x\.vm/);
	delete without.place;
	assert.throws(() => checkPlaces({ ...cfg, backends: { x: without } }), /backends\.x\.place/);
});
