/**
 * Works on all runs of a database: starts them as memory and accounts allow, and picks up those that a dead hub
 * left. Whoever wants a run only writes it down, see `submit.ts`. One process drives a database at a time.
 */
import type { DatabaseSync } from 'node:sqlite';
import { type Host, waitFor } from './admission';
import { isAllowed } from './consent';
import { PREPARED_GIB } from './devvm';
import { type DevvmHome, savedSecrets } from './image';
import { takeLock } from './lock';
import { AGENT_CLIS, type Run, type Wait } from './run';
import { openObstacle, readRun } from './schema';
import { type Place, supervise } from './supervisor';
import { recordError } from './trace';
import { continueRun, prepareNext, removeLeftVms, settingsOf } from './unattended';

export type Limits = {
	/** Memory for all unattended VMs together. With 2 GiB, two runs work at a time. */
	memoryBudgetGiB: number;
	/** Runs of one CLI at a time. */
	maxOpen: Record<Run['cli'], number>;
};

export type Driver = { stop(): void };

type Parts = {
	/** Finds devvm and builds the image. Called when the first run may start, because it can take minutes. */
	openHome: () => Promise<DevvmHome>;
	limits: () => Limits;
	pollMs: number;
	/** Pause after VMs could not be made, and between two looks for missing keys. */
	retryMs: number;
	work: (db: DatabaseSync, home: DevvmHome, id: string) => Promise<Run>;
};

/** For steps that need no VM: a run that waits, or one that is stopped before it had a VM. */
const nowhere = {
	observe: async () => ({
		place: 'absent',
		agent: 'not_started',
		sessionPresent: false,
		exportAvailable: false,
		checkpointDue: false,
		tooSmall: false,
		wait: null,
	}),
} as unknown as Place;

/** Several processes may start one. The first drives, and another takes over when it ends. */
export function startDriver(
	db: DatabaseSync,
	{ openHome, limits, pollMs, retryMs, work = continueRun }: Omit<Parts, 'work'> & Partial<Parts>,
): Driver {
	const file = db.location();
	let release: (() => void) | null = file === null ? () => {} : null;

	/** Runs that this process works on now. */
	const working = new Set<string>();
	let home: DevvmHome | null = null;
	let keys = new Set<string>();
	let keysAt = 0;
	let opening = false;
	let preparing = false;
	let noVmUntil = 0;
	let stopped = false;

	const complain = (error: unknown) => {
		if (!stopped)
			process.stderr.write(`[agent-hub] The queue of unattended runs: ${String(error)}\n`);
	};

	const readKeys = async (from: DevvmHome) => {
		keysAt = Date.now();
		keys = await savedSecrets(from);
	};

	const open = (needed: Run) => {
		if (opening || Date.now() < noVmUntil) return;
		opening = true;
		openHome()
			.then(async (opened) => {
				await removeLeftVms(db, opened);
				await readKeys(opened);
				home = opened;
			})
			.catch((error: unknown) => {
				noVmUntil = Date.now() + retryMs;
				if (!stopped) recordError(db, needed, 'prepare', String(error));
			})
			.catch(complain)
			.finally(() => {
				opening = false;
			});
	};

	const track = (id: string, job: Promise<Run>) => {
		working.add(id);
		job
			.catch((error: unknown) => {
				if (!stopped) recordError(db, readRun(db, id), 'drive', String(error));
			})
			.catch(complain)
			.finally(() => working.delete(id));
	};

	/** Whether the run needs a key that the user has not saved yet. */
	const lacksKey = (from: DevvmHome, id: string): boolean => {
		const { secret } = settingsOf(from, id);
		if (secret === null || keys.has(secret)) return false;
		if (Date.now() - keysAt > retryMs) readKeys(from).catch(complain);
		return true;
	};

	const tick = () => {
		release ??= takeLock(`${file}.driver`);
		if (release === null) return;
		const { memoryBudgetGiB, maxOpen } = limits();
		// A settled run holds its VM until the VM is removed.
		const holding = (
			db
				.prepare(
					'SELECT runs.id, cli, memory_gib AS memoryGiB, settled_at AS settledAt FROM runs JOIN slots ON run_id = runs.id',
				)
				.all() as (Host['open'][number] & { settledAt: string | null })[]
		).filter((o) => o.settledAt === null || working.has(o.id));
		const harness = Object.fromEntries(
			AGENT_CLIS.map((cli) => [
				cli,
				{
					installed: true, // The image holds all of them.
					unattendedAllowed: isAllowed(db, cli),
					maxOpen: maxOpen[cli],
					obstacle: openObstacle(db, cli),
				},
			]),
		) as Host['harness'];
		const budgetGiB = memoryBudgetGiB - (preparing ? PREPARED_GIB : 0);
		/** An older run waits for memory. Smaller ones must not keep taking it away. */
		let queueing = false;
		const ids = db
			.prepare(
				"SELECT id FROM runs WHERE settled_at IS NULL AND (state <> 'needs_input' OR stop IS NOT NULL) ORDER BY created_at, rowid",
			)
			.all() as { id: string }[];
		for (const { id } of ids) {
			if (working.has(id)) continue;
			const run = readRun(db, id);
			// It has a VM, perhaps with work in it. Only the VM can say what comes next.
			if (holding.some((o) => o.id === id)) {
				if (home === null) open(run);
				else track(id, work(db, home, id));
				continue;
			}
			if (run.stop !== null) {
				track(id, supervise(db, nowhere, id));
				continue;
			}
			let wait: Wait | null = waitFor(run, { budgetGiB, open: holding, harness });
			if (wait === null && queueing) wait = 'memory';
			if (wait === 'memory') queueing = true;
			if (wait === null && home === null) open(run);
			if (wait === null && Date.now() < noVmUntil) wait = 'no_vm';
			if (wait === null && home === null) wait = 'preparing';
			if (wait === null && home !== null && lacksKey(home, id)) wait = 'login';
			if (wait === null && home !== null) {
				holding.push({ id, cli: run.cli, memoryGiB: run.memoryGiB, settledAt: null });
				track(
					id,
					work(db, home, id).then((end) => {
						// Back in the queue without an obstacle of its harness: its VM could not be made.
						if (end.state === 'queued' && openObstacle(db, end.cli) === null)
							noVmUntil = Date.now() + retryMs;
						return end;
					}),
				);
			} else
				track(
					id,
					supervise(db, nowhere, id, () => wait),
				);
		}
		// A VM for the next run, made while there is nothing else to do.
		if (home !== null && ids.length === 0 && !preparing && Date.now() >= noVmUntil) {
			preparing = true;
			prepareNext(db, home)
				.catch((error: unknown) => {
					noVmUntil = Date.now() + retryMs;
					complain(error);
				})
				.finally(() => {
					preparing = false;
				});
		}
	};

	const timer = setInterval(() => {
		try {
			tick();
		} catch (error) {
			// The database can be locked for longer than its timeout. The next round tries again.
			complain(error);
		}
	}, pollMs);
	// Whoever waits for a run keeps the process alive, not the queue.
	timer.unref();
	return {
		stop() {
			stopped = true;
			clearInterval(timer);
			release?.();
		},
	};
}
