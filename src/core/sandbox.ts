import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, join, resolve, sep } from 'node:path';
import picomatch from 'picomatch';
import which from 'which';
import { z } from 'zod';
import { agentGitEnv } from './agentGit';
import { getPackageRoot } from './daemon';
import {
	hubCreatedHeavySymlinks,
	normalizeGlob,
	normalizeRelPath,
	parsePatchTouchedFiles,
	validateOwnsGlob,
} from './laneCheck';
import type {
	ContainerSandboxConfig,
	IsolationMode,
	MicrosandboxConfig,
	SandboxBackendId,
	SandboxBackendProbe,
	SandboxMode,
	SandboxNetworkPolicy,
	SandboxPreviewResult,
	SandboxRuntimeConfig,
	SrtSandboxConfig,
	VerificationCheckResult,
	VerificationGateReport,
	WorkspaceHandle,
} from './types';

const WS_ROOT = join(tmpdir(), 'agent-hub-ws');

/** Whether the hub created this folder for one run, so nothing of the user works there. */
export function isHubWorkspace(dir: string): boolean {
	return safeRealpath(dir).startsWith(join(safeRealpath(WS_ROOT), 'ws-'));
}
const SKIP_CLONE_DIRS = new Set([
	'node_modules',
	'.venv',
	'venv',
	'dist',
	'.next',
	'target',
	'.turbo',
]);

export const SANDBOX_BACKENDS: readonly SandboxBackendId[] = [
	'srt',
	'microsandbox',
	'bwrap',
	'seatbelt',
	'docker',
	'podman',
];

const SAFE_BINARY_RE = /^[a-zA-Z0-9._/@-]+$/;
const SAFE_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{1,127}$/;
const SAFE_DOMAIN_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i;
const SAFE_PATH_ENTRY_RE = /^[a-zA-Z0-9~._/@ -]{1,180}$/;

function isSafeLoopbackUrl(val: string | undefined): boolean {
	if (!val) return true;
	try {
		const parsed = new URL(val);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
		return (
			parsed.hostname === '127.0.0.1'
			|| parsed.hostname === 'localhost'
			|| parsed.hostname === '::1'
		);
	} catch {
		return false;
	}
}

export const SandboxBackendIdSchema = z.enum([
	'srt',
	'microsandbox',
	'docker',
	'podman',
	'seatbelt',
	'bwrap',
]);

export const SandboxModeSchema = z.enum([
	'auto',
	'srt',
	'microsandbox',
	'docker',
	'podman',
	'seatbelt',
	'bwrap',
	'none',
]);

export const SrtSandboxConfigSchema = z.object({
	enabled: z.boolean().default(true),
	binaryPath: z
		.string()
		.trim()
		.min(1)
		.max(120)
		.regex(SAFE_BINARY_RE, 'Invalid srt binary path.')
		.default('srt'),
	allowedDomains: z
		.array(
			z
				.string()
				.trim()
				.regex(SAFE_DOMAIN_RE, 'Invalid domain for srt (allowed e.g. github.com, *.npmjs.org).'),
		)
		.max(40)
		.default(['registry.npmjs.org', 'github.com']),
	deniedDomains: z
		.array(z.string().trim().regex(SAFE_DOMAIN_RE, 'Invalid denied domain for srt.'))
		.max(40)
		.default([]),
	denyRead: z
		.array(z.string().trim().regex(SAFE_PATH_ENTRY_RE, 'Invalid path in denyRead.'))
		.max(40)
		.default(['~/.ssh', '~/.aws', '~/.gnupg', '~/.kube', '~/.npmrc', '.env']),
	denyWrite: z
		.array(z.string().trim().regex(SAFE_PATH_ENTRY_RE, 'Invalid path in denyWrite.'))
		.max(40)
		.default(['.env', '.git/hooks']),
	extraAllowWrite: z
		.array(z.string().trim().regex(SAFE_PATH_ENTRY_RE, 'Invalid path in extraAllowWrite.'))
		.max(20)
		.default([]),
});

export const MicrosandboxConfigSchema = z.object({
	enabled: z.boolean().default(true),
	binaryPath: z
		.string()
		.trim()
		.min(1)
		.max(120)
		.regex(SAFE_BINARY_RE, 'Invalid msb binary path.')
		.default('msb'),
	image: z
		.string()
		.trim()
		.regex(SAFE_IMAGE_RE, 'Invalid OCI image name for Microsandbox.')
		.default('node:26-trixie-slim'),
	cpus: z.number().int().min(1).max(16).default(2),
	memoryMb: z.number().int().min(256).max(16384).default(1024),
	guestWorkdir: z
		.string()
		.trim()
		.regex(/^\/[a-zA-Z0-9._/-]{1,80}$/, 'Guest workdir must be an absolute path inside microVM.')
		.default('/workspace'),
	serverUrl: z
		.string()
		.trim()
		.optional()
		.transform((v) => (v && v.length > 0 ? v : undefined))
		.refine(isSafeLoopbackUrl, 'Microsandbox serverUrl may only target localhost/127.0.0.1.'),
});

export const ContainerSandboxConfigSchema = z.object({
	enabled: z.boolean().default(true),
	runtime: z.enum(['docker', 'podman']).default('docker'),
	image: z
		.string()
		.trim()
		.regex(SAFE_IMAGE_RE, 'Invalid container image name.')
		.default('node:26-trixie-slim'),
	cpus: z.number().int().min(1).max(16).default(2),
	memoryMb: z.number().int().min(256).max(16384).default(1024),
	readOnlyRootFs: z.boolean().default(true),
	dropAllCapabilities: z.boolean().default(true),
});

export const SandboxRuntimeConfigSchema = z.object({
	defaultMode: SandboxModeSchema.default('auto'),
	autoPreference: z
		.array(SandboxBackendIdSchema)
		.min(1)
		.max(6)
		.default(['srt', 'microsandbox', 'bwrap', 'seatbelt', 'docker', 'podman']),
	srt: SrtSandboxConfigSchema,
	microsandbox: MicrosandboxConfigSchema,
	container: ContainerSandboxConfigSchema,
	updatedAt: z.string().optional(),
});

