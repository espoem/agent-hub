/**
 * Real models and the lint and test gate. The task leaves out a rule that only lint knows, so the first check
 * should fail, the hub should send the agent back with what lint said, and the second check should pass.
 * Usage: AGENT_HUB_VM_HOME=<folder with the saved keys> tsx scripts/gate-trial.ts <new folder> [port]
 * It uses the accounts of the user and takes a few minutes.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDevvmHome } from '../src/core/execution/image';
import type { HubConfig } from '../src/core/types';
import { CHECKOUT, endOf, hubIn, pause } from './golden/hub';

const GIVE_UP_MS = 30 * 60_000;
/** The cheapest model of each account. */
const MODELS = {
	'claude-sub': 'claude-haiku-5-5',
	'opencode-go': 'deepseek-v4.1-flash',
	pi: 'deepseek-v4.1-flash',
};
const FILES = {
	'package.json': JSON.stringify({
		name: 'gate',
		private: true,
		type: 'module',
		scripts: { lint: 'node lint.js', test: 'node --test' },
	}),
	'package-lock.json': JSON.stringify({
		name: 'gate',
		lockfileVersion: 3,
		packages: { '': { name: 'gate' } },
	}),
	'text.js': 'export const upper = (text) => text.toUpperCase();\n',
	'text.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';
import { upper } from './text.js';
test('upper', () => assert.equal(upper('a'), 'A'));
`,
	'lint.js': `import { readFileSync } from 'node:fs';
const text = readFileSync('text.js', 'utf8');
if (/slugify/.test(text) && !/@example/.test(text)) {
	console.error('text.js: slugify needs a JSDoc comment with an @example.');
	process.exit(1);
}
`,
};
const PROMPT =
	'Add slugify(text) to text.js: lower case, words joined with "-", nothing else but a-z and 0-9. Add a test to text.test.js. Do not open or run lint.js and do not run "npm run lint": the hub runs it afterwards.';

const [rootArg = '', port = '3987'] = process.argv.slice(2);
if (!rootArg || !process.env.AGENT_HUB_VM_HOME)
	throw new Error('Give a new folder, and AGENT_HUB_VM_HOME with the saved keys.');
const root = resolve(rootArg);
if (existsSync(root)) throw new Error(`${root} exists. Give a new folder.`);
mkdirSync(join(root, 'config'), { recursive: true });
const cfg = JSON.parse(readFileSync(join(CHECKOUT, 'config', 'agents.json'), 'utf8')) as HubConfig;
for (const [backend, model] of Object.entries(MODELS)) cfg.backends[backend].models = [model];
cfg.defaults.allowedRoots = [root];
writeFileSync(join(root, 'config', 'agents.json'), JSON.stringify(cfg));

const { env, command, startHub } = hubIn(root, port);
for (const cli of ['claude', 'opencode', 'pi']) command('--allow-unattended', cli);
const { hub, client } = await startHub();
const db = new DatabaseSync(env.AGENT_HUB_DB, { readOnly: true, timeout: 5000 });

const results = await Promise.all(
	Object.keys(MODELS).map(async (backend) => {
		const repo = join(root, backend);
		mkdirSync(repo);
		for (const [name, text] of Object.entries(FILES)) writeFileSync(join(repo, name), text);
		const git = (...args: string[]) =>
			execFileSync('git', [
				'-C',
				repo,
				'-c',
				'user.name=t',
				'-c',
				'user.email=t@example.invalid',
				...args,
			]);
		git('init', '-q', '-b', 'main');
		git('add', '-A');
		git('commit', '-qm', 'start');
		const reply = await client.callTool(
			{
				name: 'delegate_agent',
				arguments: {
					agent: backend,
					role: 'implementer',
					prompt: PROMPT,
					cwd: repo,
					tier: 'cheap',
				},
			},
			undefined,
			{ timeout: GIVE_UP_MS },
		);
		const { taskId } = reply.structuredContent as { taskId: string };
		const { state, diff } = await endOf(client, taskId, { pollMs: 3000, giveUpMs: GIVE_UP_MS });
		const runs = db
			.prepare('SELECT id, state, failure, attempt FROM runs WHERE task_id = ? ORDER BY rowid')
			.all(taskId);
		const [gate] = db
			.prepare(
				"SELECT metadata_json AS report FROM events WHERE task_id = ? AND event_type IN ('gate.passed', 'gate.failed') ORDER BY rowid DESC",
			)
			.all(taskId);
		const asked = db.prepare('SELECT subject FROM approvals').all();
		return {
			backend,
			state,
			runs,
			gate: gate ? JSON.parse(String(gate.report)) : null,
			asked,
			example: diff.includes('@example'),
		};
	}),
);
writeFileSync(join(root, 'result.json'), JSON.stringify(results, null, '\t'));
console.log(JSON.stringify(results, null, '\t'));

let spare: { id: string } | undefined;
while (!spare) {
	await pause(500);
	spare = db.prepare('SELECT id FROM slots WHERE run_id IS NULL').get() as typeof spare;
}
await client.close();
hub.kill('SIGTERM');
const home = openDevvmHome(env.AGENT_HUB_VM_HOME);
const remove = ['rm', '--here', '--force', '--no-export', '--no-clone-check'];
await home.devvm(join(home.slots, spare.id), remove);
process.exitCode = results.every(({ gate, example }) => gate?.passed && gate.retried && example)
	? 0
	: 1;
