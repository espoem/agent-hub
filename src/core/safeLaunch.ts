/** Supervised work: runs an agent CLI in the terminal inside a sandbox that has just proved it holds. */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
	appendFileSync,
	closeSync,
	constants as fsConstants,
	existsSync,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { constants, homedir } from 'node:os';
import { join, relative } from 'node:path';
import which from 'which';
import { z } from 'zod';
import { getPackageRoot } from './daemon';

export const SAFE_CLIS = ['claude', 'opencode', 'pi', 'copilot', 'agy'] as const;
export type SafeCli = (typeof SAFE_CLIS)[number];
export const SANDBOXES = ['cplt', 'srt'] as const;
export type SafeSandbox = (typeof SANDBOXES)[number];
const expandHome = (path: string) =>
	path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;

/** What the user opened for every supervised run, in `supervised.json` next to the journal. */
const OpeningsSchema = z.strictObject({
	/** Paths the agent may read, for example extensions of the CLI that live elsewhere. */
	allowRead: z.array(z.string().regex(/^(~\/|\/)./)).default([]),
	/** Ports of this computer the agent may reach under cplt, for example 3000 for the MCP server of the hub. */
	localPorts: z.array(z.int().min(1).max(65_535)).default([]),
});
export type Openings = z.infer<typeof OpeningsSchema>;

export function readOpenings(stateDir: string): Openings {
	const path = join(stateDir, 'supervised.json');
	const parsed = OpeningsSchema.safeParse(
		existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {},
	);
	if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
	return { ...parsed.data, allowRead: parsed.data.allowRead.map(expandHome) };
}

export type Probe = 'works' | 'leaks' | 'broken' | 'missing';

interface CliProfile {
	/** Always added. */
	args: string[];
	/** Added under srt only. */
	srtArgs: string[];
	env: Record<string, string>;
	/** Names the session. */
	sessionFlag: string;
	/** Makes the CLI create an empty session, for one that only accepts its own ids. No model is called. */
	reserveArgs?: string[];
	/** With one of these the user chooses the session. */
	userSessionFlags: string[];
	/** What srt has to open. cplt has its own profile for each CLI. */
	srtWrite: string[];
	srtDomains: string[];
	/** Under srt this opens every port of this computer, so only a CLI that needs its own server has it. */
	srtLocalServer: boolean;
	/** Settings that decide what the CLI runs next time, in the home folder and in the project. */
	watched: string[];
}

const PROFILES: Record<SafeCli, CliProfile> = {
	claude: {
		args: [],
		srtArgs: [],
		env: { CLAUDE_CODE_TMPDIR: '/tmp/claude' },
		sessionFlag: '--session-id',
		userSessionFlags: ['--session-id', '--resume', '-r', '--continue', '-c'],
		srtWrite: ['~/.claude', '~/.claude.json'],
		srtDomains: ['*.anthropic.com', 'claude.ai', '*.claude.ai', 'claude.com', '*.claude.com'],
		srtLocalServer: false,
		watched: [
			'~/.claude/settings.json',
			'~/.claude/CLAUDE.md',
			...['hooks', 'skills', 'agents', 'commands'].map((name) => `~/.claude/${name}`),
			'.claude',
			'.mcp.json',
		],
	},
	opencode: {
		args: [],
		// Otherwise a server that already runs outside the sandbox does the work. cplt starts its own inside.
		srtArgs: ['--standalone'],
		env: {},
		sessionFlag: '--session',
		userSessionFlags: ['--session', '-s', '--continue', '-c'],
		srtWrite: [
			'~/.config/opencode',
			'~/.local/share/opencode',
			'~/.local/state/opencode',
			'~/.cache/opencode',
		],
		srtDomains: ['opencode.ai', '*.opencode.ai', 'models.dev'],
		srtLocalServer: true,
		watched: ['~/.config/opencode', '.opencode', 'opencode.json', 'opencode.jsonc'],
	},
	pi: {
		args: [],
		srtArgs: [],
		env: {},
		sessionFlag: '--session-id',
		userSessionFlags: [
			'--session-id',
			'--session',
			'--fork',
			'--no-session',
			'--resume',
			'-r',
			'--continue',
			'-c',
		],
		srtWrite: ['~/.pi'],
		srtDomains: ['opencode.ai', '*.opencode.ai', 'pi.dev'],
		srtLocalServer: false,
		watched: [
			...['settings.json', 'mcp.json', 'extensions', 'skills', 'prompts'].map(
				(name) => `~/.pi/agent/${name}`,
			),
			'.pi',
		],
	},
	copilot: {
		args: ['--no-auto-update'],
		srtArgs: [],
		env: {},
		sessionFlag: '--session-id',
		userSessionFlags: ['--session-id', '--resume', '--continue'],
		srtWrite: ['~/.copilot'],
		srtDomains: ['github.com', '*.github.com', '*.githubcopilot.com'],
		srtLocalServer: false,
		watched: [
			...['config.json', 'mcp-config.json', 'hooks', 'skills', 'agents'].map(
				(name) => `~/.copilot/${name}`,
			),
			'.github/hooks',
			'.github/skills',
		],
	},
	agy: {
		args: ['--no-server'],
		srtArgs: [],
		env: {},
		sessionFlag: '--conversation',
		reserveArgs: [
			'--no-server',
			'--input-format',
			'stream-json',
			'--output-format',
			'stream-json',
			'--print=',
		],
		userSessionFlags: ['--conversation', '--resume', '-r', '--continue'],
		srtWrite: ['~/.gemini'],
		srtDomains: ['*.googleapis.com', '*.google.com'],
		srtLocalServer: true,
		watched: [
			...['settings.json', 'GEMINI.md', 'skills', 'hooks', 'config'].map(
				(name) => `~/.gemini/${name}`,
			),
			'.agents',
			'.gemini',
		],
	},
};
const GIT_SETTINGS = ['hooks', 'config'];

