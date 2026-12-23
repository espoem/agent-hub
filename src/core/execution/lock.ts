/** Lets one process at a time work on the runs of a database. */
import { DatabaseSync } from 'node:sqlite';

/**
 * Null when another process holds the lock. SQLite takes a file lock for the open transaction, and the system
 * drops it when the process ends in any way. A file with a process id would outlive a crash.
 */
export function takeLock(path: string): (() => void) | null {
	const file = new DatabaseSync(path, { timeout: 0 });
	try {
		file.exec('BEGIN EXCLUSIVE');
	} catch (error) {
		file.close();
		// SQLITE_BUSY. Anything else, such as a folder without write access, is a real error.
		if (((error as { errcode?: number }).errcode ?? 0) % 256 === 5) return null;
		throw error;
	}
	return () => file.close();
}
