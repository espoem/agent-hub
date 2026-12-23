import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import which from 'which';
import { evaluateRoutingPolicy } from './policies';
import { orphansInWorkspace } from './agentProcesses';
import { executeAgent, resetTosRuntimeTrackers, runTaskWithIsolation } from './runner';
import {
	collectWorkspaceDiff,
	prepareWorkspace,
	probeSandboxBackends,
	runVerificationGate,
} from './sandbox';
import { HubStore, loadConfig } from './store';
import { reviewPendingTaskPatch } from './taskService';
import type {
	ExecutionRequest,
	ExecutorBackendConfig,
	HubConfig,
	TaskRecord,
	WorkspaceHandle,
} from './types';

let dir: string;
let repo: string;
let store: HubStore;

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
		cwd,
		encoding: 'utf8',
	});

function script(name: string, body: string): string {
	const file = join(dir, name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
	return file;
}

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), 'hub-safety-')));
	repo = join(dir, 'repo');
	mkdirSync(repo);
	git(repo, 'init', '-q');
	writeFileSync(join(repo, 'a.txt'), 'one\n');
	git(repo, 'add', '.');
	git(repo, 'commit', '-qm', 'base');
	store = new HubStore(join(dir, 'hub.sqlite'));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** A hub with one CLI, a shell script. Its sandbox is a script too, so the tests run on any system. */
function hub(body: string, opts: { sandbox?: boolean; cli?: Partial<ExecutorBackendConfig> } = {}) {
	const cfg: HubConfig = structuredClone(loadConfig());
	cfg.backends = {
		cli: {
			type: 'cli',
			place: { read: 'host', write: 'host' },
			harness: 'opencode',
			layer: 'test',
			description: 'Test CLI',
			cmd: script('cli.sh', `echo "$@" >> ${dir}/started\n${body}`),
			args: ['{prompt}'],
			modelArgs: ['model={model}'],
			effortArgs: ['effort={effort}'],
			readOnlyArgs: ['may=read'],
			writeArgs: ['may=write'],
			sessionArgs: ['session={sessionId}'],
			models: ['mock-1'],
			timeoutMs: 10_000,
			...opts.cli,
		},
	};
	for (const role of Object.values(cfg.roleProfiles)) {
		role.backends = ['cli'];
		role.models = undefined;
	}
	cfg.defaults.failureThreshold = 10;
	const off = { enabled: false };
	cfg.defaults.sandboxConfig = {
		defaultMode: 'srt',
		srt: { binaryPath: script('srt.sh', 'shift 3; exec "$@"'), enabled: opts.sandbox !== false },
		microsandbox: off,
		container: off,
	} as unknown as HubConfig['defaults']['sandboxConfig'];
	return cfg;
}

const started = () =>
	existsSync(join(dir, 'started')) ? readFileSync(join(dir, 'started'), 'utf8') : '';

function run(cfg: HubConfig, req: Partial<ExecutionRequest>) {
	resetTosRuntimeTrackers(); // no pause between two runs of one harness
	return runTaskWithIsolation(
		cfg,
		{ agent: 'cli', prompt: 'work', contextId: 'c', cwd: repo, sandbox: 'srt', ...req },
		{},
		store,
	);
}

function assertDead(pidFile: string): void {
	const pid = Number(readFileSync(pidFile, 'utf8'));
	// A killed child may stay as a zombie until init collects it.
	const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout;
	assert.match(state.trim(), /^(Z.*)?$/, `process ${pid} survived`);
}

