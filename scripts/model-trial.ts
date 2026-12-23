/**
 * Real models on real work: each CLI gets three bugs that this repository once had, through a real hub, once
 * undisturbed and once with its VM killed while it works. The tests of the original fixes judge the result.
 * Usage: AGENT_HUB_VM_HOME=<folder with the saved keys> tsx scripts/model-trial.ts <new folder> [port] [cli/task/fault]
 * It uses the accounts of the user and takes about an hour. The third argument runs a single case.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DevvmPlace } from '../src/core/execution/devvm';
import { openDevvmHome } from '../src/core/execution/image';
import type { Run } from '../src/core/execution/run';
import { readRun } from '../src/core/execution/schema';
import { traceJson } from '../src/core/execution/trace';
import { placeOf } from '../src/core/execution/unattended';
import type { HubConfig } from '../src/core/types';
import { CHECKOUT, endOf, hubIn, pause } from './golden/hub';

const GIVE_UP_MS = 150 * 60_000;
/** Only what the tests need. Without the setting mise also installs every other tool of the project. */
const TOOLS = 'export MISE_EXEC_AUTO_INSTALL=false; mise install node bun';
const INSTALL = 'mise exec -- bun install --frozen-lockfile';
const TEST = 'mise exec -- node scripts/run-tests.mjs';

/** The cheapest model of each account. */
const MODELS = {
	'claude-sub': 'claude-haiku-5-5',
	'opencode-go': 'deepseek-v4.1-flash',
	pi: 'deepseek-v4.1-flash',
} as const;
type Backend = keyof typeof MODELS;

/** `fix` is the commit that once repaired it. The agent starts from the commit before and never sees the tests. */
const BUGS = {
	home: {
		fix: 'aff683f',
		tests: ['src/core/sync.test.ts'],
		prompt: `Harness sync and instruction sync in src/core/sync.ts write project files such as .mcp.json and AGENTS.md into a root folder. When that root is the user's home directory or one of its parents, these files become global configuration of the user. Fix it: both must refuse such a root, also when the root or HOME is a symlink. Projects below the home directory work as before.
- Every item of buildHarnessSyncPlan and every target of buildProjectInstructionsPlan then has the status "error" and an error that starts with "Refusing to sync into <real path of the root>:", contains "home directory or one of its parents", and tells the user to run the sync "from a project folder".
- applyHarnessSync and applyProjectInstructionsSync throw that message once, not once per file.
- Nothing is read from a refused root: the sources in the plan are empty, without warnings.`,
	},
	breaker: {
		fix: 'f9c8620',
		tests: ['src/core/invariants.test.ts', 'src/core/shutdown.test.ts'],
		prompt: `Two defects:
1. recordSuccess in src/core/store.ts deletes the row of a circuit breaker, so its history is lost. It must keep the row and its last_error, and reset failures, trips, and open_until to 0. Without a row it must not create one. The event about the recovery is still written only when the breaker had tripped.
2. The shutdown in server.ts calls server.close(), which never ends while a client holds a connection open. Add src/core/shutdown.ts with createGracefulShutdown({ server, cleanup, graceMs, exit }), which returns a function for the signal handlers. graceMs is 3000 and exit is process.exit when they are left out. The function stops accepting connections, closes idle ones, and gives running requests graceMs before it destroys their connections. Then it calls cleanup exactly once and exit(0), also when it is called twice. Use it in server.ts.`,
	},
	policy: {
		fix: 'acc24e0',
		tests: ['src/core/mFeatures.test.ts', 'src/core/runnerGovernance.test.ts'],
		prompt: `Two defects:
1. evaluateRoutingPolicy in src/core/policies.ts puts isolate, requireApproval, and runGate of a matched rule on read-only roles too. A reviewer whose prompt mentions security then gets write settings and is refused later. Read-only roles must not take these three from a rule. What the caller sets explicitly still counts.
2. The backend "antigravity" in config/agents.json ignores the chosen model and effort. Pass them to agy as "--model <model>" and "--effort <effort>", declared the same way as for the other backends.`,
	},
} as const;
type Bug = keyof typeof BUGS;

type Job = { backend: Backend; bug: Bug; kill: boolean; repo: string };
type Fault = {
	mark: string;
	sessionId: string | null;
	changed: string[];
	entries: string[];
	at: number;
};

