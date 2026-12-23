/** Decides whether a run may open a VM now. It can only say yes or name what the run waits for, never refuse it. */
import type { Obstacle } from './obstacle';
import type { Run, Wait } from './run';

export type Host = {
	/** Memory the user gives to unattended VMs together. */
	budgetGiB: number;
	/** Runs that hold a VM now. */
	open: Pick<Run, 'id' | 'cli' | 'memoryGiB'>[];
	harness: Record<
		Run['cli'],
		{ installed: boolean; unattendedAllowed: boolean; maxOpen: number; obstacle: Obstacle | null }
	>;
};

export function waitFor(run: Run, host: Host): Wait | null {
	const { installed, unattendedAllowed, maxOpen, obstacle } = host.harness[run.cli];
	const others = host.open.filter((o) => o.id !== run.id);
	// What only a person can solve comes first, so the question is not hidden behind a queue.
	if (!installed) return 'harness_missing';
	if (!unattendedAllowed) return 'consent';
	if (obstacle !== null) return obstacle;
	if (others.filter((o) => o.cli === run.cli).length >= Math.max(1, maxOpen)) return 'harness_busy';
	const used = others.reduce((sum, o) => sum + o.memoryGiB, 0);
	// A run larger than the whole budget still gets its turn, alone.
	if (others.length > 0 && used + run.memoryGiB > host.budgetGiB) return 'memory';
	return null;
}
