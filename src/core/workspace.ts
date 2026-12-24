/** Folders that tasks work with: which ones are allowed, a worktree per task, and the changes in it. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import picomatch from 'picomatch';
import { agentGitEnv } from './agentGit';
import {
	normalizeGlob,
	normalizeRelPath,
	parsePatchTouchedFiles,
	validateOwnsGlob,
} from './laneCheck';
import type { WorkspaceHandle } from './types';

const WS_ROOT = join(tmpdir(), 'agent-hub-ws');

interface SyncResult {
	ok: boolean;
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

/** A git worktree of the project at its last commit. The runs of the task bring their changes into it. */
export function prepareWorkspace(targetDir: string): WorkspaceHandle {
	const gitRoot = getGitRoot(resolve(targetDir));
	if (!gitRoot) throw new Error(`${resolve(targetDir)} is not in a git repository.`);
	mkdirSync(WS_ROOT, { recursive: true });
	const workDir = mkdtempSync(join(WS_ROOT, 'ws-'));
	const add = runSync(
		'git',
		['worktree', 'add', '--detach', workDir, 'HEAD'],
		gitRoot,
		undefined,
		agentGitEnv(gitRoot),
	);
	if (!add.ok) throw new Error(`Failed to create git worktree: ${add.stderr.trim()}`);
	const base = runSync('git', ['rev-parse', 'HEAD'], workDir);
	return {
		workDir: realpathSync(workDir),
		repoDir: gitRoot,
		mode: 'worktree',
		isGit: true,
		baseCommit: base.ok ? base.stdout.trim() : null,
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
	const env = agentGitEnv(ws.workDir);
	const git = (...args: string[]) =>
		runSync('git', ['-c', 'core.quotepath=false', ...args], ws.workDir, undefined, env);
	const diffArgs = ['diff', '--no-ext-diff', '--no-textconv'];
	git('add', '-N', '.');
	const diffRes = git(...diffArgs, '--binary', baseRef);
	const namesRes = git(...diffArgs, '--no-renames', '--name-only', '-z', baseRef);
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
	].toSorted();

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