const [rootArg = '', port = '3978', only] = process.argv.slice(2);
if (!rootArg || !process.env.AGENT_HUB_VM_HOME)
	throw new Error('Give a new folder, and AGENT_HUB_VM_HOME with the saved keys.');
const root = resolve(rootArg);
if (existsSync(root)) throw new Error(`${root} exists. Give a new folder.`);
mkdirSync(join(root, 'config'), { recursive: true });

const cfg = JSON.parse(readFileSync(join(CHECKOUT, 'config', 'agents.json'), 'utf8')) as HubConfig;
for (const [backend, model] of Object.entries(MODELS)) {
	const { vm } = cfg.backends[backend];
	if (!vm) throw new Error(`${backend} has no settings for a VM.`);
	cfg.backends[backend].models = [model];
	vm.hosts.push('registry.npmjs.org');
}
cfg.defaults.allowedRoots = [root];
// One run per case. The original tests judge the work, and a repair would be a second run.
cfg.defaults.autoGateOnIsolate = false;
cfg.defaults.autoRetryOnGateFail = false;
writeFileSync(join(root, 'config', 'agents.json'), JSON.stringify(cfg));

const AS = ['-c', 'user.name=trial', '-c', 'user.email=trial@example.invalid'];
const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 }).trim();

/** The project before the fix, without its history: the fix is in there. */
function repository(name: string, bug: Bug): string {
	const repo = join(root, name);
	mkdirSync(repo);
	const archive = execFileSync('git', ['-C', CHECKOUT, 'archive', `${BUGS[bug].fix}~1`], {
		maxBuffer: 1 << 28,
	});
	execFileSync('tar', ['xf', '-', '-C', repo], { input: archive });
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'add', '-A');
	git(repo, ...AS, 'commit', '-qm', 'start');
	return repo;
}

const jobs: Job[] = [];
for (const kill of [false, true])
	for (const bug of Object.keys(BUGS) as Bug[])
		for (const backend of Object.keys(MODELS) as Backend[]) {
			const name = [backend, bug, kill ? 'kill' : 'plain'].join('/');
			if (only && only !== name) continue;
			jobs.push({ backend, bug, kill, repo: repository(name.replaceAll('/', '-'), bug) });
		}
if (jobs.length === 0) throw new Error(`There is no case ${only}.`);

const { env, command, startHub } = hubIn(root, port);
for (const cli of ['claude', 'opencode', 'pi']) command('--allow-unattended', cli);
const { hub, client } = await startHub();
const db = new DatabaseSync(env.AGENT_HUB_DB, { readOnly: true, timeout: 5000 });
const home = openDevvmHome(env.AGENT_HUB_VM_HOME);

const runOf = (repo: string): Run | null => {
	const row = db.prepare('SELECT id FROM runs WHERE repo = ? ORDER BY rowid DESC').get(repo);
	return row ? readRun(db, String(row.id)) : null;
};
/** Ids of everything the CLI wrote into its conversation so far. */
const ENTRIES = {
	'claude-sub': `cat ~/.claude/projects/*/*.jsonl | grep -oE '"uuid":"[^"]+"'`,
	pi: `find ~/.pi -name '*.jsonl' -exec cat {} + | grep -oE '"id":"[^"]+"'`,
	'opencode-go': `find ~/.local/share/opencode -name '*.db*' -exec cat {} + | grep -aoE '(prt|msg)_[A-Za-z0-9]{20,}'`,
};
const lines = (text: string) => text.split('\n').filter(Boolean);
const memory: Record<string, number> = {};