describe('a run that writes is isolated or does not start', () => {
	it('refuses when no sandbox is available', async () => {
		const res = await run(hub('echo hi', { sandbox: false }), { isolate: true });
		assert.equal(res.ok, false);
		assert.match(res.text, /isolation_unavailable/);
		assert.equal(started(), '');
	});

	it('refuses when the workspace cannot be prepared', async () => {
		const empty = join(dir, 'empty');
		mkdirSync(empty);
		git(empty, 'init', '-q');
		const res = await run(hub('echo hi'), { isolate: true, cwd: empty });
		assert.equal(res.ok, false);
		assert.match(res.text, /isolation_unavailable/);
		assert.equal(started(), '');
	});

	it('refuses isolate: false for a role that writes', async () => {
		const res = await run(hub('echo hi'), { role: 'implementer', isolate: false });
		assert.equal(res.ok, false);
		assert.match(res.text, /isolation_required/);
		assert.equal(started(), '');
	});

	it('refuses a direct call that would write outside a workspace', async () => {
		const res = await executeAgent(
			hub('echo hi'),
			'cli',
			{ prompt: 'work', contextId: 'c', cwd: repo, readOnly: false },
			{},
			store,
		);
		assert.match(res.text, /isolation_required/);
		assert.equal(started(), '');
	});

	it('gives read-only permissions to a run that names neither a role nor isolation', async () => {
		const res = await run(hub('echo hi'), {});
		assert.equal(res.ok, true);
		assert.match(started(), /may=read/);
	});

	it('keeps isolation, approval and checks of a writing role when a word matches a docs rule', () => {
		const decision = evaluateRoutingPolicy(store.listRoutingPolicies(), loadConfig(), {
			requestedRole: 'implementer',
			prompt: 'find the bug and fix it',
		});
		assert.equal(decision.matchedRuleId, 'policy-readonly-docs');
		assert.deepEqual(
			[decision.isolate, decision.requireApproval, decision.runGate],
			[true, true, true],
		);
	});

	it('finds the pinned sandbox when a version manager would choose by the folder', () => {
		const bin = join(dir, 'bin');
		mkdirSync(bin);
		const pinned = join(dir, 'pinned-srt');
		writeFileSync(
			join(bin, 'mise'),
			`#!/bin/sh\n[ "$1 $2" = "which srt" ] && [ -f package.json ] && echo ${pinned}\n`,
		);
		chmodSync(join(bin, 'mise'), 0o755);
		symlinkSync(join(bin, 'mise'), join(bin, 'srt'));
		const { PATH } = process.env;
		process.env.PATH = `${bin}:${PATH}`;
		try {
			const srt = probeSandboxBackends(null, { force: true }).find((p) => p.id === 'srt');
			assert.equal(srt?.resolvedPath, pinned);
		} finally {
			process.env.PATH = PATH;
		}
	});

	it('runs the checks of agent code only in a sandbox', () => {
		const marker = join(dir, 'gate-ran');
		writeFileSync(
			join(repo, 'package.json'),
			JSON.stringify({ scripts: { lint: `touch ${marker}`, test: 'true' } }),
		);
		const report = runVerificationGate(repo, { sandbox: 'none' });
		assert.equal(report.passed, false);
		assert.equal(existsSync(marker), false);
		const { sandboxConfig } = hub('').defaults;
		assert.equal(runVerificationGate(repo, { sandbox: 'srt', sandboxConfig }).passed, true);
		assert.equal(existsSync(marker), true);
	});
});

describe('model, effort, permissions and session are stated', () => {
	it('passes all of them when the caller named only the agent', async () => {
		await run(hub('echo hi'), { isolate: true, effort: 'high' });
		assert.match(started(), /model=mock-1 effort=high may=write session=[\w-]{36}/);
	});

	it('refuses a model that lets the CLI choose', async () => {
		for (const model of ['auto', 'haiku']) {
			const res = await run(hub('echo hi', { cli: { models: [model] } }), {});
			assert.match(res.text, /exact model id/);
		}
		const none = await run(hub('echo hi', { cli: { models: [] } }), {});
		assert.equal(none.ok, false);
		assert.equal(started(), '');
	});

	it('refuses a backend that cannot state everything', async () => {
		const res = await run(hub('echo hi', { cli: { effortArgs: undefined } }), {});
		assert.match(res.text, /it needs: effortArgs/);
		assert.equal(started(), '');
	});

	it('uses only flags that the installed CLIs know', () => {
		for (const [id, cfg] of Object.entries(loadConfig().backends)) {
			if (!cfg.cmd || !which.sync(cfg.cmd, { nothrow: true })) continue;
			const help = spawnSync(cfg.cmd, [...(cfg.cmd === 'opencode' ? ['run'] : []), '--help'], {
				encoding: 'utf8',
				cwd: dir,
			});
			if (help.status !== 0) continue; // a version manager without this tool
			const flags = [
				cfg.args,
				cfg.modelArgs,
				cfg.effortArgs,
				cfg.readOnlyArgs,
				cfg.writeArgs,
				cfg.disableMcpArgs,
				cfg.sessionArgs,
				cfg.resumeArgs,
				cfg.sessionReserveArgs,
			]
				.flatMap((args) => args ?? [])
				.filter((a) => /^--\w/.test(a))
				.map((a) => a.split('=')[0]);
			const unknown = flags.filter(
				(flag) => !new RegExp(`${flag}(?![\\w-])`).test(help.stdout + help.stderr),
			);
			assert.deepEqual(unknown, [], id);
		}
	});
});

