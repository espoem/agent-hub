import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { HubStore } from './store';

test('a store waits for another process that has the database locked', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'ahub-open-'));
	const path = join(dir, 'hub.sqlite');
	const other = new Worker(
		`const { DatabaseSync } = require('node:sqlite');
		const { parentPort, workerData } = require('node:worker_threads');
		const db = new DatabaseSync(workerData);
		db.exec('CREATE TABLE t (x); BEGIN EXCLUSIVE');
		parentPort.postMessage('locked');
		setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300);`,
		{ eval: true, workerData: path },
	);
	try {
		await new Promise((resolve) => other.once('message', resolve));
		const store = new HubStore(path);
		assert.equal(store.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
		store.close();
	} finally {
		await other.terminate();
		rmSync(dir, { recursive: true, force: true });
	}
});
