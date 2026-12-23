/** Reads the journal of the supervised launcher (`safe-<cli>`) into the hub. The launcher never needs the hub. */
import { existsSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AGENT_CLIS } from './run';
import { SANDBOXES } from './schema';

const common = { v: z.literal(1), runId: z.uuid(), at: z.iso.datetime() };
/** Unknown fields are allowed, so that a newer launcher can add some. */
const EntrySchema = z.discriminatedUnion('event', [
	z.object({
		...common,
		event: z.literal('start'),
		cli: z.enum(AGENT_CLIS),
		sessionId: z.string().min(1).nullable(),
		sandbox: z.enum(SANDBOXES),
		project: z.string().startsWith('/'),
		gitHead: z.string().nullable(),
	}),
	z.object({
		...common,
		event: z.literal('end'),
		exitCode: z.int(),
		changedSettings: z.array(z.string()),
	}),
]);

function parseLine(line: string) {
	try {
		return EntrySchema.safeParse(JSON.parse(line)).data ?? null;
	} catch {
		return null;
	}
}

/** Can be repeated at any time. Returns the number of lines that could not be read. */
export function importJournal(db: DatabaseSync, path: string): number {
	if (!existsSync(path)) return 0;
	const start = db.prepare(
		`INSERT INTO supervised_runs (id, cli, session_id, sandbox, project, git_head, started_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
	);
	const end = db.prepare(
		`UPDATE supervised_runs SET ended_at = ?, exit_code = ?, changed_settings = ?
		 WHERE id = ? AND ended_at IS NULL`,
	);
	let unreadable = 0;
	db.exec('BEGIN IMMEDIATE');
	try {
		// The part after the last line break is a line that the launcher is writing now.
		for (const line of readFileSync(path, 'utf8').split('\n').slice(0, -1)) {
			const entry = parseLine(line);
			if (!entry) unreadable += 1;
			else if (entry.event === 'start')
				start.run(
					entry.runId,
					entry.cli,
					entry.sessionId,
					entry.sandbox,
					entry.project,
					entry.gitHead,
					entry.at,
				);
			else end.run(entry.at, entry.exitCode, JSON.stringify(entry.changedSettings), entry.runId);
		}
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	return unreadable;
}