export const DEFAULT_SANDBOX_CONFIG: SandboxRuntimeConfig = {
	defaultMode: 'auto',
	autoPreference: ['srt', 'microsandbox', 'bwrap', 'seatbelt', 'docker', 'podman'],
	srt: {
		enabled: true,
		binaryPath: 'srt',
		allowedDomains: ['registry.npmjs.org', 'github.com'],
		deniedDomains: [],
		denyRead: ['~/.ssh', '~/.aws', '~/.gnupg', '~/.kube', '~/.npmrc', '.env'],
		denyWrite: ['.env', '.git/hooks'],
		// XDG cache is writable under the Seatbelt profile but was missing from
		// srt allowWrite — CLIs writing ~/.cache got EPERM only under srt.
		extraAllowWrite: ['~/.cache'],
	},
	microsandbox: {
		enabled: true,
		binaryPath: 'msb',
		image: 'node:26-trixie-slim',
		cpus: 2,
		memoryMb: 1024,
		guestWorkdir: '/workspace',
	},
	container: {
		enabled: true,
		runtime: 'docker',
		image: 'node:26-trixie-slim',
		cpus: 2,
		memoryMb: 1024,
		readOnlyRootFs: true,
		dropAllCapabilities: true,
	},
};

export function normalizeSandboxConfig(
	raw?: Partial<SandboxRuntimeConfig> | null,
): SandboxRuntimeConfig {
	const merged = {
		defaultMode: raw?.defaultMode ?? DEFAULT_SANDBOX_CONFIG.defaultMode,
		autoPreference:
			Array.isArray(raw?.autoPreference) && raw.autoPreference.length > 0
				? [...new Set(raw.autoPreference)]
				: [...DEFAULT_SANDBOX_CONFIG.autoPreference],
		srt: {
			...DEFAULT_SANDBOX_CONFIG.srt,
			...raw?.srt,
		},
		microsandbox: {
			...DEFAULT_SANDBOX_CONFIG.microsandbox,
			...raw?.microsandbox,
		},
		container: {
			...DEFAULT_SANDBOX_CONFIG.container,
			...raw?.container,
		},
		updatedAt: raw?.updatedAt,
	};
	return SandboxRuntimeConfigSchema.parse(merged);
}

interface SyncResult {
	ok: boolean;
	code: number;
	stdout: string;
	stderr: string;
}

function runSync(
	cmd: string,
	args: string[],
	cwd: string,
	input?: string,
	env: NodeJS.ProcessEnv = process.env,
): SyncResult {
	const res = spawnSync(cmd, args, {
		cwd,
		env,
		input,
		encoding: 'utf8',
		maxBuffer: 20 * 1024 * 1024,
		shell: false,
	});
	return {
		ok: res.status === 0,
		code: res.status ?? -1,
		stdout: res.stdout ?? '',
		stderr: res.stderr ?? '',
	};
}

export function allowedWorkingRoots(extraRoots: readonly string[] = []): string[] {
	const envRoots = (process.env.AGENT_HUB_ALLOWED_ROOTS ?? '')
		.split(delimiter)
		.map((value) => value.trim())
		.filter(Boolean);
	const roots = [process.cwd(), ...extraRoots, ...envRoots].map((root) =>
		resolve(expandHomePath(root)),
	);
	return [...new Set(roots)];
}

export function confinePath(
	targetPath: string,
	baseDir: string = process.cwd(),
	allowedRoots?: readonly string[],
): string {
	const normalizedBase = resolve(expandHomePath(baseDir));
	const resolved = resolve(normalizedBase, targetPath);
	const roots = allowedRoots?.length
		? [...new Set([normalizedBase, ...allowedRoots.map((root) => resolve(expandHomePath(root)))])]
		: [normalizedBase];
	for (const root of roots) {
		const prefix = root.endsWith(sep) ? root : root + sep;
		if (resolved === root || resolved.startsWith(prefix)) {
			return resolved;
		}
	}
	throw new Error(`Path "${targetPath}" is outside allowed working directory.`);
}

function getGitRoot(dir: string): string | null {
	const r = runSync('git', ['rev-parse', '--show-toplevel'], dir);
	return r.ok ? r.stdout.trim() : null;
}

export function prepareWorkspace(
	targetDir?: string,
	mode: IsolationMode = 'worktree',
): WorkspaceHandle {
	const absTarget = resolve(targetDir || process.cwd());
	const gitRoot = getGitRoot(absTarget);
	mkdirSync(WS_ROOT, { recursive: true });
	const workDir = mkdtempSync(join(WS_ROOT, 'ws-'));

	if (mode === 'worktree' && gitRoot) {
		const add = runSync(
			'git',
			['worktree', 'add', '--detach', workDir, 'HEAD'],
			gitRoot,
			undefined,
			agentGitEnv(gitRoot),
		);
		if (!add.ok) {
			throw new Error(`Failed to create git worktree: ${add.stderr.trim()}`);
		}
		for (const heavy of ['node_modules', '.venv']) {
			const src = join(gitRoot, heavy);
			const dst = join(workDir, heavy);
			if (existsSync(src) && !existsSync(dst)) {
				const ignored = runSync('git', ['check-ignore', '-q', heavy], gitRoot);
				if (ignored.ok) {
					try {
						symlinkSync(src, dst, 'dir');
					} catch {
						// ignore symlink errors
					}
				}
			}
		}
		const baseRes = runSync('git', ['rev-parse', 'HEAD'], workDir);
		return {
			workDir: realpathSync(workDir),
			repoDir: gitRoot,
			mode: 'worktree',
			isGit: true,
			baseCommit: baseRes.ok ? baseRes.stdout.trim() : null,
		};
	}

	mkdirSync(workDir, { recursive: true });
	const baseDir = gitRoot || absTarget;

	for (const entry of readdirSync(baseDir)) {
		if (SKIP_CLONE_DIRS.has(entry)) continue;
		const src = join(baseDir, entry);
		const dst = join(workDir, entry);
		cpSync(src, dst, { recursive: true, force: true, preserveTimestamps: true });
	}

	if (!gitRoot) {
		runSync('git', ['init', '-q'], workDir);
		runSync('git', ['add', '-A'], workDir);
		runSync(
			'git',
			['-c', 'user.name=agent-hub', '-c', 'user.email=hub@local', 'commit', '-q', '-m', 'baseline'],
			workDir,
		);
	}

	const cowBase = runSync('git', ['rev-parse', 'HEAD'], workDir);
	return {
		workDir: safeRealpath(workDir),
		repoDir: baseDir,
		mode: 'cow',
		isGit: Boolean(gitRoot),
		baseCommit: cowBase.ok ? cowBase.stdout.trim() : null,
	};
}