/** Watches one run from outside, as the hub does not know that it is being tried. */
async function watch(job: Job): Promise<Fault | null> {
	for (;;) {
		await pause(3000);
		const run = runOf(job.repo);
		if (!run || run.state === 'queued') continue;
		if (run.state !== 'active') return null;
		const place = placeOf(db, home, run.id);
		const seen = await place.observe(run).catch(() => null);
		if (seen?.agent !== 'alive') continue;
		const answer = await place
			.ssh(
				`awk '/MemTotal|MemAvailable|SwapTotal|SwapFree/ { v[$1] = $2 } END { print int((v["MemTotal:"] - v["MemAvailable:"] + v["SwapTotal:"] - v["SwapFree:"]) / 1024) }' /proc/meminfo; git -C ~/work status --porcelain | cut -c4-`,
			)
			.catch(() => '');
		const [used, ...changed] = lines(answer);
		memory[job.repo] = Math.max(memory[job.repo] ?? 0, Number(used ?? 0));
		// Installing the tools changes mise.lock. The fault has to come while the agent works on the bug.
		if (!job.kill || changed.every((path) => path === 'mise.lock')) continue;

		const mark = `${job.bug}-${Date.now()}`;
		const entries = lines(
			await place.ssh(`echo ${mark} > ~/work/kept.txt; ${ENTRIES[job.backend]} | sort -u || true`),
		);
		// The VM puts new files on its disk within about 2 s.
		await pause(3000);
		const slot = db.prepare('SELECT id FROM slots WHERE run_id = ?').get(run.id);
		const { stdout } = await home.devvm(home.slots, ['ls', '--json']);
		const vm = (JSON.parse(stdout).vms as { name: string; folder: string }[]).find(
			(v) => v.folder === join(home.slots, String(slot?.id)),
		);
		if (!vm || runOf(job.repo)?.state !== 'active') return null;
		execFileSync('pkill', ['-9', '-f', `limactl hostagent.*${vm.name}/`]);
		return { mark, sessionId: run.sessionId, changed, entries, at: Date.now() };
	}
}

/** What the saved conversation still has of the entries from before the fault. */
function lostEntries(run: Run, fault: Fault): number {
	const folder = join(root, `session-${run.id}`);
	mkdirSync(folder);
	execFileSync('tar', ['xzf', join(home.saves, `${run.id}.tar.gz`), '-C', folder]);
	const text = execFileSync('sh', ['-c', 'find "$1" -type f -exec cat {} +', 'sh', folder], {
		maxBuffer: 1 << 29,
	}).toString('latin1');
	return fault.entries.filter((entry) => !text.includes(entry)).length;
}

async function work(job: Job) {
	const watching = watch(job).catch((error: unknown) => {
		console.error(`${job.repo}: ${String(error)}`);
		return null;
	});
	const reply = await client.callTool(
		{
			name: 'delegate_agent',
			arguments: {
				agent: job.backend,
				prompt: `${BUGS[job.bug].prompt}\n\nNothing is installed yet: "${TOOLS}" and then "${INSTALL}" does it. "${TEST} <test files>" runs tests. Add or change tests for what you fix.`,
				cwd: job.repo,
				isolate: true,
				tier: 'cheap',
			},
		},
		undefined,
		{ timeout: GIVE_UP_MS },
	);
	const { taskId } = reply.structuredContent as { taskId: string };
	const end = await endOf(client, taskId, { pollMs: 10_000, giveUpMs: GIVE_UP_MS });
	const fault = await watching;
	const run = runOf(job.repo);
	if (!run) throw new Error(`${job.repo}: the hub made no run, the task is ${end.state}.`);
	const ref = `refs/agent-hub/runs/${run.id}`;
	const files = lines(git(job.repo, 'diff', '--name-only', run.baseCommit, ref));
	const { steps } = traceJson(db, run.id, 1000);
	const result = {
		cli: job.backend,
		bug: job.bug,
		kill: job.kill,
		end: end.state,
		run: run.id,
		state: run.failure ?? run.state,
		model: run.model,
		effort: run.effort,
		attempts: run.attempt,
		memoryGiB: run.memoryGiB,
		peakMiB: memory[job.repo] ?? null,
		seconds: Math.round(steps.reduce((sum, step) => sum + (step.ms ?? 0), 0) / 1000),
		files,
		repo: job.repo,
		fault: fault && {
			markKept:
				files.includes('kept.txt') && git(job.repo, 'show', `${ref}:kept.txt`).includes(fault.mark),
			sameSession: run.sessionId === fault.sessionId,
			entries: fault.entries.length,
			lostEntries: lostEntries(run, fault),
			changedBefore: fault.changed,
			recoverySeconds: null as number | null,
		},
	};
	if (result.fault && fault) {
		const again = steps.find((s) => s.action.do === 'start_agent' && s.attempt > 1 && !s.error);
		if (again)
			result.fault.recoverySeconds = Math.round(
				(Date.parse(again.at) + (again.ms ?? 0) - fault.at) / 1000,
			);
	}
	console.log(JSON.stringify(result));
	return result;
}