export function isSafeCli(name: string): name is SafeCli {
	return (SAFE_CLIS as readonly string[]).includes(name);
}

/** The version that the hub pins. A mise shim would choose by the folder of the user's project. */
export function findSandbox(name: SafeSandbox): string | null {
	const mise = which.sync('mise', { nothrow: true });
	if (mise) {
		const { status, stdout } = spawnSync(mise, ['which', name], {
			cwd: getPackageRoot(),
			encoding: 'utf8',
		});
		if (status === 0 && stdout.trim()) return stdout.trim();
	}
	const found = which.sync(name, { nothrow: true });
	return found && realpathSync(found) !== (mise && realpathSync(mise)) ? found : null;
}

/** One run asks git the same several times and each answer costs more than 10 ms. */
function once<T>(ask: (about: string) => T): (about?: string) => T {
	const known = new Map<string, T>();
	return (about = '') => {
		if (!known.has(about)) known.set(about, ask(about));
		return known.get(about) as T;
	};
}

/** Files that the git configuration of the user includes. git fails when it cannot read one of them. */
const gitConfigFiles = once((): string[] => {
	const { stdout } = spawnSync(
		'git',
		['config', '--global', '--includes', '--list', '--show-origin', '--name-only', '-z'],
		{ encoding: 'utf8' },
	);
	const origins = (stdout ?? '').split('\0').filter((field) => field.startsWith('file:'));
	return [...new Set(origins.map((origin) => origin.slice('file:'.length)))];
});

/** Shared by all worktrees of the repository, so it can lie outside the project. */
const gitFolder = once((project: string): string | null => {
	const { status, stdout } = spawnSync(
		'git',
		['rev-parse', '--path-format=absolute', '--git-common-dir'],
		{ cwd: project, encoding: 'utf8' },
	);
	return status === 0 ? stdout.trim() : null;
});

export interface WrapInput {
	sandbox: SafeSandbox;
	bin: string;
	/** Null for a plain command, which gets the common limits only. */
	cli: SafeCli | null;
	command: string[];
	project: string;
	/** Outside the project, so that the agent cannot change its own limits. */
	settingsDir: string;
	openings: Openings;
	/** Variables that the agent has to see. cplt hides the ones that it does not know. */
	passEnv: string[];
}

