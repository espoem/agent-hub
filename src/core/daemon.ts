import { spawn } from 'node:child_process';
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUN_MARK } from './agentProcesses';

export const DEFAULT_HUB_PORT = 3000;
export const HUB_VERSION = '2.0.0';
export const HUB_API_VERSION = 2;

export interface DaemonLockInfo {
	pid: number;
	host: string;
	port: number;
	url: string;
	startedAt: string;
	version: string;
	apiVersion?: number;
}

export interface ResolvedHubPaths {
	homeDir: string;
	packageRoot: string;
	configPath: string;
	dbPath: string;
	lockPath: string;
	/** Journal of runs started with `safe-<cli>`. */
	supervisedRunsPath: string;
	/** devvm's folders for unattended runs, their sessions and their output. */
	vmHome: string;
}

export interface AcquiredDaemonLock {
	acquired: true;
	lockPath: string;
	info: DaemonLockInfo;
	release: () => void;
}

export interface RejectedDaemonLock {
	acquired: false;
	lockPath: string;
	existing: DaemonLockInfo;
}

export type DaemonLockResult = AcquiredDaemonLock | RejectedDaemonLock;

export interface DaemonStatusSnapshot {
	running: boolean;
	healthy: boolean;
	pid: number | null;
	url: string;
	lockPath: string;
	staleLock: boolean;
	lock: DaemonLockInfo | null;
	apiVersion?: number;
	apiVersionMismatch?: boolean;
}

export function getPackageRoot(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	// Works both from src/core/daemon.ts (src has no package.json) and bundled
	// dist-server/*.mjs (its parent is the package root). Prefer the nearer
	// ancestor so a parent monorepo package.json cannot shadow the real root.
	const candidates = [resolve(here, '..'), resolve(here, '../..'), process.cwd()];
	for (const dir of candidates) {
		if (existsSync(join(dir, 'package.json'))) {
			return dir;
		}
	}
	return process.cwd();
}

export function isContainerPreviewEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	return (
		env.DISABLE_HMR === 'true'
		|| Boolean(env.K_SERVICE)
		|| Boolean(env.APP_URL && /^https:\/\/ais-/i.test(env.APP_URL))
	);
}

/**
 * Resolves the bind host:
 * - Explicit `AGENT_HUB_HOST` or `HOST` always wins.
 * - Container/cloud previews bind `0.0.0.0` so ingress reaches port 3000.
 * - Local workstations default safely to `127.0.0.1`.
 */
export function resolveDefaultBindHost(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = (env.AGENT_HUB_HOST || env.HOST || '').trim();
	if (explicit) return explicit;
	return isContainerPreviewEnv(env) ? '0.0.0.0' : '127.0.0.1';
}

export function resolveDefaultPort(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.AGENT_HUB_PORT || env.PORT || String(DEFAULT_HUB_PORT);
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
		return DEFAULT_HUB_PORT;
	}
	return parsed;
}

export function resolveLocalDaemonUrl(
	port: number = resolveDefaultPort(),
	env: NodeJS.ProcessEnv = process.env,
): string {
	const explicit = (env.AGENT_HUB_URL || '').trim();
	if (explicit) return explicit.replace(/\/+$/, '');
	const host = (env.AGENT_HUB_HOST || '').trim();
	const connectHost = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
	return `http://${connectHost}:${port}`;
}

/**
 * Resolves portable Hub paths independent of `process.cwd()`:
 * 1. Explicit `AGENT_HUB_HOME` takes precedence.
 * 2. If `<cwd>/config/agents.json` exists (repo checkout), uses `<cwd>`.
 * 3. Otherwise uses `~/.agent-hub/` so globally installed `agent-hub` shares one config, DB & lockfile across all repositories.
 */
