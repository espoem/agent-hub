import { type ChildProcess, execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** The agent and everything it starts inherit this variable, which holds the id of the run. */
export const RUN_MARK = 'AGENT_HUB_RUN_MARK';

export interface AgentRun {
	mark: string;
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

function markedPids(output: string, run: AgentRun): number[] {
	return output
		.split('\n')
		.filter((line) => line.includes(`${RUN_MARK}=${run.mark}`))
		.map((line) => Number.parseInt(line, 10));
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
		return (err as { stdout?: string }).stdout ?? '';
	}
}

async function endLeftovers(run: AgentRun): Promise<void> {
	// A process may start another one while the list is read.
	for (let round = 0; round < 5; round++) {
		if (killAll(markedPids(await list(MARKED), run)) === 0) return;
	}
}

const running = new Map<number, AgentRun>();

/**
 * Follows an agent spawned with `detached: true` and `RUN_MARK` in its environment. When it ends, everything
 * it left behind ends too, also in other process groups, which shells of agents create. The same happens when
 * the hub exits. macOS hides the environment of its own programs (sh, sleep), so such a program in another group is not
 * found; only a VM covers that.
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
	for (const run of running.values()) killAll(markedPids(marked, run));
});
