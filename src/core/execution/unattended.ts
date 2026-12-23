/** Starts unattended runs in devvm VMs and picks them up again after the hub stopped. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { DevvmPlace, prepareVm, type Settings, SettingsSchema } from './devvm';
import type { DevvmHome } from './image';
import { isTerminal, type Run, RunSchema } from './run';
import { insertRun, readRun } from './schema';
import { type StepListener, supervise } from './supervisor';

/** Every field is required, so a request never depends on a default. */
export const RequestSchema = z.strictObject({
	taskId: RunSchema.shape.taskId,
	repo: RunSchema.shape.repo,
	cli: RunSchema.shape.cli,
	prompt: RunSchema.shape.prompt,
	model: RunSchema.shape.model,
	effort: RunSchema.shape.effort,
	baseCommit: RunSchema.shape.baseCommit,
	maxAttempts: RunSchema.shape.maxAttempts,
	memoryGiB: RunSchema.shape.memoryGiB,
	settings: SettingsSchema,
});
export type Request = z.infer<typeof RequestSchema>;

const settingsPath = (home: Pick<DevvmHome, 'saves'>, id: string) =>
	join(home.saves, `${id}.settings.json`);

/** Writes the run down. From here on it survives a crash of the hub. */
export function createRun(
	db: DatabaseSync,
	home: Pick<DevvmHome, 'saves'>,
	request: Request,
): string {
	const { settings, ...asked } = RequestSchema.parse(request);
	const id = randomUUID();
	const run: Run = {
		...asked,
		id,
		state: 'queued',
		// agy picks its ids itself, see `reserveSession`.
		sessionId:
			asked.cli === 'agy'
				? null
				: asked.cli === 'opencode'
					? `ses_${id.replaceAll('-', '').slice(0, 26)}`
					: id,
		attempt: 1,
		stop: null,
		savedAttempt: 0,
		exitCode: null,
		outOfMemory: false,
		obstacle: null,
		undecidedBlocks: 0,
		verifiedAttempt: 0,
		verifyPassed: null,
		failure: null,
	};
	mkdirSync(home.saves, { recursive: true, mode: 0o700 });
	writeFileSync(settingsPath(home, id), JSON.stringify(settings), { mode: 0o600 });
	insertRun(db, run);
	return id;
}

/** Starts the name of every slot of this database. Another hub may use the same VM home. */
const ownPrefix = (db: DatabaseSync) =>
	createHash('sha256')
		.update(db.location() ?? '')
		.digest('hex')
		.slice(0, 4);

const newSlot = (db: DatabaseSync) => ownPrefix(db) + randomBytes(3).toString('hex');

function forgetSlot(db: DatabaseSync, home: DevvmHome, id: string): void {
	for (const path of [id, `${id}.run`])
		rmSync(join(home.slots, path), { recursive: true, force: true });
	db.prepare('DELETE FROM slots WHERE id = ?').run(id);
}

/** The slot of the run, else the prepared one, else a new one. */
function claimSlot(db: DatabaseSync, run: string): string {
	const own = db.prepare('SELECT id FROM slots WHERE run_id = ?').get(run);
	if (own) return String(own.id);
	const claimed = db
		.prepare(
			`UPDATE slots SET run_id = ? WHERE id = (SELECT id FROM slots WHERE run_id IS NULL ORDER BY created_at LIMIT 1)
			 RETURNING id`,
		)
		.get(run);
	if (claimed) return String(claimed.id);
	const id = newSlot(db);
	db.prepare('INSERT INTO slots (id, run_id) VALUES (?, ?)').run(id, run);
	return id;
}

export const settingsOf = (home: DevvmHome, id: string): Settings =>
	SettingsSchema.parse(JSON.parse(readFileSync(settingsPath(home, id), 'utf8')));

export const placeOf = (db: DatabaseSync, home: DevvmHome, id: string): DevvmPlace =>
	new DevvmPlace(home, join(home.slots, claimSlot(db, id)), settingsOf(home, id));

/** Works on the run until it is settled or has to wait. Also continues a run that a dead hub left behind. */
export async function continueRun(
	db: DatabaseSync,
	home: DevvmHome,
	id: string,
	onStep?: StepListener,
	limits?: Parameters<typeof supervise>[5],
): Promise<Run> {
	const place = placeOf(db, home, id);
	const run = await supervise(db, place, id, undefined, onStep, limits);
	// A run that waits holds no VM, not even one that is only half made.
	if (!isTerminal(run.state) && run.state !== 'needs_input')
		if ((await place.observe(run)).place !== 'absent') await place.close();
	// The VM is gone, unless it stopped answering and may hold work. Then the row keeps track of it.
	if (run.failure !== 'place_unavailable') forgetSlot(db, home, claimSlot(db, id));
	return run;
}

/** Keeps one VM ready, so that the next run does not wait for a new one. */
export async function prepareNext(db: DatabaseSync, home: DevvmHome): Promise<void> {
	if (db.prepare('SELECT 1 FROM slots WHERE run_id IS NULL').get()) return;
	const id = newSlot(db);
	mkdirSync(join(home.slots, id));
	await prepareVm(home, join(home.slots, id));
	db.prepare('INSERT INTO slots (id) VALUES (?)').run(id);
}

/**
 * Removes VMs that nobody needs, for the start of the hub: those of settled runs and those that a dead hub
 * did not finish making. A VM that stopped answering stays, because it may hold work. VMs of another hub stay too.
 */
export async function removeLeftVms(
	db: DatabaseSync,
	home: DevvmHome,
): Promise<{ removed: string[]; kept: string[] }> {
	const { stdout } = await home.devvm(home.slots, ['ls', '--json']);
	const vms = JSON.parse(stdout).vms as { name: string; folder: string }[];
	const removed: string[] = [];
	const kept: string[] = [];
	const own = join(home.slots, ownPrefix(db));
	for (const { name, folder } of vms) {
		if (!folder.startsWith(own)) continue;
		const slot = db
			.prepare('SELECT id, run_id FROM slots WHERE ? = ? || id')
			.get(folder, `${home.slots}/`);
		const run = slot?.run_id ? readRun(db, String(slot.run_id)) : null;
		// The prepared VM, and VMs of runs that go on.
		if (slot && (run === null || !isTerminal(run.state))) continue;
		if (run?.failure === 'place_unavailable' || !existsSync(folder)) {
			kept.push(name);
			continue;
		}
		await home.devvm(folder, ['rm', '--here', '--force', '--no-export', '--no-clone-check']);
		forgetSlot(db, home, basename(folder));
		removed.push(name);
	}
	return { removed, kept };
}