export function resolveHubPaths(
	opts: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		packageRoot?: string;
		homeBase?: string;
	} = {},
): ResolvedHubPaths {
	const cwd = opts.cwd ?? process.cwd();
	const env = opts.env ?? process.env;
	const packageRoot = opts.packageRoot ?? getPackageRoot();
	const userHome = opts.homeBase ?? homedir();

	const explicitHome = (env.AGENT_HUB_HOME || '').trim();
	let homeDir: string;
	if (explicitHome) {
		homeDir = resolve(explicitHome);
	} else if (existsSync(join(cwd, 'config', 'agents.json'))) {
		homeDir = resolve(cwd);
	} else {
		homeDir = join(userHome, '.agent-hub');
	}

	const explicitConfig = (env.AGENT_HUB_CONFIG || '').trim();
	let configPath: string;
	if (explicitConfig) {
		configPath = resolve(explicitConfig);
	} else if (existsSync(join(homeDir, 'config', 'agents.json'))) {
		configPath = join(homeDir, 'config', 'agents.json');
	} else {
		configPath = join(packageRoot, 'config', 'agents.json');
	}

	const explicitDb = (env.AGENT_HUB_DB || '').trim();
	const dbPath = explicitDb ? resolve(explicitDb) : join(homeDir, 'data', 'agent-hub.sqlite');

	const explicitLock = (env.AGENT_HUB_LOCK || '').trim();
	const lockPath = explicitLock ? resolve(explicitLock) : join(homeDir, 'data', 'daemon.lock');

	// The launcher does not know where the hub runs from, so this does not follow homeDir.
	const supervisedRunsPath = join(
		env.AGENT_HUB_SUPERVISED_DIR?.trim() || join(userHome, '.agent-hub'),
		'supervised-runs.jsonl',
	);

	// Not below homeDir: the path of a socket in it has to stay short.
	const vmHome = env.AGENT_HUB_VM_HOME?.trim() || join(userHome, '.agent-hub', 'vm');

	return { homeDir, packageRoot, configPath, dbPath, lockPath, supervisedRunsPath, vmHome };
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		// EPERM means the process exists but belongs to another user/privilege level
		return code === 'EPERM';
	}
}

