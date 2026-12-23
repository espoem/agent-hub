/**
 * Eight tasks at once through a real hub over HTTP, in real VMs, with models that give fixed answers. No account.
 * Then one task that waits for the consent of the user, and one whose hub is killed while the agent works.
 * Usage: tsx scripts/queue-golden.ts <empty folder with a short path> [port]
 * AGENT_HUB_VM_HOME can name a folder where the image of the VMs is already built.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openDevvmHome } from '../src/core/execution/image';
import { AGENT_CLIS, type Run } from '../src/core/execution/run';
import type { HubConfig } from '../src/core/types';
import { MODELS, setupScript } from './golden/setup';

const TASKS = ['claude', 'copilot', 'opencode', 'pi', 'agy', 'claude', 'opencode', 'pi'] as const;
const GIVE_UP_MS = 40 * 60_000;

const [rootArg = '', portArg = '3977'] = process.argv.slice(2);
if (!rootArg) throw new Error('Give an empty folder.');
const root = resolve(rootArg);
if (existsSync(root)) throw new Error(`${root} exists. Give a new folder.`);
const checkout = resolve(import.meta.dirname, '..');
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

mkdirSync(join(root, 'config'), { recursive: true });
const cfg = JSON.parse(readFileSync(join(checkout, 'config', 'agents.json'), 'utf8')) as HubConfig;
const backendOf = new Map<Run['cli'], string>();
for (const [id, backend] of Object.entries(cfg.backends)) {
	const cli = AGENT_CLIS.find((c) => c === backend.cmd);
	if (!cli || !backend.vm) continue;
	backend.models = [MODELS[cli]];
	backend.place = { read: 'vm', write: 'vm' };
	backend.vm = { modelPrefix: '', key: null, hosts: [], setup: setupScript(0), maxOpen: 1 };
	if (!backendOf.has(cli)) backendOf.set(cli, id);
}
cfg.defaults.allowedRoots = [root];
writeFileSync(join(root, 'config', 'agents.json'), JSON.stringify(cfg));

const env = {
	...process.env,
	AGENT_HUB_HOME: root,
	AGENT_HUB_CONFIG: join(root, 'config', 'agents.json'),
	AGENT_HUB_DB: join(root, 'hub.sqlite'),
	AGENT_HUB_LOCK: join(root, 'hub.lock'),
	AGENT_HUB_SUPERVISED_DIR: root,
	AGENT_HUB_VM_HOME: process.env.AGENT_HUB_VM_HOME ?? join(root, 'vm'),
	AGENT_HUB_PORT: portArg,
	AGENT_HUB_HOST: '127.0.0.1',
	AGENT_HUB_URL: `http://127.0.0.1:${portArg}`,
	AGENT_HUB_TOKEN: '',
};
const hubArgs = (...args: string[]) => [
	...process.execArgv,
	join(checkout, 'src', 'cli', 'hub.ts'),
	...args,
];
for (const cli of AGENT_CLIS)
	execFileSync(process.execPath, hubArgs('--allow-unattended', cli), { cwd: root, env });

const repos = TASKS.map((cli, i) => {
	const repo = join(root, `repo-${i}-${cli}`);
	mkdirSync(repo);
	const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
	git('init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'a.txt'), 'a\n');
	git('add', '-A');
	git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'a');
	return repo;
});

const log = createWriteStream(join(root, 'hub.log'));
async function startHub() {
	const hub = spawn(process.execPath, hubArgs('--http'), { cwd: root, env });
	hub.stderr.pipe(log, { end: false });
	hub.stdout.pipe(log, { end: false });
	for (let left = 60; left > 0; left--) {
		await pause(500);
		const client = new Client({ name: 'queue-golden', version: '1.0.0' });
		const transport = new StreamableHTTPClientTransport(new URL(`${env.AGENT_HUB_URL}/mcp`));
		const connected = await client.connect(transport).then(
			() => true,
			() => false,
		);
		if (connected) return { hub, client };
	}
	hub.kill();
	throw new Error('The hub did not start.');
}
let { hub, client } = await startHub();

const db = new DatabaseSync(env.AGENT_HUB_DB, { readOnly: true, timeout: 5000 });
let most = 0;
const reasons = new Set<string>();
let mostVms = 0;
const watch = setInterval(() => {
	const open = db
		.prepare(
			'SELECT COUNT(*) AS n FROM slots JOIN runs ON run_id = runs.id WHERE settled_at IS NULL',
		)
		.get();
	most = Math.max(most, Number(open?.n));
	const limactl = execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' })
		.split('\n')
		.filter((l) => l.includes('limactl hostagent') && l.includes(env.AGENT_HUB_VM_HOME)).length;
	mostVms = Math.max(mostVms, limactl);
	for (const row of db.prepare("SELECT status_text FROM tasks WHERE state = 'working'").all())
		reasons.add(String(row.status_text).replace(/^Run \S+ /, ''));
}, 1000);

type Envelope = { taskId: string; status: string; summary: string; changedFiles: string[] };
const delegate = async (cli: Run['cli'], repo: string, command: string) => {
	const reply = await client.callTool(
		{
			name: 'delegate_agent',
			arguments: {
				agent: backendOf.get(cli),
				prompt: `RUN:${command}`,
				cwd: repo,
				isolate: true,
			},
		},
		undefined,
		{ timeout: GIVE_UP_MS },
	);
	return reply.structuredContent as Envelope;
};
/** State and changes of a task when it ends, as an MCP client sees them. */
const endOf = async (taskId: string) => {
	const until = Date.now() + GIVE_UP_MS;
	for (;;) {
		const { structuredContent } = await client.callTool({
			name: 'task_inspect',
			arguments: { task_id: taskId, include_diff: true },
		});
		const { state, diff } = structuredContent as { state: string; diff?: { rawDiff: string } };
		if ((state !== 'working' && state !== 'submitted') || Date.now() > until)
			return { state, diff: diff?.rawDiff ?? '' };
		await pause(1000);
	}
};