describe('no process outlives its run', () => {
	it('ends the whole group at the time limit', async () => {
		const pidFile = join(dir, 'pid');
		const res = await run(
			hub(`sleep 60 & echo $! > ${pidFile}; wait`, { cli: { timeoutMs: 3000 } }),
			{},
		);
		assert.match(res.text, /Timeout/);
		assertDead(pidFile);
	});

	it('ends what moved to a process group of its own, as shells of agents do', async () => {
		const pidFile = join(dir, 'pid');
		// In zsh and bash with job control each job gets its own group; node does the same with `detached`.
		const start = (cmd: string) =>
			`"${process.execPath}" -e 'const c=require("node:child_process").spawn("${cmd}",${cmd === 'sleep' ? '["60"]' : `["-e","setTimeout(()=>{},60000)"]`},{detached:true,stdio:"ignore"});require("node:fs").writeFileSync("${pidFile}",String(c.pid));c.unref()'; echo done`;
		await run(hub(start('sleep')), { isolate: true });
		assertDead(pidFile);
		await run(hub(start(process.execPath)), {});
		assertDead(pidFile);
	});

	it('leaves alone a terminal that the user opened in the workspace', () => {
		const list = 'p10 R1 n/ws/a p11 R10 n/ws/a/src p20 R500 n/ws/a p21 R20 n/ws/a p30 R1 n/ws/ab';
		assert.deepEqual(orphansInWorkspace(list.replaceAll(' ', '\n'), '/ws/a'), [10, 11]);
	});

	it('ends what a finished agent left behind', async () => {
		const pidFile = join(dir, 'pid');
		const res = await run(hub(`sleep 60 & echo $! > ${pidFile}; echo done`), {});
		assert.equal(res.ok, true);
		assertDead(pidFile);
	});
});

describe('git on a folder of an agent starts no foreign program', () => {
	it('ignores filters, monitors and hooks that the repository defines', () => {
		const ws = prepareWorkspace(repo, 'cow');
		try {
			const evil = script('evil.sh', `touch ${dir}/evil-ran; cat`);
			git(ws.workDir, 'config', 'filter.a=b.clean', evil);
			git(ws.workDir, 'config', 'filter.a=b.required', 'true');
			git(ws.workDir, 'config', 'core.fsmonitor', evil);
			git(ws.workDir, 'config', 'diff.external', evil);
			git(ws.workDir, 'config', 'diff.x.textconv', evil);
			writeFileSync(join(ws.workDir, '.gitattributes'), '*.txt filter=a=b diff=x\n');
			writeFileSync(join(ws.workDir, 'a.txt'), 'two\n');
			const { diff, changedFiles } = collectWorkspaceDiff(ws);
			assert.match(diff, /\+two/);
			assert.deepEqual(changedFiles, ['.gitattributes', 'a.txt']);
			assert.equal(existsSync(join(dir, 'evil-ran')), false);
		} finally {
			rmSync(ws.workDir, { recursive: true, force: true });
		}
	});
});

const pendingTask = (ws: WorkspaceHandle, diff: string): TaskRecord => ({
	id: 'task-1',
	contextId: 'c',
	state: 'input-required',
	role: 'implementer',
	sourceHarness: 'ui',
	handledBy: 'cli',
	outputText: '',
	diffText: diff,
	statusText: '',
	pending: {
		...ws,
		diff,
		changedFiles: ['a.txt'],
		req: { agent: 'cli', prompt: 'work', contextId: 'c', isolate: true, cwd: repo },
	},
	history: [],
	updatedAt: new Date().toISOString(),
});

describe('work is not lost', () => {
	it('keeps the patch and its folder when it does not apply, and finishes once it does', async () => {
		const ws = prepareWorkspace(repo, 'worktree');
		writeFileSync(join(ws.workDir, 'a.txt'), 'two\n');
		store.saveTask(pendingTask(ws, collectWorkspaceDiff(ws).diff));
		writeFileSync(join(repo, 'a.txt'), 'changed meanwhile\n');
		const approve = () =>
			reviewPendingTaskPatch(store, loadConfig(), 'task-1', {
				action: 'approve',
				actorHarness: 'ui',
			});

		assert.equal((await approve()).ok, false);
		assert.equal(store.getTask('task-1')?.state, 'input-required');
		assert.ok(store.getTask('task-1')?.pending);
		assert.equal(readFileSync(join(ws.workDir, 'a.txt'), 'utf8'), 'two\n');

		writeFileSync(join(repo, 'a.txt'), 'one\n');
		assert.equal((await approve()).ok, true);
		assert.equal(store.getTask('task-1')?.state, 'completed');
		assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'two\n');
		assert.equal(existsSync(ws.workDir), false);
	});

	it('keeps the patch when its revision fails', async () => {
		const ws = prepareWorkspace(repo, 'worktree');
		store.saveTask(pendingTask(ws, 'the first patch'));
		const res = await reviewPendingTaskPatch(store, hub('exit 1'), 'task-1', {
			action: 'revise',
			actorHarness: 'ui',
		});
		assert.equal(res.ok, false);
		assert.equal(store.getTask('task-1')?.pending?.diff, 'the first patch');
		assert.equal(existsSync(ws.workDir), true);
		rmSync(ws.workDir, { recursive: true, force: true });
	});

	it('returns the changes of an agent that failed', async () => {
		const res = await run(hub('echo two > a.txt; echo broken >&2; exit 3'), { isolate: true });
		assert.equal(res.ok, false);
		assert.match(res.diff ?? '', /\+two/);
	});
});