export function readDaemonLock(
	lockPath: string = resolveHubPaths().lockPath,
): DaemonLockInfo | null {
	if (!existsSync(lockPath)) return null;
	try {
		const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<DaemonLockInfo>;
		if (
			typeof raw.pid === 'number'
			&& Number.isInteger(raw.pid)
			&& typeof raw.port === 'number'
			&& typeof raw.url === 'string'
		) {
			return {
				pid: raw.pid,
				host: typeof raw.host === 'string' ? raw.host : '127.0.0.1',
				port: raw.port,
				url: raw.url,
				startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : new Date().toISOString(),
				version: typeof raw.version === 'string' ? raw.version : HUB_VERSION,
				...(typeof raw.apiVersion === 'number' ? { apiVersion: raw.apiVersion } : {}),
			};
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Atomically acquires the singleton daemon lockfile (`O_CREAT | O_EXCL`, mode 0600).
 * Automatically recovers from stale lockfiles whose owning PID is no longer alive.
 */
export function acquireDaemonLock(
	lockPath: string,
	info: Omit<DaemonLockInfo, 'startedAt' | 'version'> & { startedAt?: string; version?: string },
): DaemonLockResult {
	mkdirSync(dirname(lockPath), { recursive: true });
	const record: DaemonLockInfo = {
		pid: info.pid,
		host: info.host,
		port: info.port,
		url: info.url,
		startedAt: info.startedAt ?? new Date().toISOString(),
		version: info.version ?? HUB_VERSION,
		apiVersion: info.apiVersion ?? HUB_API_VERSION,
	};

	const tryCreate = (): boolean => {
		try {
			const fd = openSync(lockPath, 'wx', 0o600);
			try {
				writeSync(fd, `${JSON.stringify(record, null, 2)}\n`, undefined, 'utf8');
			} finally {
				closeSync(fd);
			}
			return true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
				return false;
			}
			throw err;
		}
	};

	if (!tryCreate()) {
		const existing = readDaemonLock(lockPath);
		if (existing && existing.pid !== record.pid && isPidAlive(existing.pid)) {
			return { acquired: false, lockPath, existing };
		}
		// Stale or corrupt lockfile — unlink and retry atomic create once
		try {
			unlinkSync(lockPath);
		} catch {
			// already removed by peer
		}
		if (!tryCreate()) {
			const raced = readDaemonLock(lockPath);
			if (raced) {
				return { acquired: false, lockPath, existing: raced };
			}
			return {
				acquired: false,
				lockPath,
				existing: {
					pid: -1,
					host: record.host,
					port: record.port,
					url: record.url,
					startedAt: new Date().toISOString(),
					version: HUB_VERSION,
				},
			};
		}
	}

	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		const current = readDaemonLock(lockPath);
		if (current && current.pid !== record.pid) return;
		try {
			unlinkSync(lockPath);
		} catch {
			// ignore already removed
		}
	};

	return { acquired: true, lockPath, info: record, release };
}

export async function checkDaemonHealth(
	baseUrl: string,
	timeoutMs = 1200,
): Promise<{
	ok: boolean;
	pid?: number;
	port?: number;
	node?: string;
	apiVersion?: number;
	apiVersionMismatch?: boolean;
}> {
	const cleanUrl = baseUrl.replace(/\/+$/, '');
	try {
		const res = await fetch(`${cleanUrl}/api/health`, {
			method: 'GET',
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return { ok: false };
		const data = (await res.json()) as {
			ok?: boolean;
			pid?: number;
			port?: number;
			node?: string;
			apiVersion?: number;
		};
		const apiVersion = typeof data.apiVersion === 'number' ? data.apiVersion : undefined;
		return {
			ok: data.ok === true,
			pid: typeof data.pid === 'number' ? data.pid : undefined,
			port: typeof data.port === 'number' ? data.port : undefined,
			node: typeof data.node === 'string' ? data.node : undefined,
			apiVersion,
			apiVersionMismatch: data.ok === true && apiVersion !== HUB_API_VERSION,
		};
	} catch {
		return { ok: false };
	}
}

export async function getDaemonStatus(
	opts: { lockPath?: string; url?: string; port?: number } = {},
): Promise<DaemonStatusSnapshot> {
	const paths = resolveHubPaths();
	const lockPath = opts.lockPath ?? paths.lockPath;
	const lock = readDaemonLock(lockPath);
	const fallbackUrl = opts.url ?? resolveLocalDaemonUrl(opts.port ?? resolveDefaultPort());
	const targetUrl = lock?.url ?? fallbackUrl;

	const pidAlive = lock ? isPidAlive(lock.pid) : false;
	const health = await checkDaemonHealth(targetUrl);

	if (health.ok) {
		return {
			running: true,
			healthy: true,
			pid: health.pid ?? (pidAlive ? (lock?.pid ?? null) : null),
			url: targetUrl,
			lockPath,
			staleLock: Boolean(lock && !pidAlive),
			lock,
			apiVersion: health.apiVersion,
			apiVersionMismatch: health.apiVersionMismatch,
		};
	}

	return {
		running: pidAlive,
		healthy: false,
		pid: pidAlive ? (lock?.pid ?? null) : null,
		url: targetUrl,
		lockPath,
		staleLock: Boolean(lock && !pidAlive),
		lock,
		apiVersion: lock?.apiVersion,
	};
}

/**
 * Resolves the compiled JS entry for the CLI or server when `npm run build` has been run,
 * falling back cleanly to the TypeScript source path for local development.
 */
export function resolveCliEntryPath(packageRoot: string = getPackageRoot()): string {
	const compiled = join(packageRoot, 'dist-server', 'cli.mjs');
	if (existsSync(compiled)) return compiled;
	return join(packageRoot, 'src', 'cli', 'hub.ts');
}

export function resolveServerSpawnCommand(packageRoot: string = getPackageRoot()): {
	cmd: string;
	args: string[];
} {
	const compiledServer = join(packageRoot, 'dist-server', 'server.mjs');
	if (existsSync(compiledServer)) {
		return { cmd: process.execPath, args: [compiledServer] };
	}
	const localTsx = join(packageRoot, 'node_modules', '.bin', 'tsx');
	if (existsSync(localTsx)) {
		return { cmd: localTsx, args: [join(packageRoot, 'server.ts')] };
	}
	return { cmd: 'npx', args: ['--yes', 'tsx', join(packageRoot, 'server.ts')] };
}

/**
 * Ensures at most ONE central Agent Hub HTTP daemon is running and reachable.
 * If already running & healthy, immediately reuses it; otherwise spawns a single detached
 * background daemon process and waits for `/api/health` readiness.
 */
export async function ensureDaemonRunning(
	opts: {
		port?: number;
		host?: string;
		url?: string;
		lockPath?: string;
		startupTimeoutMs?: number;
		env?: NodeJS.ProcessEnv;
	} = {},
): Promise<{ url: string; pid: number | null; started: boolean }> {
	const env = opts.env ?? process.env;
	const port = opts.port ?? resolveDefaultPort(env);
	const host = opts.host ?? resolveDefaultBindHost(env);
	const paths = resolveHubPaths({ env });
	const lockPath = opts.lockPath ?? paths.lockPath;
	const fallbackUrl = opts.url ?? resolveLocalDaemonUrl(port, env);

	const initial = await getDaemonStatus({ lockPath, url: fallbackUrl, port });
	if (initial.healthy) {
		if (initial.apiVersionMismatch) {
			throw new Error(
				`API version mismatch on running Agent Hub daemon (daemon apiVersion=${initial.apiVersion ?? 'legacy-v1'}, client requires ${HUB_API_VERSION}). Restart the daemon with "npm run hub -- --stop" and retry.`,
			);
		}
		return { url: initial.url, pid: initial.pid, started: false };
	}

	// Clean up dead stale lock before spawning
	if (initial.staleLock) {
		try {
			unlinkSync(lockPath);
		} catch {
			// ignore
		}
	}

	// Only auto-spawn if no live process is currently booting on the lockfile
	if (!initial.running) {
		const { cmd, args } = resolveServerSpawnCommand(paths.packageRoot);
		const childEnv: NodeJS.ProcessEnv = {
			...env,
			NODE_ENV: existsSync(join(paths.packageRoot, 'dist', 'index.html'))
				? 'production'
				: (env.NODE_ENV ?? 'development'),
			PORT: String(port),
			AGENT_HUB_HOST: host,
			AGENT_HUB_HOME: paths.homeDir,
			AGENT_HUB_LOCK: lockPath,
		};
		// Started from inside a run, the daemon must not end with that run.
		delete childEnv[RUN_MARK];

		const child = spawn(cmd, args, {
			cwd: paths.packageRoot,
			env: childEnv,
			detached: true,
			stdio: 'ignore',
			shell: false,
		});
		child.unref();
	}

	const timeoutMs = opts.startupTimeoutMs ?? 8_000;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const lock = readDaemonLock(lockPath);
		const probeUrl = lock?.url ?? fallbackUrl;
		const health = await checkDaemonHealth(probeUrl, 800);
		if (health.ok) {
			if (health.apiVersionMismatch) {
				throw new Error(
					`API version mismatch on running Agent Hub daemon (daemon apiVersion=${health.apiVersion ?? 'legacy-v1'}, client requires ${HUB_API_VERSION}). Restart the daemon with "npm run hub -- --stop" and retry.`,
				);
			}
			return {
				url: probeUrl,
				pid: health.pid ?? lock?.pid ?? null,
				started: !initial.running,
			};
		}
		await new Promise((r) => setTimeout(r, 150));
	}

	throw new Error(
		`Failed to start central Agent Hub daemon at ${fallbackUrl} within ${timeoutMs} ms.`,
	);
}

/**
 * Gracefully stops the singleton Agent Hub daemon recorded in `daemon.lock`.
 */
export async function stopDaemon(
	opts: { lockPath?: string; timeoutMs?: number } = {},
): Promise<{ stopped: boolean; pid: number | null; message: string }> {
	const lockPath = opts.lockPath ?? resolveHubPaths().lockPath;
	const lock = readDaemonLock(lockPath);
	if (!lock) {
		return {
			stopped: false,
			pid: null,
			message: 'Agent Hub daemon is not running (lockfile not found).',
		};
	}

	if (!isPidAlive(lock.pid)) {
		try {
			unlinkSync(lockPath);
		} catch {
			// ignore
		}
		return {
			stopped: true,
			pid: lock.pid,
			message: `Removed stale lockfile for exited PID ${lock.pid}.`,
		};
	}

	try {
		process.kill(lock.pid, 'SIGTERM');
	} catch (err) {
		return {
			stopped: false,
			pid: lock.pid,
			message: `Failed to send SIGTERM to process ${lock.pid}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	const deadline = Date.now() + (opts.timeoutMs ?? 4_000);
	while (Date.now() < deadline) {
		if (!isPidAlive(lock.pid)) {
			try {
				unlinkSync(lockPath);
			} catch {
				// already cleaned by daemon shutdown handler
			}
			return {
				stopped: true,
				pid: lock.pid,
				message: `Agent Hub daemon (PID ${lock.pid}) stopped cleanly.`,
			};
		}
		await new Promise((r) => setTimeout(r, 100));
	}

	return {
		stopped: false,
		pid: lock.pid,
		message: `Daemon (PID ${lock.pid}) did not exit within ${opts.timeoutMs ?? 4000} ms after SIGTERM.`,
	};
}