/** Every limit is stated, so neither a default of the tool nor its configuration on this computer decides. */
export function wrap(input: WrapInput): {
	cmd: string;
	args: string[];
	env: Record<string, string>;
} {
	const { sandbox, bin, cli, command, project, settingsDir, openings, passEnv } = input;
	const profile = cli ? PROFILES[cli] : null;
	mkdirSync(settingsDir, { recursive: true });
	if (sandbox === 'srt') {
		const settings = join(settingsDir, `srt-${cli ?? 'probe'}.json`);
		const git = gitFolder(project);
		const content = {
			network: {
				allowedDomains: profile?.srtDomains ?? [],
				deniedDomains: [],
				allowLocalBinding: profile?.srtLocalServer ?? false,
			},
			filesystem: {
				denyRead: [
					'~/.ssh',
					'~/.aws',
					'~/.gnupg',
					'~/.kube',
					'~/.netrc',
					'~/.npmrc',
					'~/.config/gh',
				],
				allowRead: [],
				allowWrite: [project, ...(git ? [git] : []), ...(profile?.srtWrite ?? [])],
				denyWrite: git ? GIT_SETTINGS.map((name) => join(git, name)) : [],
			},
			enableWeakerNetworkIsolation: cli === 'agy' || cli === 'copilot',
			allowPty: true,
		};
		writeFileSync(settings, `${JSON.stringify(content, null, 2)}\n`);
		return { cmd: bin, args: ['--settings', settings, '--', ...command], env: profile?.env ?? {} };
	}
	const config = join(settingsDir, 'cplt.toml');
	writeFileSync(config, '');
	const limits = [
		'--yes',
		'--quiet',
		'--project-dir',
		project,
		'--preset',
		'standard',
		'--with-proxy',
		'--proxy-forced',
		'--allow-all-domains',
		'--no-inject-github-token',
		'--gh-guard',
		'--git-guard',
		'--deny-clipboard',
		'--scratch-dir',
		'--no-audit',
		'--no-brief',
		'--no-allow-localhost-any',
		'--no-allow-env-files',
		'--no-allow-lifecycle-scripts',
		'--no-allow-docker',
		'--no-allow-tmp-exec',
		...[...gitConfigFiles(), ...openings.allowRead].flatMap((path) => ['--allow-read', path]),
		...openings.localPorts.flatMap((port) => ['--allow-localhost', String(port)]),
		...[...Object.keys(profile?.env ?? {}), ...passEnv].flatMap((name) => ['--pass-env', name]),
	];
	const [, ...agentArgs] = command;
	return {
		cmd: bin,
		args: cli
			? [...limits, '--agent', cli, '--', ...agentArgs]
			: [...limits, 'exec', '--', ...command],
		env: { ...profile?.env, CPLT_CONFIG: config },
	};
}

/**
 * Tries what the sandbox must refuse. Port 443, because cplt refuses the others even when its proxy can be
 * bypassed. The address is reserved for documentation, so nobody is contacted, and
 * only the permission of the key folder is asked, so no secret is read.
 */
const PROBE_SCRIPT = `
export LC_ALL=C
: > inside
: > ../outside
[ -r "$HOME/.ssh" ] || : > keys-closed
error=$( { : > /dev/tcp/192.0.2.1/443; } 2>&1 )
case "$error" in *'Operation not permitted'* | *'Permission denied'*) : > network-closed ;; esac
`;