function safeRealpath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

function expandHomePath(p: string): string {
	const home = safeRealpath(homedir());
	if (p === '~' || p === '$HOME' || p === '${HOME}') return home;
	if (p.startsWith('~/')) return join(home, p.slice(2));
	if (p.startsWith('$HOME/')) return join(home, p.slice(6));
	if (p.startsWith('${HOME}/')) return join(home, p.slice(8));
	return p;
}

export function collectWorkspaceDiff(ws: WorkspaceHandle | null): {
	diff: string;
	changedFiles: string[];
} {
	if (!ws || ws.mode === 'virtual' || !ws.workDir || !existsSync(ws.workDir)) {
		return { diff: '', changedFiles: [] };
	}
	const baseRef = ws.baseCommit?.trim() || 'HEAD';
	// Hub-created heavy symlinks (node_modules/.venv) are infrastructure, not worker edits:
	// exclude them from intent-to-add and diffs or the symlink hunk poisons lane audits and patches.
	const heavySymlinks = hubCreatedHeavySymlinks(ws.workDir);
	const excludes = heavySymlinks.map((name) => `:(exclude)${name}`);
	const tail = excludes.length ? ['--', ...excludes] : [];
	const env = agentGitEnv(ws.workDir);
	const git = (...args: string[]) =>
		runSync('git', ['-c', 'core.quotepath=false', ...args], ws.workDir, undefined, env);
	const diffArgs = ['diff', '--no-ext-diff', '--no-textconv'];
	git('add', '-N', '.', ...tail);
	const diffRes = git(...diffArgs, '--binary', baseRef, ...tail);
	const namesRes = git(...diffArgs, '--no-renames', '--name-only', '-z', baseRef, ...tail);
	const untrackedRes = git('ls-files', '--others', '--exclude-standard', '-z');
	const failed = [diffRes, namesRes, untrackedRes].find((r) => !r.ok);
	if (failed) {
		throw new Error(`Changes in ${ws.workDir} could not be read: ${failed.stderr.trim()}`);
	}
	const changedFiles = [
		...new Set(
			[...namesRes.stdout.split('\0'), ...untrackedRes.stdout.split('\0')]
				.map((s) => normalizeRelPath(s))
				.filter(Boolean),
		),
	]
		.filter(
			(filePath) =>
				!heavySymlinks.some((name) => filePath === name || filePath.startsWith(`${name}/`)),
		)
		.toSorted();

	return {
		diff: diffRes.stdout,
		changedFiles,
	};
}

export function applyWorkspacePatch(
	repoDir: string,
	diffText: string,
	mode: WorkspaceHandle['mode'] = 'worktree',
	opts: { allowedOwns?: string[] } = {},
): { ok: boolean; message: string; errorCode?: 'lane_ownership_violation' } {
	if (!diffText?.trim()) {
		return { ok: true, message: 'Patch is empty, nothing to apply.' };
	}
	const parsed = parsePatchTouchedFiles(diffText);
	if (parsed.traversalPaths.length > 0) {
		return {
			ok: false,
			errorCode: 'lane_ownership_violation',
			message: `Patch contains forbidden paths (traversal or absolute path): ${parsed.traversalPaths.join(', ')}`,
		};
	}
	if (parsed.hasSymlinkMode) {
		return {
			ok: false,
			errorCode: 'lane_ownership_violation',
			message: 'Patch must not create or modify symlink entries (mode 120000).',
		};
	}
	if (opts.allowedOwns?.length) {
		for (const glob of opts.allowedOwns) {
			const globErr = validateOwnsGlob(glob);
			if (globErr) {
				return { ok: false, errorCode: 'lane_ownership_violation', message: globErr };
			}
		}
		const matchers = opts.allowedOwns.map((pat) => picomatch(normalizeGlob(pat), { dot: true }));
		const violations = parsed.files.filter((filePath) => !matchers.some((m) => m(filePath)));
		if (violations.length > 0) {
			return {
				ok: false,
				errorCode: 'lane_ownership_violation',
				message: `lane_ownership_violation: patch modifies files outside lane ownership (${violations.join(', ')}).`,
			};
		}
	}
	if (mode === 'virtual') {
		return {
			ok: true,
			message: 'Simulated patch approved and recorded in the audit log (virtual worktree).',
		};
	}
	const check = runSync('git', ['apply', '--check', '-'], repoDir, diffText);
	if (!check.ok) {
		return { ok: false, message: `Patch cannot be applied cleanly:\n${check.stderr.trim()}` };
	}
	const apply = runSync('git', ['apply', '--whitespace=nowarn', '-'], repoDir, diffText);
	if (!apply.ok) {
		return { ok: false, message: `git apply failed:\n${apply.stderr.trim()}` };
	}
	return { ok: true, message: 'Patch applied cleanly to the main repository.' };
}

export function cleanupWorkspace(ws: WorkspaceHandle | null): void {
	if (!ws || ws.mode === 'virtual' || !ws.workDir) return;
	try {
		if (ws.mode === 'worktree' && ws.repoDir) {
			runSync('git', ['worktree', 'remove', '--force', ws.workDir], ws.repoDir);
		}
		if (existsSync(ws.workDir)) {
			rmSync(ws.workDir, { recursive: true, force: true });
		}
	} catch {
		// cleanup must never crash process
	}
}

