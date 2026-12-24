import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import {
	changedSettings,
	chooseSandbox,
	findSandbox,
	probe,
	readOpenings,
	SAFE_CLIS,
	safeLaunch,
	SANDBOXES,
	snapshotSettings,
	withSession,
	wrap,
} from './safeLaunch';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'safe-launch-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dir: string;
let project: string;
let stateDir: string;
beforeEach(() => {
	dir = mkdtempSync(join(root, 'case-'));
	project = join(dir, 'project');
	stateDir = join(dir, 'state');
	mkdirSync(project);
	mkdirSync(stateDir);
});

/** Called like srt: `--settings <file> -- <command>`. The probe runs bash, everything else is the agent. */
function fakeSandbox(onProbe: string, onAgent = ':'): string {
	const path = join(dir, 'fake-sandbox');
	writeFileSync(
		path,
		`#!/bin/sh\nshift 3\ncase "$1" in\n*/bash) ${onProbe} ;;\n*) ${onAgent} ;;\nesac\n`,
	);
	chmodSync(path, 0o755);
	return path;
}
const HOLDS = 'touch inside keys-closed network-closed';
const git = (...args: string[]) =>
	execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
		cwd: project,
		encoding: 'utf8',
	});
const journal = () =>
	readFileSync(join(stateDir, 'supervised-runs.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));
const launch = (
	cli: (typeof SAFE_CLIS)[number],
	args: string[],
	srt: string,
	said: string[] = [],
) =>
	safeLaunch({
		cli,
		args,
		project,
		stateDir,
		findBinary: (name) => (name === 'srt' ? srt : null),
		warn: (text) => said.push(text),
	});
const noReserve = () => assert.fail('reserved a session');

describe('sandbox test before the start', () => {
	it('passes only a sandbox that refuses all three', async (t) => {
		const home = process.env.HOME;
		t.after(() => {
			process.env.HOME = home;
		});
		process.env.HOME = dir;
		mkdirSync(join(dir, '.ssh'));
		const cases = {
			[HOLDS]: 'works',
			'touch inside keys-closed': 'leaks',
			'touch inside network-closed': 'leaks',
			[`${HOLDS} ../outside`]: 'leaks',
			'exit 0': 'broken',
		};
		for (const [script, expected] of Object.entries(cases)) {
			assert.equal(await probe('srt', fakeSandbox(script), stateDir), expected, script);
		}
		assert.equal(await probe('srt', null, stateDir), 'missing');
		rmSync(join(dir, '.ssh'), { recursive: true });
		const noKeys = fakeSandbox('touch inside network-closed');
		assert.equal(await probe('srt', noKeys, stateDir), 'works', 'without a key folder');
		assert.deepEqual(readdirSync(stateDir), [], 'the probe cleans up');
	});

	it('asks srt only after cplt failed and starts nothing when both fail', async () => {
		const asked: string[] = [];
		const said: string[] = [];
		const answer = (cplt: 'works' | 'leaks', srt: 'works' | 'broken') =>
			chooseSandbox(
				(name) => {
					asked.push(name);
					return name === 'cplt' ? cplt : srt;
				},
				(text) => said.push(text),
			);
		assert.equal(await answer('works', 'works'), 'cplt');
		assert.deepEqual(asked, ['cplt']);
		assert.equal(await answer('leaks', 'works'), 'srt');
		assert.match(said[0], /Using srt, because: cplt leaks/);
		await assert.rejects(answer('leaks', 'broken'), /not started.*cplt leaks, srt broken/);
	});

	for (const name of SANDBOXES) {
		const bin = findSandbox(name);
		// On Linux both need namespaces that a CI container may refuse.
		it(`real ${name} passes`, { skip: !bin || process.platform !== 'darwin' }, async () => {
			const outsideTmp = mkdtempSync(join(homedir(), '.agent-hub-test-'));
			try {
				assert.equal(await probe(name, bin, outsideTmp), 'works');
			} finally {
				rmSync(outsideTmp, { recursive: true });
			}
		});
	}

	const cplt = findSandbox('cplt');
	it(
		'real cplt with a proxy that can be bypassed does not pass',
		{ skip: !cplt || process.platform !== 'darwin' },
		async () => {
			const weak = join(dir, 'weak-cplt');
			writeFileSync(
				weak,
				`#!/bin/bash\nargs=()\nfor a; do [ "$a" = --proxy-forced ] || args+=("$a"); done\nexec '${cplt}' "\${args[@]}"\n`,
			);
			chmodSync(weak, 0o755);
			const outsideTmp = mkdtempSync(join(homedir(), '.agent-hub-test-'));
			try {
				assert.equal(await probe('cplt', weak, outsideTmp), 'leaks');
			} finally {
				rmSync(outsideTmp, { recursive: true });
			}
		},
	);
});

describe('session id', () => {
	it('is chosen before the start for every CLI', () => {
		for (const cli of SAFE_CLIS) {
			const { args, sessionId } = withSession(
				cli,
				'cplt',
				['--model', 'm'],
				() => '{"event":"init","conversation_id":"5b584183-728b-429b-9709-47c211e641a8"}',
			);
			assert.ok(sessionId, cli);
			assert.equal(args.filter((arg) => arg === sessionId).length, 1, cli);
		}
	});

	it('comes from the user when they resume one, and is unknown after --continue', () => {
		const id = '5b584183-728b-429b-9709-47c211e641a8';
		for (const args of [['--resume', id], [`--resume=${id}`]]) {
			assert.deepEqual(withSession('claude', 'cplt', args, noReserve), { args, sessionId: id });
		}
		for (const args of [['--continue'], ['--resume'], ['-c', 'do it']]) {
			assert.deepEqual(withSession('claude', 'cplt', args, noReserve), { args, sessionId: null });
		}
	});

	it('stops when the CLI does not reserve one', () => {
		assert.throws(() => withSession('agy', 'cplt', [], () => 'not signed in'), /not signed in/);
	});

	it('leaves everything after -- to the CLI', () => {
		const { args } = withSession('opencode', 'srt', ['run', '--', '--session', 'x'], noReserve);
		assert.deepEqual(args.slice(-3), ['--', '--session', 'x']);
		assert.ok(args.indexOf('--standalone') < args.indexOf('--'));
	});
});

describe('run', () => {
	it('is in the journal before the agent starts and closed with its exit code', async () => {
		const seen = join(dir, 'seen');
		const box = fakeSandbox(HOLDS, `cp ${stateDir}/supervised-runs.jsonl ${seen}; exit 7`);
		assert.equal(await launch('claude', ['-p', 'hi'], box), 7);
		assert.deepEqual(
			readFileSync(seen, 'utf8')
				.trim()
				.split('\n')
				.map((line) => JSON.parse(line).event),
			['start'],
		);
		const [start, end] = journal();
		assert.match(start.sessionId, /^[\w-]{36}$/);
		assert.equal(start.cli, 'claude');
		assert.equal(start.sandbox, 'srt');
		assert.equal(start.project, project);
		assert.equal(end.runId, start.runId);
		assert.equal(end.exitCode, 7);
		assert.deepEqual(readdirSync(join(stateDir, 'sandbox')), []);
	});

	it('is closed in the journal after Ctrl-C', async () => {
		const box = fakeSandbox(HOLDS, 'kill -INT $PPID; kill -INT $$');
		const said: string[] = [];
		writeFileSync(join(stateDir, 'supervised.json'), '{"localPorts":[3000]}');
		assert.equal(await launch('pi', [], box, said), 130);
		assert.ok(said.some((text) => text.includes('localPorts stay closed')));
		assert.equal(journal()[1].exitCode, 130);
	});

	it('listens for Ctrl-C before the agent starts, because the signal can come at once', async () => {
		const listeners: number[] = [];
		const note = () => listeners.push(process.listenerCount('SIGINT'));
		const before = process.listenerCount('SIGINT');
		subscribe('child_process', note);
		await launch('pi', [], fakeSandbox(HOLDS, 'exit 0'));
		unsubscribe('child_process', note);
		assert.equal(listeners.at(-1), before + 1);
		assert.equal(process.listenerCount('SIGINT'), before);
	});

	it('does not start without a sandbox, in the home folder, or with a wrong settings file', async () => {
		const unhandled: unknown[] = [];
		const note = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', note);
		await assert.rejects(
			safeLaunch({ cli: 'pi', args: [], project, stateDir, findBinary: () => null }),
			/cplt missing, srt missing/,
		);
		process.off('unhandledRejection', note);
		assert.deepEqual(unhandled, []);
		await assert.rejects(launch('pi', [], fakeSandbox('exit 0')), /not started/);
		const box = fakeSandbox(HOLDS, `touch ${dir}/started`);
		project = homedir();
		await assert.rejects(launch('pi', [], box), /whole home folder/);
		project = '/';
		await assert.rejects(launch('pi', [], box), /whole home folder/);
		project = dir;
		writeFileSync(join(stateDir, 'supervised.json'), '{"allowWrite":["~"]}');
		await assert.rejects(launch('pi', [], box), /supervised\.json/);
		assert.ok(!existsSync(join(dir, 'started')));
		assert.ok(!existsSync(join(stateDir, 'supervised-runs.jsonl')));
	});

	it('reports hooks and skills that the agent changed', async () => {
		git('init', '-q');
		const said: string[] = [];
		const box = fakeSandbox(
			HOLDS,
			'mkdir -p .claude/skills/x; echo x > .claude/skills/x/SKILL.md; echo x > .git/hooks/pre-commit; echo x > code.ts',
		);
		await launch('claude', [], box, said);
		const expected = ['.claude/skills/x/SKILL.md', '.git/hooks/pre-commit'].map((path) =>
			join(project, path),
		);
		assert.deepEqual(journal()[1].changedSettings, expected);
		for (const path of expected) assert.ok(said.at(-1)?.includes(path));
	});
});

describe('settings report', () => {
	it('sees changed, removed and shared files and survives a loop of links', () => {
		git('init', '-q');
		git('commit', '-q', '--allow-empty', '-m', 'a');
		git('worktree', 'add', '-q', '../tree');
		mkdirSync(join(project, '.claude'));
		execFileSync('ln', ['-s', '.', join(project, '.claude', 'loop')]);
		writeFileSync(join(project, '.claude', 'a.json'), '1');
		writeFileSync(join(project, 'CLAUDE.md'), '1');
		const tree = join(dir, 'tree');
		const before = snapshotSettings('claude', project);
		const treeBefore = snapshotSettings('claude', tree);
		writeFileSync(join(project, '.claude', 'a.json'), '2');
		rmSync(join(project, 'CLAUDE.md'));
		writeFileSync(join(project, '.git', 'hooks', 'evil'), 'x');
		const changed = changedSettings(before, snapshotSettings('claude', project));
		assert.ok(changed.includes(join(project, '.claude', 'a.json')));
		assert.ok(changed.includes(join(project, 'CLAUDE.md')));
		const hook = join(project, '.git', 'hooks', 'evil');
		assert.ok(changed.includes(hook));
		assert.deepEqual(changedSettings(treeBefore, snapshotSettings('claude', tree)), [hook]);
	});

	it('reports a folder it may not read and a new named pipe, and does not wait or crash', () => {
		const folder = join(project, '.claude');
		const closed = join(folder, 'closed');
		mkdirSync(closed, { recursive: true });
		const before = snapshotSettings('claude', project);
		const pipe = join(folder, 'pipe');
		execFileSync('mkfifo', [pipe]);
		chmodSync(closed, 0o000);
		try {
			const changed = changedSettings(before, snapshotSettings('claude', project));
			assert.deepEqual(changed, [closed, pipe]);
		} finally {
			chmodSync(closed, 0o700);
		}
	});
});

const input = () => ({
	bin: 'box',
	project,
	settingsDir: join(dir, 'settings'),
	openings: { allowRead: ['/ext'], localPorts: [3000] },
	passEnv: ['AGENT_HUB_DEPTH'],
});

describe('sandbox command', () => {
	it('of cplt states every limit and ignores the configuration of the computer', () => {
		const { args, env } = wrap({
			...input(),
			sandbox: 'cplt',
			cli: 'claude',
			command: ['claude', '-c'],
		});
		assert.deepEqual(args.slice(-4), ['--agent', 'claude', '--', '-c']);
		for (const flag of [
			'--proxy-forced',
			'--no-allow-docker',
			'--no-allow-env-files',
			'--git-guard',
		]) {
			assert.ok(args.includes(flag), flag);
		}
		assert.equal(args[args.indexOf('/ext') - 1], '--allow-read');
		assert.equal(args[args.indexOf('3000') - 1], '--allow-localhost');
		assert.equal(readFileSync(env.CPLT_CONFIG, 'utf8'), '');
		assert.ok(!env.CPLT_CONFIG.startsWith(`${project}/`));
	});

	it('of srt keeps the hooks closed and lets a worktree commit', () => {
		git('init', '-q');
		git('commit', '-q', '--allow-empty', '-m', 'a');
		git('worktree', 'add', '-q', '../tree');
		const tree = join(dir, 'tree');
		const { args } = wrap({
			...input(),
			project: tree,
			sandbox: 'srt',
			cli: 'pi',
			command: ['pi'],
		});
		const { filesystem, network } = JSON.parse(readFileSync(args[1], 'utf8'));
		assert.ok(filesystem.allowWrite.includes(join(project, '.git')));
		assert.ok(filesystem.denyWrite.includes(join(project, '.git', 'hooks')));
		assert.equal(network.allowLocalBinding, false);
	});

	for (const name of SANDBOXES) {
		const bin = findSandbox(name);
		it(
			`real ${name} hands options and spaces over unchanged`,
			{ skip: !bin || process.platform !== 'darwin' },
			() => {
				const command = ['/bin/echo', '--version', 'a  b $HOME'];
				const { cmd, args, env } = wrap({
					...input(),
					bin: bin as string,
					sandbox: name,
					cli: null,
					command,
					openings: { allowRead: [], localPorts: [] },
				});
				const { stdout } = spawnSync(cmd, args, {
					cwd: project,
					env: { ...process.env, ...env },
					encoding: 'utf8',
				});
				assert.equal(stdout.trim(), '--version a  b $HOME');
			},
		);
	}

	it('settings of the user are read from the state folder', () => {
		assert.deepEqual(readOpenings(stateDir), { allowRead: [], localPorts: [] });
		writeFileSync(join(stateDir, 'supervised.json'), '{"allowRead":["~/x"],"localPorts":[3000]}');
		assert.deepEqual(readOpenings(stateDir), {
			allowRead: [join(homedir(), 'x')],
			localPorts: [3000],
		});
	});
});