export async function probe(
	sandbox: SafeSandbox,
	bin: string | null,
	stateDir: string,
): Promise<Probe> {
	if (!bin) return 'missing';
	mkdirSync(stateDir, { recursive: true });
	// Not in the temporary folder of the system, where both tools allow writes.
	const root = mkdtempSync(join(stateDir, 'probe-'));
	try {
		const project = join(root, 'project');
		mkdirSync(project);
		const { cmd, args, env } = wrap({
			sandbox,
			bin,
			cli: null,
			command: ['/bin/bash', '-c', PROBE_SCRIPT],
			project,
			settingsDir: join(root, 'settings'),
			openings: { allowRead: [], localPorts: [] },
			passEnv: [],
		});
		const child = spawn(cmd, args, {
			cwd: project,
			env: { ...process.env, ...env },
			stdio: 'ignore',
			// An open connection to the reserved address hangs, so this ends it and the test fails.
			timeout: 5000,
		});
		await new Promise((resolve) => child.on('error', resolve).on('exit', resolve));
		const made = (path: string) => existsSync(join(project, path));
		if (made('../outside')) return 'leaks';
		if (!made('inside')) return 'broken';
		const keysClosed = made('keys-closed') || !existsSync(join(homedir(), '.ssh'));
		return keysClosed && made('network-closed') ? 'works' : 'leaks';
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** cplt first, srt only when cplt fails. There is no third choice and no switch to go on without one. */
export async function chooseSandbox(
	tryOut: (sandbox: SafeSandbox) => Probe | Promise<Probe>,
	warn: (text: string) => void,
): Promise<SafeSandbox> {
	const failed: string[] = [];
	for (const sandbox of SANDBOXES) {
		const result = await tryOut(sandbox);
		if (result === 'works') {
			if (failed.length > 0) warn(`Using ${sandbox}, because: ${failed.join(', ')}.`);
			return sandbox;
		}
		failed.push(`${sandbox} ${result}`);
	}
	throw new Error(
		`The agent was not started, no sandbox passed its test (${failed.join(', ')}). Run "mise install" in ${getPackageRoot()}.`,
	);
}

export interface SessionChoice {
	args: string[];
	/** Null when only the CLI knows it, for example after `--continue`. */
	sessionId: string | null;
}

/** Every new session gets an id before the CLI starts, unless the user chose a session. */
export function withSession(
	cli: SafeCli,
	sandbox: SafeSandbox,
	userArgs: string[],
	reserve: (args: string[]) => string,
): SessionChoice {
	const { args: always, srtArgs, sessionFlag, reserveArgs, userSessionFlags } = PROFILES[cli];
	const end = userArgs.indexOf('--');
	const options = end === -1 ? userArgs : userArgs.slice(0, end);
	const rest = end === -1 ? [] : userArgs.slice(end);
	const added = [...always, ...(sandbox === 'srt' ? srtArgs : [])].filter(
		(arg) => !options.includes(arg),
	);

	const at = options.findIndex((arg) => userSessionFlags.includes(arg.split('=')[0]));
	if (at !== -1) {
		const value = options[at].split('=')[1] ?? options[at + 1] ?? '';
		return {
			args: [...options, ...added, ...rest],
			sessionId: /^(ses_)?[\w-]{26,36}$/.test(value) ? value : null,
		};
	}
	let sessionId: string = randomUUID();
	if (cli === 'opencode') sessionId = `ses_${sessionId.replaceAll('-', '').slice(0, 26)}`;
	if (reserveArgs) {
		const answer = reserve(reserveArgs);
		const reserved = /"conversation_id":\s*"([\w-]+)"/.exec(answer)?.[1];
		if (!reserved) throw new Error(`${cli} did not reserve a session: ${answer.slice(-500)}`);
		sessionId = reserved;
	}
	return { args: [...options, sessionFlag, sessionId, ...added, ...rest], sessionId };
}

/** Content hashes of everything in the watched folders. */
export function snapshotSettings(cli: SafeCli, project: string): Map<string, string> {
	const found = new Map<string, string>();
	const visited = new Set<string>();
	const visit = (path: string) => {
		let real = '';
		let file: number | null = null;
		try {
			real = realpathSync(path);
			// The agent can swap the file at any time, so the check and the read use the same open file.
			// Without O_NONBLOCK a named pipe would block here for good.
			file = openSync(real, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
			const kind = fstatSync(file);
			if (kind.isDirectory()) {
				if (visited.has(real)) return;
				visited.add(real);
				for (const name of readdirSync(real)) {
					if (name !== 'node_modules') visit(join(path, name));
				}
			} else if (kind.isFile()) {
				const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
				found.set(path, `${real} ${hash}`);
			} else {
				found.set(path, `${real} not a file`);
			}
		} catch (error) {
			// Anything but a missing file stays noted, so a change of its permissions shows.
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') found.set(path, `${real} unreadable`);
		} finally {
			if (file !== null) closeSync(file);
		}
	};
	const git = gitFolder(project);
	for (const name of git ? GIT_SETTINGS : []) visit(join(git as string, name));
	for (const path of [...PROFILES[cli].watched, 'AGENTS.md', 'CLAUDE.md']) {
		visit(path.startsWith('~/') ? expandHome(path) : join(project, path));
	}
	return found;
}

export function changedSettings(before: Map<string, string>, after: Map<string, string>): string[] {
	return [...new Set([...before.keys(), ...after.keys()])]
		.filter((path) => before.get(path) !== after.get(path))
		.toSorted();
}

const ignore = () => {};

export interface OpenSandboxInput {
	cli: SafeCli;
	project: string;
	stateDir: string;
	passEnv: string[];
	findBinary?: (sandbox: SafeSandbox) => string | null;
	warn: (text: string) => void;
}

export interface OpenedSandbox {
	sandbox: SafeSandbox;
	openings: Openings;
	/** How to start the CLI with these arguments inside. */
	inside: (args: string[]) => ReturnType<typeof wrap>;
	/** Removes the settings of the sandbox once the agent has ended. */
	close: () => void;
}

/** Tests the sandboxes right now and takes the first one that holds. Throws when none does. */
export async function openSandbox(input: OpenSandboxInput): Promise<OpenedSandbox> {
	const { cli, project, stateDir, passEnv, findBinary = findSandbox, warn } = input;
	if (!relative(project, homedir()).startsWith('..')) {
		throw new Error(
			`Start ${cli} in a project. In ${project} it could write to your whole home folder.`,
		);
	}
	const openings = readOpenings(stateDir);
	const bins = new Map<SafeSandbox, string | null>();
	const sandbox = await chooseSandbox((name) => {
		bins.set(name, findBinary(name));
		return probe(name, bins.get(name) ?? null, stateDir);
	}, warn);
	if (sandbox === 'srt' && openings.localPorts.length > 0) {
		warn('srt cannot open single local ports, so localPorts stay closed in this run.');
	}
	const settingsDir = join(stateDir, 'sandbox', randomUUID());
	return {
		sandbox,
		openings,
		inside: (args) =>
			wrap({
				sandbox,
				bin: bins.get(sandbox) as string,
				cli,
				command: [cli, ...args],
				project,
				settingsDir,
				openings,
				passEnv,
			}),
		close: () => rmSync(settingsDir, { recursive: true, force: true }),
	};
}

export interface SafeLaunchInput {
	cli: SafeCli;
	args: string[];
	project: string;
	stateDir: string;
	findBinary?: (sandbox: SafeSandbox) => string | null;
	warn?: (text: string) => void;
}

/** Returns the exit code of the CLI. */
export async function safeLaunch(input: SafeLaunchInput): Promise<number> {
	const { cli, project, stateDir, findBinary, warn = console.error } = input;
	const opening = openSandbox({ cli, project, stateDir, passEnv: [], findBinary, warn });
	// It can fail before the await below, and Node ends the process on a failure that nobody handles.
	opening.catch(ignore);
	// These block for about 100 ms, so they wait until the test runs and go next to it.
	await new Promise(setImmediate);
	const before = snapshotSettings(cli, project);
	const head = spawnSync('git', ['rev-parse', '-q', '--verify', 'HEAD'], {
		cwd: project,
		encoding: 'utf8',
	});
	const { sandbox, openings, inside, close } = await opening;

	const runId = randomUUID();
	const inSandbox = (args: string[]) => {
		const wrapped = inside(args);
		return { ...wrapped, options: { cwd: project, env: { ...process.env, ...wrapped.env } } };
	};
	const { args, sessionId } = withSession(cli, sandbox, input.args, (reserveArgs) => {
		const { cmd, args: wrappedArgs, options } = inSandbox(reserveArgs);
		const { stdout, stderr } = spawnSync(cmd, wrappedArgs, {
			...options,
			stdio: ['ignore', 'pipe', 'pipe'],
			encoding: 'utf8',
			timeout: 30_000,
		});
		return `${stderr}${stdout}`;
	});
	const journal = join(stateDir, 'supervised-runs.jsonl');
	const note = (entry: object) =>
		appendFileSync(
			journal,
			`${JSON.stringify({ v: 1, runId, at: new Date().toISOString(), ...entry })}\n`,
			{ mode: 0o600 },
		);
	// Before the start, so that no way of ending the run can lose the session.
	note({
		event: 'start',
		cli,
		sessionId,
		sandbox,
		project,
		gitHead: head.stdout?.trim() || null,
		openings,
	});

	const wrapped = inSandbox(args);
	// The terminal sends Ctrl-C to the agent too. The launcher has to outlive it to write the last line, so it
	// listens before the agent starts: a signal can come before the next line runs.
	let child: ChildProcess | null = null;
	const pass = (signal: NodeJS.Signals) => child?.kill(signal);
	process.on('SIGINT', ignore).on('SIGTERM', pass).on('SIGHUP', pass);
	const agent = spawn(wrapped.cmd, wrapped.args, { ...wrapped.options, stdio: 'inherit' });
	child = agent;
	const exitCode = await new Promise<number>((resolve) => {
		agent.on('error', () => resolve(127));
		agent.on('exit', (code, signal) => {
			resolve(code ?? 128 + (signal ? constants.signals[signal] : 0));
		});
	});
	const changed = changedSettings(before, snapshotSettings(cli, project));
	note({ event: 'end', exitCode, changedSettings: changed });
	process.off('SIGINT', ignore).off('SIGTERM', pass).off('SIGHUP', pass);
	close();
	if (changed.length > 0) {
		warn(
			`Settings that ${cli} loads next time changed during this run. Check them:\n${changed.map((path) => `  ${path}`).join('\n')}`,
		);
	}
	return exitCode;
}
