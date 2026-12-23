/** The user's word that a harness may work while nobody watches. Given once for each harness, by a person only. */
import type { DatabaseSync } from 'node:sqlite';
import type { Run } from './run';

export function allowUnattended(db: DatabaseSync, cli: Run['cli']): void {
	db.prepare('INSERT INTO consents (cli) VALUES (?) ON CONFLICT (cli) DO NOTHING').run(cli);
	// The user looked after the account just now, so runs that wait for it are tried at once.
	db.prepare('DELETE FROM obstacles WHERE cli = ?').run(cli);
}

/** Runs that work already go on. The next ones wait. */
export function forbidUnattended(db: DatabaseSync, cli: Run['cli']): void {
	db.prepare('DELETE FROM consents WHERE cli = ?').run(cli);
}

export const isAllowed = (db: DatabaseSync, cli: Run['cli']): boolean =>
	db.prepare('SELECT 1 FROM consents WHERE cli = ?').get(cli) !== undefined;