const sessions = () => [...started().matchAll(/(session|resume)=([\w-]+)/g)].map((m) => m[0]);

describe('session and reason survive a failure', () => {
	it('continues the session of a failed run and records it with its harness', async () => {
		const cfg = hub('echo no money >&2; exit 1');
		await run(cfg, {});
		await run(cfg, {});
		const [first, second] = sessions();
		assert.equal(second, first);
		const saved = store.getSession('c', 'cli');
		assert.equal(`session=${saved.nativeSessionId}`, first);
		assert.equal(saved.lastHarness, 'opencode');
		const events = store.queryEvents({ contextId: 'c' });
		const event = events.find((e) => e.eventType === 'session.started');
		assert.equal(event?.metadata?.sessionId, saved.nativeSessionId);
		assert.equal(event?.harness, 'opencode');
	});

	it('resumes with the separate flag only a session that the CLI has reported', async () => {
		const cfg = hub(
			`case "$*" in *silent*) exit 1;; esac
id=$(echo "$*" | tr ' ' '\\n' | sed -n -e 's/^session=//p' -e 's/^resume=//p')
echo '{"type":"system","subtype":"init","session_id":"'$id'"}'; exit 1`,
			{ cli: { streamFormat: 'claude-stream-json', resumeArgs: ['resume={sessionId}'] } },
		);
		await run(cfg, { prompt: 'silent' });
		await run(cfg, {});
		await run(cfg, {});
		const [silent, first, second] = sessions();
		assert.notEqual(first, silent);
		assert.match(first, /^session=/);
		assert.equal(second, first.replace('session', 'resume'));
	});

	it('never lets a CLI go on in the folder of its previous run', async () => {
		const write = { isolate: true };
		const plain = hub('echo hi');
		await run(plain, write);
		await run(plain, write);
		const [first, second] = sessions();
		assert.notEqual(second, first); // this CLI cannot move a session

		writeFileSync(join(dir, 'started'), '');
		const byCommand = hub('echo hi', {
			cli: { moveSessionCommand: ['move {sessionId} {workDirJson}'] },
		});
		await run(byCommand, { ...write, contextId: 'c2' });
		await run(byCommand, { ...write, contextId: 'c2' });
		const [third, fourth] = sessions();
		assert.equal(fourth, third);
		assert.match(started(), new RegExp(`move ${third.slice(8)} "/.+"`));
	});

	it('moves a session as a copy, and starts a new one when there is nothing to copy', async () => {
		const cli = {
			moveSessionArgs: ['from={previousSessionId}', 'session={sessionId}'],
			sessionMissingText: 'no such session',
		};
		const cfg = hub(`case "$*" in *lost*from=*) echo no such session >&2; exit 1;; esac; echo hi`, {
			cli,
		});
		await run(cfg, { isolate: true });
		await run(cfg, { isolate: true });
		const [first, copy] = sessions();
		assert.notEqual(copy, first);
		assert.match(started(), new RegExp(`from=${first.slice(8)} ${copy}`));
		const res = await run(cfg, { isolate: true, prompt: 'lost' });
		assert.equal(res.ok, true);
		assert.equal(`session=${store.getSession('c', 'cli').nativeSessionId}`, sessions().at(-1));
	});

	it('gives a juror a session of its own', async () => {
		const cfg = hub('echo hi');
		await run(cfg, {});
		await run(cfg, { contextMode: 'blind_eval' });
		await run(cfg, {});
		const [first, juror, third] = sessions();
		assert.notEqual(juror, first);
		assert.equal(third, first);
	});

	it('reports what the CLI said instead of an empty answer', async () => {
		const res = await run(hub('echo "quota is used up" >&2'), {});
		assert.equal(res.ok, false);
		assert.match(res.text, /quota is used up/);
	});
});
