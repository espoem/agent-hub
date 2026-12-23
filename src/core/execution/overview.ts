/** Lists runs for a person or an agent that does not know the id of one yet. */
import type { DatabaseSync } from 'node:sqlite';
import { AGENT_CLIS, type Run } from './run';
import { SANDBOXES } from './schema';

type Unattended = {
	id: string;
	harness: Run['cli'];
	session: string | null;
	state: Run['state'];
	failure: Run['failure'];
	folder: string;
	at: string;
};
type Supervised = {
	id: string;
	harness: (typeof AGENT_CLIS)[number];
	session: string | null;
	sandbox: (typeof SANDBOXES)[number];
	folder: string;
	at: string;
	exitCode: number | null;
	changedSettings: string[];
};

/** The newest runs first. */
export function listRuns(
	db: DatabaseSync,
	limit: number,
): { unattended: Unattended[]; supervised: Supervised[] } {
	const unattended = db
		.prepare(
			`SELECT id, cli AS harness, session_id AS session, state, failure, repo AS folder, created_at AS at
			 FROM runs ORDER BY created_at DESC LIMIT ?`,
		)
		.all(limit) as Unattended[];
	const supervised = db
		.prepare(
			`SELECT id, cli AS harness, session_id AS session, sandbox, project AS folder, started_at AS at,
			   exit_code AS exitCode, coalesce(changed_settings, '[]') AS changedSettings
			 FROM supervised_runs ORDER BY started_at DESC LIMIT ?`,
		)
		.all(limit) as (Omit<Supervised, 'changedSettings'> & { changedSettings: string })[];
	return {
		unattended,
		supervised: supervised.map((run) => ({
			...run,
			changedSettings: JSON.parse(run.changedSettings) as string[],
		})),
	};
}
