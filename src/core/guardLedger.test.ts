import assert from 'node:assert/strict';
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
	guardLedgerSummary,
	ingestGuardLedger,
	parseGuardEvent,
	summarizeGuardEvents,
} from './guardLedger';
import { HubStore } from './store';

// Synthetic events only: fake ULIDs, fake sessions, /work paths. Never real ledger content.
const tempDirs: string[] = [];
const temp = (prefix: string) => {
	const d = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(d);
	return d;
};
afterEach(() => {
	while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const DAY = '2026-01-02';
const T0 = Date.UTC(2026, 0, 2, 10, 0, 0);
let seq = 0;
function ev(over: Record<string, unknown> = {}): Record<string, unknown> {
	seq += 1;
	return {
		v: 2,
		id: `01JAAAAAAAAAAAAAAAAAAA${String(seq).padStart(4, '0')}`,
		ts: T0 + seq,
		harness: 'claude-code',
		ring: 'pre_tool',
		check: 'guard.destructive',
		outcome: 'blocked',
		latency_ms: 1.5,
		summary: 'bash git push --force: force push rewrites shared history',
		session_id: 'session-fixture',
		repo: '~/work/project-a',
		...over,
	};
}
const line = (e: Record<string, unknown>) => `${JSON.stringify(e)}\n`;

function setup() {
	const root = temp('ahub-guard-ledger-');
	const ledger = join(root, 'ledger');
	mkdirSync(ledger);
	const store = new HubStore(join(root, 'hub.sqlite'));
	return { root, ledger, store, file: join(ledger, `${DAY}.jsonl`) };
}
const count = (store: HubStore) =>
	Number((store.db.prepare('SELECT COUNT(*) AS n FROM guard_events').get() as { n: number }).n);

describe('guard ledger ingest', () => {
	it('treats a missing ledger directory as normal and empty', () => {
		const { root, store } = setup();
		const r = ingestGuardLedger(store, join(root, 'absent'));
		assert.equal(r.present, false);
		assert.equal(r.inserted, 0);
		assert.deepEqual(r.errors, []);
	});

	it('reads new complete lines by cursor and is idempotent by event id', () => {
		const { ledger, store, file } = setup();
		writeFileSync(file, line(ev()) + line(ev()) + line(ev()));
		assert.equal(ingestGuardLedger(store, ledger).inserted, 3);
		const again = ingestGuardLedger(store, ledger);
		assert.equal(again.lines, 0, 'the cursor skips lines already read');
		appendFileSync(file, line(ev()));
		assert.equal(ingestGuardLedger(store, ledger).inserted, 1);
		assert.equal(count(store), 4);
	});

	it('leaves a partial last line for the next ingest', () => {
		const { ledger, store, file } = setup();
		const e = line(ev());
		writeFileSync(file, line(ev()) + e.slice(0, 20));
		const r = ingestGuardLedger(store, ledger);
		assert.equal(r.inserted, 1);
		assert.equal(r.pendingBytes, 20);
		appendFileSync(file, e.slice(20));
		assert.equal(ingestGuardLedger(store, ledger).inserted, 1);
		assert.equal(count(store), 2);
	});

	it('ingests v1 lines, which the first guard release wrote, and counts unknown versions apart', () => {
		const { ledger, store, file } = setup();
		writeFileSync(file, line(ev({ v: 1 })) + line(ev({ v: 3 })) + line(ev()));
		const r = ingestGuardLedger(store, ledger);
		assert.deepEqual([r.inserted, r.unsupported, r.invalid], [2, 1, 0]);
		const versions = store.db
			.prepare(
				'SELECT schema_v, COUNT(*) AS n FROM guard_events GROUP BY schema_v ORDER BY schema_v',
			)
			.all() as Array<{ schema_v: number; n: number }>;
		assert.deepEqual(
			versions.map((row) => [row.schema_v, Number(row.n)]),
			[
				[1, 1],
				[2, 1],
			],
		);
		const cur = store.db.prepare('SELECT unsupported_lines FROM guard_ledger_cursors').get() as {
			unsupported_lines: number;
		};
		assert.equal(cur.unsupported_lines, 1);
	});

	it('accepts every event shape the current guard and preflight writers emit', () => {
		// (harness, ring, check, outcome) seen when every writer's test suite ran against a temporary ledger
		const shapes: Array<[string, string, string, string]> = [
			['claude-code', 'pre_tool', 'guard.destructive', 'escalated'],
			['claude-code', 'pre_tool', 'guard.anti-gaming', 'blocked'],
			['claude-code', 'post_edit', 'format.edit', 'passed'],
			['claude-code', 'turn_stop', 'stop.engine', 'error'],
			['claude-code', 'turn_stop', 'stop.review', 'escalated'],
			['claude-code', 'turn_stop', 'stop.verify', 'blocked'],
			['claude-code', 'turn_stop', 'verify.fast', 'failed'],
			['cli', 'pre_tool', 'guard.engine', 'error'],
			['cli', 'turn_stop', 'verify.full', 'passed'],
			['copilot-cli', 'pre_tool', 'guard.protected', 'escalated'],
			['opencode', 'pre_tool', 'guard.destructive', 'blocked'],
			['pi', 'post_edit', 'format.edit', 'failed'],
			['antigravity', 'pre_tool', 'guard.secrets', 'blocked'],
			['antigravity', 'pre_tool', 'guard.unknown-tool', 'observed'],
		];
		const { ledger, store, file } = setup();
		writeFileSync(
			file,
			shapes
				.map(([harness, ring, check, outcome]) =>
					line(
						ev({ harness, ring, check, outcome, error_sig: '0123456789abcdef', repo: '/tmp/repo' }),
					),
				)
				.join(''),
		);
		const r = ingestGuardLedger(store, ledger);
		assert.deepEqual([r.inserted, r.invalid, r.unsupported], [shapes.length, 0, 0]);
	});

	it('counts invalid lines without failing and keeps going', () => {
		const { ledger, store, file } = setup();
		writeFileSync(
			file,
			`not json\n${line(ev({ v: '2' }))}${line(ev({ outcome: 'maybe' }))}${line(ev({ summary: 'x'.repeat(301) }))}${line(ev())}`,
		);
		const r = ingestGuardLedger(store, ledger);
		assert.equal(r.invalid, 4);
		assert.equal(r.inserted, 1);
		const cur = store.db.prepare('SELECT invalid_lines FROM guard_ledger_cursors').get() as {
			invalid_lines: number;
		};
		assert.equal(cur.invalid_lines, 4);
	});

	it('reads a truncated or replaced file again from the start without duplicates', () => {
		const { ledger, store, file } = setup();
		const a = ev();
		const b = ev();
		writeFileSync(file, line(a) + line(b));
		ingestGuardLedger(store, ledger);
		writeFileSync(file, line(a)); // truncated
		const t = ingestGuardLedger(store, ledger);
		assert.equal(t.resets, 1);
		assert.equal(t.duplicates, 1);
		const c = ev();
		writeFileSync(`${file}.new`, line(b) + line(c));
		renameSync(`${file}.new`, file); // rotated: new inode, larger than the old offset
		const r = ingestGuardLedger(store, ledger);
		assert.equal(r.resets, 1);
		assert.equal(r.inserted, 1);
		assert.equal(count(store), 3);
	});

	it('ignores files that are not daily ledgers and never writes to the ledger directory', () => {
		const { ledger, store, file } = setup();
		writeFileSync(join(ledger, 'agy-raw.jsonl'), line(ev()));
		writeFileSync(file, line(ev()));
		// every file name and its content: a cursor file or an append would change it
		const snapshot = () =>
			readdirSync(ledger)
				.toSorted()
				.map((name) => [name, readFileSync(join(ledger, name), 'utf8')]);
		const before = snapshot();
		assert.equal(ingestGuardLedger(store, ledger).files, 1);
		assert.deepEqual(snapshot(), before);
	});

	it('stores summaries redacted', () => {
		const { ledger, store, file } = setup();
		writeFileSync(
			file,
			line(
				ev({ summary: 'bash curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456"' }),
			),
		);
		ingestGuardLedger(store, ledger);
		const { summary } = store.db.prepare('SELECT summary FROM guard_events').get() as {
			summary: string;
		};
		assert.ok(!summary.includes('sk-abcdefghijklmnopqrstuvwxyz123456'), summary);
	});

	it('keeps a reset cursor when the file is truncated to empty, then reads the new content', () => {
		const { ledger, store, file } = setup();
		writeFileSync(file, line(ev()) + line(ev()) + line(ev()));
		ingestGuardLedger(store, ledger);
		writeFileSync(file, ''); // same inode, now empty
		assert.equal(ingestGuardLedger(store, ledger).resets, 1);
		writeFileSync(file, line(ev()) + line(ev()) + line(ev()) + line(ev()));
		const r = ingestGuardLedger(store, ledger);
		assert.equal(r.resets, 0, 'the reset was already stored');
		assert.equal(r.inserted, 4, 'nothing below the old offset is skipped');
	});

	it('skips a line longer than the read cap instead of blocking the file', () => {
		const { ledger, store, file } = setup();
		writeFileSync(file, `${'x'.repeat(9 * 1024 * 1024)}\n${line(ev())}`);
		const first = ingestGuardLedger(store, ledger);
		assert.equal(first.invalid, 1);
		const second = ingestGuardLedger(store, ledger);
		assert.equal(second.invalid, 1, 'the rest of the long line is one more invalid line');
		assert.equal(second.inserted, 1);
		assert.equal(second.pendingBytes, 0);
	});

	it('rejects properties outside the schema, relative repos and unsafe timestamps', () => {
		assert.equal(parseGuardEvent(JSON.stringify(ev({ command: 'rm -rf x' }))), null);
		assert.equal(parseGuardEvent(JSON.stringify(ev({ repo: 'work/project-a' }))), null);
		assert.equal(parseGuardEvent(JSON.stringify(ev({ ts: 1e20 }))), null);
		assert.ok(parseGuardEvent(JSON.stringify(ev({ repo: '/srv/project-c' }))));
	});

	it('validates the schema in code and in the STRICT table', () => {
		assert.equal(parseGuardEvent(JSON.stringify(ev({ error_sig: 'xyz' }))), null);
		assert.ok(parseGuardEvent(JSON.stringify(ev({ error_sig: '0123456789abcdef' }))));
		const { store } = setup();
		assert.throws(() =>
			store.db
				.prepare(
					`INSERT INTO guard_events (id, ts, harness, ring, check_id, outcome, latency_ms, summary, source_file, ingested_at)
					 VALUES ('01JAAAAAAAAAAAAAAAAAAAAAAA', 1, 'cli', 'pre_tool', 'guard.x', 'maybe', 0, '', 'f', 0)`,
				)
				.run(),
		);
		assert.throws(() =>
			store.db
				.prepare(
					`INSERT INTO guard_events (id, ts, harness, ring, check_id, outcome, latency_ms, summary, source_file, ingested_at)
					 VALUES ('01JAAAAAAAAAAAAAAAAAAAAAAB', 'not a number', 'cli', 'pre_tool', 'guard.x', 'blocked', 0, '', 'f', 0)`,
				)
				.run(),
		);
	});
});

describe('guard ledger summary', () => {
	it('groups blocks, asks, failed checks and repeated error signatures, with filters', () => {
		const { ledger, store, file } = setup();
		writeFileSync(
			file,
			[
				ev(),
				ev(),
				ev({ outcome: 'escalated', check: 'guard.destructive' }),
				ev({ harness: 'opencode', repo: '~/work/project-b', check: 'guard.secrets' }),
				ev({ ring: 'turn_stop', check: 'stop.verify', outcome: 'failed' }),
				ev({
					check: 'guard.engine',
					outcome: 'error',
					error_sig: 'aaaaaaaaaaaaaaaa',
					summary: 'first',
				}),
				ev({
					check: 'guard.engine',
					outcome: 'error',
					error_sig: 'aaaaaaaaaaaaaaaa',
					summary: 'latest',
				}),
				ev({ outcome: 'passed', check: 'verify.tests' }),
			]
				.map(line)
				.join(''),
		);
		ingestGuardLedger(store, ledger);
		const s = summarizeGuardEvents(store, { since: T0, until: T0 + 1000 });
		assert.deepEqual(s.totals, {
			blocked: 3,
			escalated: 1,
			observed: 0,
			error: 2,
			passed: 1,
			failed: 1,
		});
		const top = s.byHarnessRepoCheck[0];
		assert.deepEqual(
			[top.harness, top.repo, top.check, top.blocked, top.asked],
			['claude-code', '~/work/project-a', 'guard.destructive', 2, 1],
		);
		assert.ok(
			!s.byHarnessRepoCheck.some((r) => r.check === 'verify.tests'),
			'passed checks are not listed',
		);
		assert.deepEqual(
			s.repeatedErrors.map((r) => [r.errorSig, r.count, r.lastSummary]),
			[['aaaaaaaaaaaaaaaa', 2, 'latest']],
		);
		assert.deepEqual(s.byDay, [{ day: DAY, blocked: 3, asked: 1, failed: 1, errors: 2 }]);
		const b = summarizeGuardEvents(store, {
			since: T0,
			until: T0 + 1000,
			repo: '~/work/project-b',
		});
		assert.deepEqual([b.totals.blocked, b.byHarnessRepoCheck.length], [1, 1]);
		assert.equal(
			summarizeGuardEvents(store, { since: T0 + 1000, until: T0 + 2000 }).byHarnessRepoCheck.length,
			0,
		);
	});

	it('takes the latest summary of a repeated error from the same harness and check', () => {
		const { ledger, store, file } = setup();
		const sig = 'bbbbbbbbbbbbbbbb';
		writeFileSync(
			file,
			[
				ev({ check: 'guard.engine', outcome: 'error', error_sig: sig, summary: 'claude old' }),
				ev({ check: 'guard.engine', outcome: 'error', error_sig: sig, summary: 'claude new' }),
				ev({
					harness: 'opencode',
					check: 'guard.engine',
					outcome: 'error',
					error_sig: sig,
					summary: 'opencode',
				}),
			]
				.map(line)
				.join(''),
		);
		ingestGuardLedger(store, ledger);
		const s = summarizeGuardEvents(store, { since: T0, until: T0 + 100_000 });
		assert.deepEqual(
			s.repeatedErrors.map((r) => [r.harness, r.lastSummary]),
			[['claude-code', 'claude new']],
		);
	});

	it('refreshes from the ledger before summarizing', () => {
		const { ledger, store, file } = setup();
		writeFileSync(file, line(ev({ ts: Date.now() - 1000 })));
		const r = guardLedgerSummary(store, { days: 1 }, ledger);
		assert.equal(r.ingest.inserted, 1);
		assert.equal(r.summary.totals.blocked, 1);
	});
});

describe('v4 migration', () => {
	it('upgrades a v3 database in one transaction with a backup, keeping rows and the event hash chain', () => {
		const root = temp('ahub-v4-');
		const dbPath = join(root, 'hub.sqlite');
		const v3 = new HubStore(dbPath);
		for (const table of [
			'steps',
			'saves',
			'approvals',
			'slots',
			'obstacles',
			'consents',
			'supervised_runs',
			'runs',
		]) {
			v3.db.exec(`DROP TABLE ${table}`);
		}
		v3.db.exec('DROP TABLE guard_events; DROP TABLE guard_ledger_cursors; PRAGMA user_version = 3');
		v3.appendEvent({ harness: 'ui', eventType: 'fixture', message: 'one' });
		v3.appendEvent({ harness: 'ui', eventType: 'fixture', message: 'two' });
		const before = Number(
			(v3.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n,
		);
		v3.db.close();

		const s = new HubStore(dbPath);
		assert.equal(
			(s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
			6,
		);
		const backup = s.lastMigrationBackupPath;
		assert.ok(backup?.includes('.pre-v4-') && existsSync(backup), 'a .pre-v4 backup exists');
		assert.equal(
			Number((s.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n),
			before,
		);
		assert.equal(s.verifyEventChain().valid, true);
		const strict = s.db
			.prepare(
				"SELECT name FROM pragma_table_list WHERE strict = 1 AND name LIKE 'guard_%' ORDER BY name",
			)
			.all() as Array<{ name: string }>;
		assert.deepEqual(
			strict.map((r) => r.name),
			['guard_events', 'guard_ledger_cursors'],
		);

		// restore: the backup is the untouched v3 database
		const old = new DatabaseSync(backup!, { readOnly: true });
		assert.equal(
			(old.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
			3,
		);
		assert.equal(
			old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'guard_events'").get(),
			undefined,
		);
		old.close();
	});

	it('reopens a database without another backup or a version change', () => {
		const root = temp('ahub-v4-reopen-');
		const dbPath = join(root, 'hub.sqlite');
		new HubStore(dbPath).db.close();
		const s = new HubStore(dbPath);
		assert.equal(
			(s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
			6,
		);
		assert.equal(s.lastMigrationBackupPath, null);
	});

	it('creates a fresh database at the newest version without a backup', () => {
		const root = temp('ahub-v4-fresh-');
		const s = new HubStore(join(root, 'hub.sqlite'));
		assert.equal(
			(s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
			6,
		);
		assert.equal(s.lastMigrationBackupPath, null);
	});
});