/** The commit of the agent with the original tests, so that tests the agent wrote or changed do not count. */
function withTests(repo: string, commit: string, bug: Bug): string {
	const inIndex = (input: string | undefined, ...args: string[]) =>
		execFileSync('git', ['-C', repo, ...args], {
			encoding: 'utf8',
			input,
			env: { ...process.env, GIT_INDEX_FILE: join(root, 'judge.index') },
		}).trim();
	inIndex(undefined, 'read-tree', commit);
	for (const path of ['scripts/run-tests.mjs', ...BUGS[bug].tests]) {
		const original = execFileSync('git', ['-C', CHECKOUT, 'show', `${BUGS[bug].fix}:${path}`]);
		const blob = inIndex(original.toString(), 'hash-object', '-w', '--stdin');
		inIndex(undefined, 'update-index', '--add', '--cacheinfo', `100644,${blob},${path}`);
	}
	const tree = inIndex(undefined, 'write-tree');
	return inIndex(undefined, ...AS, 'commit-tree', tree, '-p', commit, '-m', 'judged');
}

const measure = <T>(_: string, step: () => Promise<T>) => step();

/** Runs the original tests in a VM without keys. Nothing an agent wrote runs on this computer. */
async function judge(cases: { name: string; run: Run; bug: Bug; commit: string }[]) {
	const slot = join(home.slots, `judge${port}`);
	const placeFor = (bug: Bug) =>
		new DevvmPlace(home, slot, {
			cpus: 2,
			timeoutSeconds: 600,
			checkpointSeconds: 600,
			setup: 'true',
			verify: `${TOOLS} && ${INSTALL} && ${TEST} ${BUGS[bug].tests.join(' ')}`,
			verifySeconds: 900,
			secret: null,
			hosts: ['registry.npmjs.org'],
		});
	const first = cases[0];
	if (!first) return {};
	const opened = { ...first.run, id: randomUUID(), memoryGiB: 2 as const };
	await placeFor(first.bug).open(opened, measure);
	const verdicts: Record<string, { passed: boolean; log: string }> = {};
	for (const { name, run, bug, commit } of cases) {
		const place = placeFor(bug);
		await place.observe(opened);
		const id = randomUUID();
		const passed = await place.verify({ ...run, id }, withTests(run.repo, commit, bug));
		const log = join(home.saves, `${id}.${run.attempt}.verify.log`);
		verdicts[name] = { passed, log };
		console.log(JSON.stringify({ judged: name, passed, log }));
	}
	await placeFor(first.bug).close();
	return verdicts;
}

const results = await Promise.all(jobs.map(work));
writeFileSync(join(root, 'runs.json'), JSON.stringify(results, null, '\t'));
let spare: { id: string } | undefined;
while (!spare) {
	await pause(500);
	spare = db.prepare('SELECT id FROM slots WHERE run_id IS NULL').get() as typeof spare;
}
await client.close();
hub.kill('SIGTERM');
const remove = ['rm', '--here', '--force', '--no-export', '--no-clone-check'];
await home.devvm(join(home.slots, spare.id), remove);

// Without the fix the tests have to fail, and with it to pass. Otherwise they judge nothing.
const cases = results.flatMap(({ run: id, bug, cli, kill, repo }) => {
	const run = readRun(db, id);
	const commit = git(repo, 'rev-parse', `refs/agent-hub/runs/${run.id}`);
	const all = [{ name: `${cli}/${bug}/${kill ? 'kill' : 'plain'}`, run, bug, commit }];
	if (results.find((r) => r.bug === bug)?.repo !== repo) return all;
	git(repo, 'fetch', '-q', '--no-tags', CHECKOUT, git(CHECKOUT, 'rev-parse', BUGS[bug].fix));
	return [
		{ name: `${bug} without the fix`, run, bug, commit: run.baseCommit },
		{ name: `${bug} with the fix`, run, bug, commit: git(repo, 'rev-parse', 'FETCH_HEAD') },
		...all,
	];
});
const verdicts = await judge(cases);
writeFileSync(join(root, 'result.json'), JSON.stringify({ results, verdicts }, null, '\t'));
