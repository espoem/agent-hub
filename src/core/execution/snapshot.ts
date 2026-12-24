/** Carries work between a folder on this computer and the runs, as git commits. */
import { execFile } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	rmSync,
	statSync,
	utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { agentGitEnv } from '../agentGit';
import type { WorkspaceHandle } from '../types';

const exec = promisify(execFile);

async function git(folder: string, args: string[], env = agentGitEnv(folder)): Promise<string> {
	return (await exec('git', ['-C', folder, ...args], { env, maxBuffer: 1 << 26 })).stdout.trim();
}

/** Installed packages that the user shares between worktrees. Git ignores the folder, but not a link to it. */
const linkedDependencies = (top: string): string[] =>
	['node_modules', '.venv'].filter((name) =>
		lstatSync(join(top, name), { throwIfNoEntry: false })?.isSymbolicLink(),
	);

export type Snapshot = {
	commit: string;
	/** The repository that keeps the commits, also after a worktree of it is removed. */
	repo: string;
	/** Where `folder` lies in the repository; empty for its top. */
	inside: string;
};

/**
 * Commits what is in the folder now, with changes that nobody committed, but without files that git ignores.
 * Neither the index nor any branch of the user changes.
 */
export async function snapshot(folder: string): Promise<Snapshot> {
	const top = await git(folder, ['rev-parse', '--show-toplevel']).catch(() => {
		throw new Error(`${folder} is not in a git repository. Run "git init" there first.`);
	});
	const inside = (await git(folder, ['rev-parse', '--show-prefix'])).replace(/\/$/, '');
	const common = await git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const head = await git(top, ['rev-parse', '-q', '--verify', 'HEAD']).catch(() => null);
	const temp = mkdtempSync(join(tmpdir(), 'agent-hub-index-'));
	try {
		const env = { ...agentGitEnv(top), GIT_INDEX_FILE: join(temp, 'index') };
		const index = await git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
		if (existsSync(index)) {
			// It says which files did not change since git last read them, so git need not read them all again.
			const { atime, mtimeMs } = statSync(index);
			copyFileSync(index, env.GIT_INDEX_FILE);
			// Git reads a file again when it is not older than the index. A newer copy would hide such a change.
			utimesSync(env.GIT_INDEX_FILE, atime, Math.floor(mtimeMs / 1000));
		} else if (head !== null) await git(top, ['read-tree', head], env);
		const links = linkedDependencies(top).map((name) => `:(exclude)${name}`);
		await git(top, ['add', '-A', '--', '.', ...links], env);
		const tree = await git(top, ['write-tree'], env);
		const same = head !== null && tree === (await git(top, ['rev-parse', `${head}^{tree}`]));
		const as = ['-c', 'user.name=agent-hub', '-c', 'user.email=agent-hub@localhost'];
		const parent = head === null ? [] : ['-p', head];
		const commit = same
			? head
			: await git(top, [...as, 'commit-tree', ...parent, '-m', 'before the agent', tree]);
		return { commit, repo: common.endsWith('/.git') ? dirname(common) : common, inside };
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

/** Makes the files of a worktree equal to the commit of a run. `before` is what the run started from. */
export async function bring(folder: string, before: string, commit: string): Promise<void> {
	// The index learns first what is there now, so files that the agent removed go away too.
	await git(folder, ['read-tree', '--reset', before]);
	await git(folder, ['read-tree', '--reset', '-u', commit]);
}

/** Saves what is in the folder of a finished task under `ref` in the user's repository. */
export async function keep(
	{ workDir }: Pick<WorkspaceHandle, 'workDir'>,
	ref: string,
): Promise<void> {
	const { commit } = await snapshot(workDir);
	// A worktree shares its refs with the repository.
	await git(workDir, ['update-ref', ref, commit]);
}