const startedAt = Date.now();
let early = 0;
const ends = await Promise.all(
	TASKS.map(async (cli, i) => {
		const first = await delegate(cli, repos[i], `echo work-${i} > w.txt`);
		if (first.status === 'working') early += 1;
		return endOf(first.taskId);
	}),
);
const seconds = Math.round((Date.now() - startedAt) / 1000);
const good = ends.filter(
	({ state, diff }, i) =>
		(state === 'completed' || state === 'input-required') && diff.includes(`+work-${i}`),
).length;

execFileSync(process.execPath, hubArgs('--forbid-unattended', 'claude'), { cwd: root, env });
const asked = await delegate('claude', repos[0], 'echo consent > w.txt');
execFileSync(process.execPath, hubArgs('--allow-unattended', 'claude'), { cwd: root, env });
const consent = await endOf(asked.taskId);

const lost = delegate('pi', repos[3], 'echo crash > w.txt; sleep 15').catch(() => null);
let left: { task: string; run: string } | undefined;
while (!left) {
	await pause(300);
	left = db
		.prepare(
			"SELECT task_id AS task, id AS run FROM runs WHERE state = 'active' AND settled_at IS NULL",
		)
		.get() as typeof left;
}
await pause(4000);
hub.kill('SIGKILL');
// The call died with the hub. Closing the client ends the wait for its answer.
await client.close().catch(() => {});
await lost;
({ hub, client } = await startHub());
const crash = await endOf(left.task);
clearInterval(watch);

const runs = db.prepare('SELECT cli, state, failure, attempt FROM runs ORDER BY rowid').all();
const result = {
	tasks: TASKS.length,
	finished: good,
	mostRunsAtOnce: most,
	mostVmsAtOnce: mostVms,
	answeredEarly: early,
	seconds,
	consent: {
		firstAnswer: asked.status,
		told: asked.summary.includes('--allow-unattended claude'),
		end: consent.state,
		kept: consent.diff.includes('+consent'),
	},
	crash: { end: crash.state, kept: crash.diff.includes('+crash') },
	runs,
	reasons: [...reasons],
};
writeFileSync(join(root, 'results.json'), JSON.stringify(result, null, '\t'));
console.log(JSON.stringify(result, null, '\t'));
// The idle hub prepares a VM for the next run. It is removed when it is finished, so nothing stays behind.
let spare: { id: string } | undefined;
while (!spare) {
	await pause(500);
	spare = db.prepare('SELECT id FROM slots WHERE run_id IS NULL').get() as typeof spare;
}
await client.close();
hub.kill('SIGTERM');
const home = openDevvmHome(env.AGENT_HUB_VM_HOME);
await home.devvm(join(home.slots, spare.id), [
	'rm',
	'--here',
	'--force',
	'--no-export',
	'--no-clone-check',
]);
const passed =
	good === TASKS.length
	&& most <= 2
	&& mostVms <= 2
	&& asked.status === 'working'
	&& result.consent.told
	&& result.consent.kept
	&& crash.state === 'input-required'
	&& result.crash.kept;
process.exitCode = passed ? 0 : 1;
