import { type ChildProcess, execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** The agent and everything it starts inherit this variable, which holds the id of the run. */
export const RUN_MARK = 'AGENT_HUB_RUN_MARK';

export interface AgentRun {
	mark: string;
	/** The folder that belongs to this run alone. Without one, only the mark tells its processes apart. */
	workspace?: string;
}

export interface SupervisedAgent {
	signal(signal: NodeJS.Signals): void;
	/** Settles when no process of the run is left. */
	ended: Promise<void>;
}

const MAX_OUTPUT = 256 * 1024 * 1024;
const MARKED: [string, string[]] =
	process.platform === 'darwin'
		? ['ps', ['-axEww', '-o', 'pid=,command=']]
		: ['ps', ['axeww', '-o', 'pid=,command=']];
// macOS hides the environment of its own programs (sh, sleep) from ps, so those are found by their folder.
const FOLDERS: [string, string[]] = [
	'lsof',
	['-w', '-a', '-u', String(process.getuid?.() ?? ''), '-d', 'cwd', '-FpRn'],
];

function markedPids(output: string, run: AgentRun): number[] {
	return output
		.split('\n')
		.filter((line) => line.includes(`${RUN_MARK}=${run.mark}`))
		.map((line) => Number.parseInt(line, 10));
}

/**
 * Orphans in the workspace and what they started. A terminal or an editor that the user opened there has a
 * living parent elsewhere, so it is left alone.
 */
export function orphansInWorkspace(output: string, workspace: string): number[] {
	const parents = new Map<number, number>();
	let pid = 0;
	let parent = 0;
	for (const line of output.split('\n')) {
		if (line.startsWith('p')) pid = Number(line.slice(1));
		else if (line.startsWith('R')) parent = Number(line.slice(1));
		else if (line === `n${workspace}` || line.startsWith(`n${workspace}/`))
			parents.set(pid, parent);
	}
	const isOrphan = (p: number): boolean => {
		const above = parents.get(p);
		return above !== undefined && (above === 1 || isOrphan(above));
	};
	return [...parents.keys()].filter(isOrphan);
}

function kill(target: number, signal: NodeJS.Signals): void {
	try {
		process.kill(target, signal);
	} catch {
		// already ended
	}
}

function killAll(pids: number[]): number {
	const others = pids.filter((pid) => pid > 1 && pid !== process.pid);
	for (const pid of others) kill(pid, 'SIGKILL');
	return others.length;
}

async function list([cmd, args]: [string, string[]]): Promise<string> {
	try {
		return (await execFileAsync(cmd, args, { maxBuffer: MAX_OUTPUT })).stdout;
	} catch (err) {
		// lsof exits with 1 when it could not read some process, and still prints the others
		return (err as { stdout?: string }).stdout ?? '';
	}
}

async function endLeftovers(run: AgentRun): Promise<void> {
	// A process may start another one while the list is read.
	for (let round = 0; round < 5; round++) {
		const [marked, folders] = await Promise.all([
			list(MARKED),
			run.workspace && process.platform === 'darwin' ? list(FOLDERS) : '',
		]);
		const found = [
			...markedPids(marked, run),
			...(run.workspace ? orphansInWorkspace(folders, run.workspace) : []),
		];
		if (killAll(found) === 0) return;
	}
}

const running = new Map<number, AgentRun>();

/**
 * Follows an agent spawned with `detached: true` and `RUN_MARK` in its environment. When it ends, everything
 * it left behind ends too, also in other process groups, which shells of agents create. The same happens when
 * the hub exits. On macOS a system program that also left the workspace is not found; only a VM covers that.
 */
export function superviseAgent(child: ChildProcess, run: AgentRun): SupervisedAgent {
	const leader = child.pid;
	if (leader === undefined) return { signal: () => {}, ended: Promise.resolve() };
	running.set(leader, run);
	const ended = new Promise<void>((resolve) => {
		child.once('exit', () => {
			kill(-leader, 'SIGKILL');
			void endLeftovers(run).then(() => {
				running.delete(leader);
				resolve();
			});
		});
	});
	return { signal: (signal) => kill(-leader, signal), ended };
}

process.on('exit', () => {
	if (running.size === 0) return;
	for (const leader of running.keys()) kill(-leader, 'SIGKILL');
	const sync = { encoding: 'utf8', maxBuffer: MAX_OUTPUT } as const;
	const marked = spawnSync(...MARKED, sync).stdout ?? '';
	const folders = process.platform === 'darwin' ? (spawnSync(...FOLDERS, sync).stdout ?? '') : '';
	for (const run of running.values()) {
		killAll(markedPids(marked, run));
		if (run.workspace) killAll(orphansInWorkspace(folders, run.workspace));
	}
});