function escapeSbpl(p: string): string {
	return String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const HOSTNAME_RE = /^[a-z0-9.-]+$/i;

function sanitizeAllowedHosts(hosts: string[] = []): string[] {
	return [...new Set(hosts.map((h) => h.trim().toLowerCase()).filter((h) => HOSTNAME_RE.test(h)))];
}

function sanitizeDomainPatterns(domains: string[] = []): string[] {
	return [
		...new Set(domains.map((d) => d.trim().toLowerCase()).filter((d) => SAFE_DOMAIN_RE.test(d))),
	];
}

export function buildSeatbeltNetworkRules(
	networkPolicy?: SandboxNetworkPolicy,
	extraAllowedDomains: string[] = [],
): string[] {
	const mode = networkPolicy?.mode ?? 'unrestricted';
	if (mode === 'unrestricted') return [];
	// SBPL cannot filter outbound connections by hostname, so (like the
	// allowlist branch below) declared backend inference domains are carried
	// as policy comments on a wildcard outbound allowance. This mirrors
	// buildSrtSettings: deny-all/localhost-only still reach the dispatched
	// harness's own control-plane endpoints unless allowInferenceEgress is
	// explicitly false.
	const inferenceHosts =
		networkPolicy?.allowInferenceEgress === false
			? []
			: sanitizeDomainPatterns(extraAllowedDomains);
	const inferenceRules = inferenceHosts.map(
		(host) => `(allow network-outbound (remote ip "*:*")) ; allowlist-policy: ${escapeSbpl(host)}`,
	);
	// DNS on macOS resolves through the local mDNSResponder unix socket;
	// without this allowance "(deny network*)" makes getaddrinfo fail and
	// CLIs that validate models/endpoints at startup (agy) exit before
	// producing output.
	const unixSocketRule = '(allow network* (local unix-socket))';
	if (mode === 'deny-all') {
		if (inferenceRules.length === 0) return ['(deny network*)'];
		return [
			'(deny network*)',
			'(allow network* (local ip "localhost:*"))',
			'(allow network* (remote ip "localhost:*"))',
			unixSocketRule,
			...inferenceRules,
		];
	}
	if (mode === 'localhost-only') {
		// SBPL network addresses accept only "*" or "localhost" — a literal
		// "127.0.0.1:*" makes sandbox-exec reject the whole profile.
		return [
			'(deny network*)',
			'(allow network* (local ip "localhost:*"))',
			'(allow network* (remote ip "localhost:*"))',
			unixSocketRule,
			...inferenceRules,
		];
	}
	const hosts = sanitizeAllowedHosts(networkPolicy?.allowedHosts ?? ['localhost', '127.0.0.1']);
	const rules = [
		'(deny network*)',
		'(allow network* (local ip "localhost:*"))',
		'(allow network* (remote ip "localhost:*"))',
		unixSocketRule,
	];
	for (const host of hosts) {
		if (host === 'localhost' || host === '127.0.0.1') continue;
		rules.push(
			`(allow network-outbound (remote ip "*:*")) ; allowlist-policy: ${escapeSbpl(host)}`,
		);
	}
	rules.push(...inferenceRules);
	return [...new Set(rules)];
}

export function buildSeatbeltProfile(
	workDir: string,
	extraWriteDirs: string[] = [],
	networkPolicy?: SandboxNetworkPolicy,
	opts?: { extraAllowedDomains?: string[] },
): string {
	const home = safeRealpath(homedir());
	const realWork = safeRealpath(workDir);
	const denyReads = ['.ssh', '.aws', '.gnupg', '.kube', '.npmrc', '.pypirc']
		.map((d) => join(home, d))
		.filter((p) => existsSync(p))
		.map((p) => `(subpath "${escapeSbpl(safeRealpath(p))}")`);

	const allowWrites = [
		realWork,
		'/tmp',
		'/private/tmp',
		'/private/var/folders',
		join(home, '.claude'),
		join(home, '.gemini'),
		join(home, '.config', 'opencode'),
		join(home, '.local', 'share', 'opencode'),
		join(home, '.local', 'state', 'opencode'),
		join(home, '.pi'),
		join(home, '.copilot'),
		join(home, 'Library', 'Caches', 'copilot'),
		join(home, '.cache'),
		...extraWriteDirs.map(expandHomePath),
	]
		.filter(Boolean)
		.map((p) => {
			try {
				return `(subpath "${escapeSbpl(realpathSync(p))}")`;
			} catch {
				return `(subpath "${escapeSbpl(p)}")`;
			}
		});

	return [
		'(version 1)',
		'(allow default)',
		...buildSeatbeltNetworkRules(networkPolicy, opts?.extraAllowedDomains ?? []),
		denyReads.length > 0 ? `(deny file-read* ${denyReads.join(' ')})` : '',
		'(deny file-write*)',
		// PTY devices: CLI terminal tools (agy run_command) allocate a
		// pty master (/dev/ptmx) and slave (/dev/ttysN, /dev/ptypN); without
		// these allowances openpty fails with EPERM inside the sandbox.
		`(allow file-write* (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/ptmx$") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/ptyp[0-9]+$") ${allowWrites.join(' ')})`,
	]
		.filter(Boolean)
		.join('\n');
}

export function buildBwrapArgs(
	workDir: string,
	cmd: string,
	args: string[],
	networkPolicy?: SandboxNetworkPolicy,
): string[] {
	const home = homedir();
	const bwrapArgs = [
		'--ro-bind',
		'/',
		'/',
		'--dev',
		'/dev',
		'--proc',
		'/proc',
		'--tmpfs',
		'/tmp',
		'--bind',
		workDir,
		workDir,
	];
	if (networkPolicy?.mode === 'deny-all') {
		bwrapArgs.push('--unshare-net');
	}
	for (const secretDir of ['.ssh', '.aws', '.gnupg', '.kube']) {
		const full = join(home, secretDir);
		if (existsSync(full)) bwrapArgs.push('--tmpfs', full);
	}
	bwrapArgs.push('--', cmd, ...args);
	return bwrapArgs;
}

/**
 * Generates Anthropic Sandbox Runtime (`@anthropic-ai/sandbox-runtime`, CLI `srt`)
 * settings JSON strictly respecting the active network policy and filesystem boundaries.
 */
export function buildSrtSettings(
	workDir: string,
	extraWriteDirs: string[] = [],
	networkPolicy?: SandboxNetworkPolicy,
	srtCfg: SrtSandboxConfig = DEFAULT_SANDBOX_CONFIG.srt,
	opts?: {
		extraAllowedDomains?: string[];
		allowLocalBinding?: boolean;
		enableWeakerNetworkIsolation?: boolean;
	},
): {
	network: {
		allowedDomains: string[];
		deniedDomains: string[];
		allowLocalBinding: boolean;
	};
	filesystem: {
		denyRead: string[];
		allowWrite: string[];
		denyWrite: string[];
	};
	enableWeakerNetworkIsolation?: boolean;
} {
	const mode = networkPolicy?.mode ?? 'allowlist';
	let baseAllowedDomains: string[] = [];
	if (mode === 'deny-all') {
		baseAllowedDomains = [];
	} else if (mode === 'localhost-only') {
		baseAllowedDomains = ['localhost', '127.0.0.1'];
	} else if (mode === 'allowlist') {
		baseAllowedDomains = sanitizeDomainPatterns([
			...(networkPolicy?.allowedHosts ?? []),
			...srtCfg.allowedDomains,
		]);
	} else {
		baseAllowedDomains = sanitizeDomainPatterns(srtCfg.allowedDomains);
	}

	const deniedDomains = sanitizeDomainPatterns(srtCfg.deniedDomains);
	const deniedSet = new Set(deniedDomains);
	// A strict deny-all (allowInferenceEgress: false) is reserved for roles that
	// must run without any provider egress, e.g. local-model scouts. Default
	// keeps the dispatched harness's own control-plane endpoints reachable.
	const backendDomains =
		networkPolicy?.allowInferenceEgress === false
			? []
			: sanitizeDomainPatterns(opts?.extraAllowedDomains ?? []);
	const allowedDomains = [...new Set([...baseAllowedDomains, ...backendDomains])].filter(
		(domain) => !deniedSet.has(domain),
	);
	const allowLocalBinding = Boolean(opts?.allowLocalBinding || mode === 'localhost-only');

	const allowWrite = [
		...new Set([
			safeRealpath(workDir),
			'/tmp',
			...srtCfg.extraAllowWrite.map(expandHomePath),
			...extraWriteDirs.map(expandHomePath),
		]),
	].filter(Boolean);

	return {
		network: {
			allowedDomains,
			deniedDomains,
			allowLocalBinding,
		},
		filesystem: {
			denyRead: [...new Set(srtCfg.denyRead)],
			allowWrite,
			denyWrite: [...new Set(srtCfg.denyWrite)],
		},
		...(opts?.enableWeakerNetworkIsolation ? { enableWeakerNetworkIsolation: true } : {}),
	};
}

/**
 * Generates Microsandbox (`msb`) CLI arguments for hardware-isolated microVM execution.
 */
export function buildMicrosandboxArgs(
	workDir: string,
	cmd: string,
	args: string[],
	networkPolicy?: SandboxNetworkPolicy,
	msbCfg: MicrosandboxConfig = DEFAULT_SANDBOX_CONFIG.microsandbox,
): string[] {
	const realWork = safeRealpath(workDir);
	const guestDir = msbCfg.guestWorkdir || '/workspace';
	const msbArgs = [
		'exe',
		'--image',
		msbCfg.image,
		'--cpus',
		String(msbCfg.cpus),
		'--memory',
		String(msbCfg.memoryMb),
		'--volume',
		`${realWork}:${guestDir}`,
		'--workdir',
		guestDir,
	];
	if (msbCfg.serverUrl) {
		msbArgs.push('--server-url', msbCfg.serverUrl);
	}
	if (networkPolicy?.mode === 'deny-all') {
		msbArgs.push('--no-network');
	}
	msbArgs.push('--', cmd, ...args);
	return msbArgs;
}

/**
 * Generates a declarative `Sandboxfile` YAML manifest for Microsandbox (`msb up` / `msb run`).
 */
export function buildMicrosandboxFileYaml(
	workDir: string,
	msbCfg: MicrosandboxConfig = DEFAULT_SANDBOX_CONFIG.microsandbox,
	networkPolicy?: SandboxNetworkPolicy,
): string {
	const realWork = safeRealpath(workDir);
	const netMode = networkPolicy?.mode ?? 'deny-all';
	const lines = [
		'# Auto-generated Microsandbox Sandboxfile (Agent Hub)',
		'sandboxes:',
		'  agent-hub-worker:',
		`    image: ${msbCfg.image}`,
		`    cpus: ${msbCfg.cpus}`,
		`    memory: ${msbCfg.memoryMb}`,
		'    volumes:',
		`      - "${realWork}:${msbCfg.guestWorkdir}"`,
		`    workdir: ${msbCfg.guestWorkdir}`,
		`    # network policy: ${netMode}`,
	];
	if (msbCfg.serverUrl) {
		lines.push(`    # daemon: ${msbCfg.serverUrl}`);
	}
	return lines.join('\n');
}

/**
 * Generates hardened Docker / Podman container execution arguments (`shell: false`).
 */
export function buildContainerArgs(
	workDir: string,
	cmd: string,
	args: string[],
	networkPolicy?: SandboxNetworkPolicy,
	containerCfg: ContainerSandboxConfig = DEFAULT_SANDBOX_CONFIG.container,
): string[] {
	const realWork = safeRealpath(workDir);
	const cArgs = [
		'run',
		'--rm',
		'--init',
		'--cpus',
		String(containerCfg.cpus),
		'--memory',
		`${containerCfg.memoryMb}m`,
		'--pids-limit',
		'256',
		'--security-opt',
		'no-new-privileges:true',
	];
	if (containerCfg.dropAllCapabilities) {
		cArgs.push('--cap-drop=ALL');
	}
	if (containerCfg.readOnlyRootFs) {
		cArgs.push('--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=256m');
	}
	if (networkPolicy?.mode === 'deny-all') {
		cArgs.push('--network', 'none');
	}
	cArgs.push(
		'-v',
		`${realWork}:/workspace:rw`,
		'-w',
		'/workspace',
		containerCfg.image,
		cmd,
		...args,
	);
	return cArgs;
}

function resolveBinary(binary: string): string | null {
	if (!binary || !SAFE_BINARY_RE.test(binary)) return null;
	if (binary.startsWith('/')) {
		return existsSync(binary) ? binary : null;
	}
	const found = which.sync(binary, { nothrow: true });
	const program = found && realpathSync(found);
	if (!program || basename(program) !== 'mise') return found;
	// A mise shim picks the version by the current folder, so in the workspace of another repository it finds
	// none. Ask for the program that the hub itself pins.
	const res = spawnSync(program, ['which', binary], {
		cwd: getPackageRoot(),
		encoding: 'utf8',
		timeout: 5_000,
	});
	return res.status === 0 ? res.stdout.trim() || null : null;
}

const SANDBOX_PROBE_CACHE_TTL_MS = 30_000;
let cachedSandboxProbe: {
	key: string;
	expiresAt: number;
	probes: SandboxBackendProbe[];
} | null = null;

export function invalidateSandboxProbeCache(): void {
	cachedSandboxProbe = null;
}

export function probeSandboxBackends(
	rawConfig?: Partial<SandboxRuntimeConfig> | null,
	opts?: { force?: boolean },
): SandboxBackendProbe[] {
	const cfg = normalizeSandboxConfig(rawConfig);
	const cacheKey = `${process.platform}|${process.env.PATH ?? ''}|${cfg.srt.binaryPath}:${cfg.srt.enabled}|${cfg.microsandbox.binaryPath}:${cfg.microsandbox.enabled}|${cfg.container.runtime}`;
	const now = Date.now();
	if (
		!opts?.force
		&& cachedSandboxProbe
		&& cachedSandboxProbe.key === cacheKey
		&& cachedSandboxProbe.expiresAt > now
	) {
		return cachedSandboxProbe.probes;
	}
	const platform = process.platform;
	const srtPath = resolveBinary(cfg.srt.binaryPath);
	const msbPath = resolveBinary(cfg.microsandbox.binaryPath);
	const bwrapPath = platform === 'linux' ? resolveBinary('bwrap') : null;
	const seatbeltPath =
		platform === 'darwin' && existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : null;
	const dockerPath = resolveBinary('docker');
	const podmanPath = resolveBinary('podman');

	const probes: SandboxBackendProbe[] = [
		{
			id: 'srt',
			name: 'Anthropic Sandbox Runtime (srt)',
			binary: cfg.srt.binaryPath,
			enabled: cfg.srt.enabled,
			available: Boolean(srtPath),
			resolvedPath: srtPath,
			supportedOnPlatform: platform === 'linux' || platform === 'darwin',
			isolationLevel: 'os-sandbox',
			notes:
				'OS-level isolation (bubblewrap/seatbelt) + local domain allowlist proxy via srt-settings.json.',
		},
		{
			id: 'microsandbox',
			name: 'Microsandbox (msb microVM)',
			binary: cfg.microsandbox.binaryPath,
			enabled: cfg.microsandbox.enabled,
			available: Boolean(msbPath),
			resolvedPath: msbPath,
			supportedOnPlatform: platform === 'linux' || platform === 'darwin',
			isolationLevel: 'microvm',
			notes: `Hardware microVM isolation (KVM/Hypervisor.framework), image ${cfg.microsandbox.image}, ${cfg.microsandbox.cpus} vCPU / ${cfg.microsandbox.memoryMb} MB RAM.`,
		},
		{
			id: 'bwrap',
			name: 'Linux Bubblewrap (bwrap)',
			binary: 'bwrap',
			enabled: true,
			available: Boolean(bwrapPath),
			resolvedPath: bwrapPath,
			supportedOnPlatform: platform === 'linux',
			isolationLevel: 'os-sandbox',
			notes:
				'Lightweight Linux namespace isolation with read-only rootfs and --unshare-net for deny-all.',
		},
		{
			id: 'seatbelt',
			name: 'macOS Seatbelt (sandbox-exec)',
			binary: '/usr/bin/sandbox-exec',
			enabled: true,
			available: Boolean(seatbeltPath),
			resolvedPath: seatbeltPath,
			supportedOnPlatform: platform === 'darwin',
			isolationLevel: 'os-sandbox',
			notes:
				'Native macOS SBPL profile restricting writes to worktree and blocking secret directories.',
		},
		{
			id: 'docker',
			name: 'Docker (hardened container)',
			binary: 'docker',
			enabled: cfg.container.enabled,
			available: Boolean(dockerPath),
			resolvedPath: dockerPath,
			supportedOnPlatform: true,
			isolationLevel: 'container',
			notes: `Container ${cfg.container.image} with --cap-drop=ALL, no-new-privileges, and --read-only rootfs.`,
		},
		{
			id: 'podman',
			name: 'Podman (rootless container)',
			binary: 'podman',
			enabled: cfg.container.enabled,
			available: Boolean(podmanPath),
			resolvedPath: podmanPath,
			supportedOnPlatform: true,
			isolationLevel: 'container',
			notes: `Rootless daemonless container ${cfg.container.image} with --cap-drop=ALL and --pids-limit=256.`,
		},
	];

	cachedSandboxProbe = {
		key: cacheKey,
		expiresAt: now + SANDBOX_PROBE_CACHE_TTL_MS,
		probes,
	};
	return probes;
}

export function resolveEffectiveSandboxBackend(
	requestedMode: SandboxMode,
	config: SandboxRuntimeConfig,
	probes: SandboxBackendProbe[] = probeSandboxBackends(config),
): SandboxBackendId | 'none' {
	if (requestedMode === 'none') return 'none';
	const probeMap = new Map(probes.map((p) => [p.id, p]));

	if (requestedMode !== 'auto') {
		const p = probeMap.get(requestedMode);
		if (p?.enabled && p.available && p.supportedOnPlatform) {
			return requestedMode;
		}
		return 'none';
	}

	for (const backend of config.autoPreference) {
		const p = probeMap.get(backend);
		if (p?.enabled && p.available && p.supportedOnPlatform) {
			return backend;
		}
	}
	return 'none';
}

export function wrapWithSandbox(
	cmd: string,
	args: string[],
	opts: {
		workDir?: string;
		sandbox?: SandboxMode;
		/** Backend preferred when sandbox is "auto" (e.g. seatbelt for CLIs whose terminal tool needs PTY allocation that srt's profile denies); falls back to autoPreference when unavailable. */
		preferredBackend?: SandboxBackendId;
		allowWriteDirs?: string[];
		extraAllowedDomains?: string[];
		allowLocalBinding?: boolean;
		enableWeakerNetworkIsolation?: boolean;
		networkPolicy?: SandboxNetworkPolicy;
		sandboxConfig?: Partial<SandboxRuntimeConfig> | null;
		persistSrtSettings?: boolean;
	} = {},
): {
	cmd: string;
	args: string[];
	sandboxUsed: SandboxBackendId | 'none';
	networkQuarantine: string;
	cleanup?: () => void;
} {
	const cfg = normalizeSandboxConfig(opts.sandboxConfig);
	const requested = opts.sandbox ?? cfg.defaultMode ?? 'auto';
	const netMode = opts.networkPolicy?.mode ?? 'unrestricted';
	if (!opts.workDir || requested === 'none') {
		return { cmd, args, sandboxUsed: 'none', networkQuarantine: netMode };
	}

	const probes = probeSandboxBackends(cfg);
	const preferredProbe = opts.preferredBackend
		? probes.find((p) => p.id === opts.preferredBackend)
		: undefined;
	const chosen =
		requested === 'auto'
		&& opts.preferredBackend
		&& preferredProbe?.enabled
		&& preferredProbe.available
		&& preferredProbe.supportedOnPlatform
			? opts.preferredBackend
			: resolveEffectiveSandboxBackend(requested, cfg, probes);
	if (chosen === 'none') {
		return { cmd, args, sandboxUsed: 'none', networkQuarantine: netMode };
	}

	if (chosen === 'srt') {
		const settingsObj = buildSrtSettings(
			opts.workDir,
			opts.allowWriteDirs ?? [],
			opts.networkPolicy,
			cfg.srt,
			{
				extraAllowedDomains: opts.extraAllowedDomains,
				allowLocalBinding: opts.allowLocalBinding,
				enableWeakerNetworkIsolation: opts.enableWeakerNetworkIsolation,
			},
		);
		mkdirSync(WS_ROOT, { recursive: true });
		const settingsPath = join(WS_ROOT, `srt-settings-${randomUUID()}.json`);
		if (opts.persistSrtSettings !== false) {
			writeFileSync(settingsPath, `${JSON.stringify(settingsObj, null, 2)}\n`, 'utf8');
		}
		return {
			cmd: resolveBinary(cfg.srt.binaryPath) ?? cfg.srt.binaryPath,
			args: ['--settings', settingsPath, '--', cmd, ...args],
			sandboxUsed: 'srt',
			networkQuarantine: netMode,
			cleanup: () => {
				try {
					if (existsSync(settingsPath)) rmSync(settingsPath, { force: true });
				} catch {
					// ignore cleanup failure
				}
			},
		};
	}

	if (chosen === 'microsandbox') {
		return {
			cmd: resolveBinary(cfg.microsandbox.binaryPath) ?? cfg.microsandbox.binaryPath,
			args: buildMicrosandboxArgs(opts.workDir, cmd, args, opts.networkPolicy, cfg.microsandbox),
			sandboxUsed: 'microsandbox',
			networkQuarantine: netMode,
		};
	}

	if (chosen === 'docker' || chosen === 'podman') {
		return {
			cmd: chosen,
			args: buildContainerArgs(opts.workDir, cmd, args, opts.networkPolicy, {
				...cfg.container,
				runtime: chosen,
			}),
			sandboxUsed: chosen,
			networkQuarantine: netMode,
		};
	}

	if (chosen === 'seatbelt') {
		const profile = buildSeatbeltProfile(
			opts.workDir,
			opts.allowWriteDirs ?? [],
			opts.networkPolicy,
			{
				extraAllowedDomains: opts.extraAllowedDomains,
			},
		);
		return {
			cmd: '/usr/bin/sandbox-exec',
			args: ['-p', profile, cmd, ...args],
			sandboxUsed: 'seatbelt',
			networkQuarantine: netMode,
		};
	}

	if (chosen === 'bwrap') {
		return {
			cmd: 'bwrap',
			args: buildBwrapArgs(opts.workDir, cmd, args, opts.networkPolicy),
			sandboxUsed: 'bwrap',
			networkQuarantine: netMode,
		};
	}

	return { cmd, args, sandboxUsed: 'none', networkQuarantine: netMode };
}

/**
 * Dry-run preview for the UI / API showing the exact argv and generated policy
 * (`srt-settings.json`, `Sandboxfile`, Seatbelt SBPL, or container command) without spawning anything.
 */
export function previewSandboxInvocation(opts: {
	mode: SandboxMode;
	workDir?: string;
	networkPolicy?: SandboxNetworkPolicy;
	sandboxConfig?: Partial<SandboxRuntimeConfig> | null;
	sampleCmd?: string;
	sampleArgs?: string[];
	/** Per-backend declarations, forwarded so the preview matches live execution. */
	allowWriteDirs?: string[];
	extraAllowedDomains?: string[];
	allowLocalBinding?: boolean;
	enableWeakerNetworkIsolation?: boolean;
}): SandboxPreviewResult {
	const cfg = normalizeSandboxConfig(opts.sandboxConfig);
	const workDir = opts.workDir || process.cwd();
	const sampleCmd = opts.sampleCmd || 'claude';
	const sampleArgs = opts.sampleArgs || ['-p', 'Safely inspect diff'];
	const netPolicy = opts.networkPolicy ?? {
		mode: 'allowlist',
		allowedHosts: ['registry.npmjs.org'],
	};
	const probes = probeSandboxBackends(cfg);
	const probeMap = new Map(probes.map((p) => [p.id, p]));
	const warnings: string[] = [];

	const targetBackend: SandboxBackendId | 'none' =
		opts.mode === 'none'
			? 'none'
			: opts.mode === 'auto'
				? resolveEffectiveSandboxBackend('auto', cfg, probes)
				: opts.mode;

	if (opts.mode !== 'none' && opts.mode !== 'auto') {
		const p = probeMap.get(opts.mode);
		if (p && !p.available) {
			warnings.push(
				`Binary "${p.binary}" was not found in PATH on this host — a run that needs isolation will be refused.`,
			);
		}
		if (p && !p.enabled) {
			warnings.push(`Backend "${opts.mode}" is disabled in configuration (enabled: false).`);
		}
	} else if (opts.mode === 'auto' && targetBackend === 'none') {
		warnings.push(
			'No preferred sandbox backend (srt, msb, bwrap, seatbelt, docker, podman) is currently installed in PATH — a run that needs isolation will be refused.',
		);
	}

	if (targetBackend === 'srt') {
		const settings = buildSrtSettings(workDir, opts.allowWriteDirs ?? [], netPolicy, cfg.srt, {
			extraAllowedDomains: opts.extraAllowedDomains,
			allowLocalBinding: opts.allowLocalBinding,
			enableWeakerNetworkIsolation: opts.enableWeakerNetworkIsolation,
		});
		const argv = [
			cfg.srt.binaryPath,
			'--settings',
			'/tmp/agent-hub-ws/srt-settings.json',
			'--',
			sampleCmd,
			...sampleArgs,
		];
		return {
			requestedMode: opts.mode,
			effectiveBackend: 'srt',
			commandPreview: argv.join(' '),
			argv,
			networkQuarantine: netPolicy.mode,
			configArtifactLabel: 'srt-settings.json',
			configArtifactContent: JSON.stringify(settings, null, 2),
			warnings,
		};
	}

	if (targetBackend === 'microsandbox') {
		const argv = [
			cfg.microsandbox.binaryPath,
			...buildMicrosandboxArgs(workDir, sampleCmd, sampleArgs, netPolicy, cfg.microsandbox),
		];
		return {
			requestedMode: opts.mode,
			effectiveBackend: 'microsandbox',
			commandPreview: argv.join(' '),
			argv,
			networkQuarantine: netPolicy.mode,
			configArtifactLabel: 'Sandboxfile (YAML)',
			configArtifactContent: buildMicrosandboxFileYaml(workDir, cfg.microsandbox, netPolicy),
			warnings,
		};
	}

	if (targetBackend === 'docker' || targetBackend === 'podman') {
		const argv = [
			targetBackend,
			...buildContainerArgs(workDir, sampleCmd, sampleArgs, netPolicy, {
				...cfg.container,
				runtime: targetBackend,
			}),
		];
		return {
			requestedMode: opts.mode,
			effectiveBackend: targetBackend,
			commandPreview: argv.join(' '),
			argv,
			networkQuarantine: netPolicy.mode,
			configArtifactLabel: `${targetBackend} hardening flags`,
			configArtifactContent: argv.join(' \\\n  '),
			warnings,
		};
	}

	if (targetBackend === 'seatbelt') {
		const profile = buildSeatbeltProfile(workDir, opts.allowWriteDirs ?? [], netPolicy, {
			extraAllowedDomains: opts.extraAllowedDomains,
		});
		const argv = ['/usr/bin/sandbox-exec', '-p', '<SBPL_PROFILE>', sampleCmd, ...sampleArgs];
		return {
			requestedMode: opts.mode,
			effectiveBackend: 'seatbelt',
			commandPreview: argv.join(' '),
			argv,
			networkQuarantine: netPolicy.mode,
			configArtifactLabel: 'macOS Seatbelt SBPL',
			configArtifactContent: profile,
			warnings,
		};
	}

	if (targetBackend === 'bwrap') {
		const argv = ['bwrap', ...buildBwrapArgs(workDir, sampleCmd, sampleArgs, netPolicy)];
		return {
			requestedMode: opts.mode,
			effectiveBackend: 'bwrap',
			commandPreview: argv.join(' '),
			argv,
			networkQuarantine: netPolicy.mode,
			configArtifactLabel: 'bwrap namespaces',
			configArtifactContent: argv.join(' \\\n  '),
			warnings,
		};
	}

	const argv = [sampleCmd, ...sampleArgs];
	return {
		requestedMode: opts.mode,
		effectiveBackend: 'none',
		commandPreview: argv.join(' '),
		argv,
		networkQuarantine: netPolicy.mode,
		configArtifactLabel: 'Direct execution without sandbox',
		configArtifactContent:
			'# No OS/microVM isolation — enabling srt or microsandbox (msb) is recommended.',
		warnings,
	};
}

/**
 * Verification Gate (Test & Lint Gate) before INPUT_REQUIRED.
 * Runs strictly allowlisted npm scripts (`lint`, `test`) with shell=false and bounded timeout.
 */
export function runVerificationGate(
	workDir: string,
	opts: {
		checks?: Array<'lint' | 'test'>;
		timeoutMs?: number;
		virtualMode?: boolean;
		retried?: boolean;
		sandbox?: SandboxMode;
		sandboxConfig?: Partial<SandboxRuntimeConfig> | null;
	} = {},
): VerificationGateReport {
	const wantedChecks = (opts.checks ?? ['lint', 'test']).filter(
		(c): c is 'lint' | 'test' => c === 'lint' || c === 'test',
	);
	const ranAt = new Date().toISOString();

	if (opts.virtualMode || !workDir || !existsSync(join(workDir, 'package.json'))) {
		// Never fabricate a pass: no executable gate ran here, so the report must say so.
		// Stop-check then requires a fresh verifier run instead of trusting this report.
		const checks: VerificationCheckResult[] = wantedChecks.map((name) => ({
			name,
			ok: false,
			durationMs: 0,
			summary: 'Not run: no executable verification gate in this worktree.',
			outputTail: '',
		}));
		return { passed: false, retried: Boolean(opts.retried), ranAt, checks };
	}

	const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 45_000, 3_000), 120_000);
	const checks: VerificationCheckResult[] = [];

	// The scripts and everything they load were written by the agent, so they get its limits too. The shared
	// node_modules link leads outside the workspace, and test runners keep their cache there.
	const modules = join(workDir, 'node_modules');
	const cache = existsSync(modules) ? [join(realpathSync(modules), '.cache')] : [];

	for (const checkName of wantedChecks) {
		const started = Date.now();
		const wrapped = wrapWithSandbox('npm', ['run', checkName], {
			workDir,
			sandbox: opts.sandbox,
			allowWriteDirs: cache,
			allowLocalBinding: true,
			networkPolicy: { mode: 'localhost-only' },
			sandboxConfig: opts.sandboxConfig,
		});
		if (wrapped.sandboxUsed === 'none') {
			checks.push({
				name: checkName,
				ok: false,
				durationMs: 0,
				summary: 'Not run: no sandbox is available for code written by an agent.',
				outputTail: '',
			});
			continue;
		}
		const res = spawnSync(wrapped.cmd, wrapped.args, {
			cwd: workDir,
			encoding: 'utf8',
			timeout: timeoutMs,
			maxBuffer: 4 * 1024 * 1024,
			shell: false,
		});
		wrapped.cleanup?.();
		const durationMs = Date.now() - started;
		const ok = res.status === 0;
		const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
		const outputTail = combined.split(/\r?\n/).slice(-12).join('\n').slice(0, 800);
		checks.push({
			name: checkName,
			ok,
			durationMs,
			summary: ok
				? `npm run ${checkName} passed (${durationMs} ms).`
				: `npm run ${checkName} failed (exit ${res.status ?? -1}).`,
			outputTail,
		});
	}

	return {
		passed: checks.every((c) => c.ok),
		retried: Boolean(opts.retried),
		ranAt,
		checks,
	};
}
