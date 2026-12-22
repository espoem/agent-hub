import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { redactSecrets } from './security';
import type { HubStore } from './store';

// Guard Ledger ingest: the guard hooks of every harness append one JSON event per line to
// daily files (YYYY-MM-DD.jsonl). The hub reads them by cursor (file identity + byte offset)
// into guard_events. It only reads the ledger directory; the hooks never depend on the hub.

const LEDGER_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const CHECK_ID = /^(guard|verify|format|stop)\.[a-z][a-z0-9-]*$/;
const HARNESS = /^[a-z][a-z0-9-]{0,39}$/;
const RINGS = new Set(['pre_tool', 'post_edit', 'turn_stop']);
const KNOWN_KEYS = new Set([
	'v',
	'id',
	'ts',
	'harness',
	'ring',
	'check',
	'outcome',
	'latency_ms',
	'summary',
	'session_id',
	'repo',
	'error_sig',
]);
const OUTCOMES = new Set(['blocked', 'escalated', 'observed', 'error', 'passed', 'failed']);
/** Upper bound on bytes read from one file per ingest, so a huge file cannot stall the hub. */
const MAX_READ_BYTES = 8 * 1024 * 1024;

export type GuardOutcome = 'blocked' | 'escalated' | 'observed' | 'error' | 'passed' | 'failed';

export interface GuardEvent {
	id: string;
	ts: number;
	harness: string;
	ring: string;
	check: string;
	outcome: GuardOutcome;
	latencyMs: number;
	/** Ledger schema version the line was written with (1 or 2). */
	schemaVersion: 1 | 2;
	summary: string;
	sessionId?: string;
	repo?: string;
	errorSig?: string;
}

export interface GuardIngestReport {
	dir: string;
	present: boolean;
	files: number;
	lines: number;
	inserted: number;
	duplicates: number;
	invalid: number;
	/** Well-formed JSON objects with a ledger version this hub does not read. */
	unsupported: number;
	resets: number;
	/** Bytes not read yet: a partial last line, or the rest of a file beyond the per-call read cap. */
	pendingBytes: number;
	errors: string[];
}

/** AGENT_HUB_GUARD_LEDGER_DIR, else the guard's default ~/.agents/state/ledger. */
export function resolveGuardLedgerDir(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = (env.AGENT_HUB_GUARD_LEDGER_DIR || '').trim();
	return explicit ? resolve(explicit) : join(homedir(), '.agents', 'state', 'ledger');
}

const optional = (v: unknown) => v === undefined || typeof v === 'string';

/** Ledger schema versions this hub reads. v1 (the first guard release) is a strict subset of v2. */
const SUPPORTED_VERSIONS = new Set([1, 2]);

/** True for a JSON object whose integer `v` is a version this hub does not read (counted apart from invalid lines). */
export function isUnsupportedVersion(line: string): boolean {
	try {
		const raw = JSON.parse(line) as unknown;
		return (
			!!raw
			&& typeof raw === 'object'
			&& !Array.isArray(raw)
			&& Number.isInteger((raw as { v?: unknown }).v)
			&& !SUPPORTED_VERSIONS.has((raw as { v: number }).v)
		);
	} catch {
		return false;
	}
}

/** Validates one ledger line against the guard event schema (v1 or v2); null when it does not fit. */
export function parseGuardEvent(line: string): GuardEvent | null {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return null;
	}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const e = raw as Record<string, unknown>;
	if (
		(e.v !== 1 && e.v !== 2)
		|| typeof e.id !== 'string'
		|| !ULID.test(e.id)
		|| !Number.isSafeInteger(e.ts)
		|| (e.ts as number) < 0
		|| typeof e.harness !== 'string'
		|| !HARNESS.test(e.harness)
		|| typeof e.ring !== 'string'
		|| !RINGS.has(e.ring)
		|| typeof e.check !== 'string'
		|| !CHECK_ID.test(e.check)
		|| typeof e.outcome !== 'string'
		|| !OUTCOMES.has(e.outcome)
		|| typeof e.latency_ms !== 'number'
		|| !(e.latency_ms >= 0)
		|| typeof e.summary !== 'string'
		|| e.summary.length > 300
		|| !optional(e.session_id)
		|| !optional(e.repo)
		|| (typeof e.repo === 'string' && !/^[~/]/.test(e.repo))
		|| Object.keys(e).some((k) => !KNOWN_KEYS.has(k))
		|| !(
			e.error_sig === undefined
			|| (typeof e.error_sig === 'string' && /^[0-9a-f]{16}$/.test(e.error_sig))
		)
	) {
		return null;
	}
	return {
		id: e.id,
		ts: e.ts as number,
		harness: e.harness,
		ring: e.ring,
		check: e.check,
		outcome: e.outcome as GuardOutcome,
		latencyMs: e.latency_ms,
		schemaVersion: e.v as 1 | 2,
		summary: e.summary,
		...(e.session_id !== undefined ? { sessionId: e.session_id as string } : {}),
		...(e.repo !== undefined ? { repo: e.repo as string } : {}),
		...(e.error_sig !== undefined ? { errorSig: e.error_sig as string } : {}),
	};
}

function readAt(fd: number, start: number, end: number): Buffer {
	const buf = Buffer.alloc(end - start);
	let done = 0;
	while (done < buf.length) {
		const n = readSync(fd, buf, done, buf.length - done, start + done);
		if (n === 0) break;
		done += n;
	}
	return buf.subarray(0, done);
}

interface CursorRow {
	identity: string;
	offset: number;
	invalid_lines: number;
	unsupported_lines: number;
	resets: number;
}

/**
 * Reads new complete lines from every daily ledger file into guard_events. Idempotent by event id;
 * a file whose identity changed or that shrank is read again from the start. Invalid lines are
 * counted, never fatal. A missing directory is a normal, empty result.
 */
export function ingestGuardLedger(
	store: HubStore,
	dir = resolveGuardLedgerDir(),
): GuardIngestReport {
	const report: GuardIngestReport = {
		dir,
		present: existsSync(dir),
		files: 0,
		lines: 0,
		inserted: 0,
		duplicates: 0,
		invalid: 0,
		unsupported: 0,
		resets: 0,
		pendingBytes: 0,
		errors: [],
	};
	if (!report.present) return report;
	let names: string[];
	try {
		names = readdirSync(dir)
			.filter((n) => LEDGER_FILE.test(n))
			.toSorted();
	} catch (err) {
		report.errors.push(`cannot list ledger: ${(err as Error).message}`);
		return report;
	}
	const db = store.db;
	const getCursor = db.prepare(
		'SELECT identity, offset, invalid_lines, unsupported_lines, resets FROM guard_ledger_cursors WHERE file = ?',
	);
	const putCursor = db.prepare(
		`INSERT INTO guard_ledger_cursors (file, identity, offset, size, invalid_lines, unsupported_lines, resets, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(file) DO UPDATE SET identity = excluded.identity, offset = excluded.offset, size = excluded.size,
		   invalid_lines = excluded.invalid_lines, unsupported_lines = excluded.unsupported_lines,
		   resets = excluded.resets, updated_at = excluded.updated_at`,
	);
	const insert = db.prepare(
		`INSERT OR IGNORE INTO guard_events (id, ts, harness, ring, check_id, outcome, latency_ms, summary, session_id, repo, error_sig, schema_v, source_file, ingested_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);

	for (const name of names) {
		let fd: number | undefined;
		try {
			// stat and read the same open file, so a rotation in between cannot mix two files
			fd = openSync(join(dir, name), 'r');
			const st = fstatSync(fd);
			if (!st.isFile()) continue;
			report.files += 1;
			const identity = `${st.dev}:${st.ino}`;
			const fileFd = fd;
			const n = {
				lines: 0,
				inserted: 0,
				duplicates: 0,
				invalid: 0,
				unsupported: 0,
				resets: 0,
				pending: 0,
			};
			// the cursor is read and written in one write transaction, so two ingesting processes serialize
			store.runInTransaction(() => {
				const cur = getCursor.get(name) as CursorRow | undefined;
				let offset = cur?.offset ?? 0;
				let invalid = cur?.invalid_lines ?? 0;
				let unsupported = cur?.unsupported_lines ?? 0;
				let resets = cur?.resets ?? 0;
				if (cur && (cur.identity !== identity || st.size < cur.offset)) {
					// rotated or truncated: read the file again from the start; ids keep it idempotent
					offset = 0;
					invalid = 0;
					unsupported = 0;
					resets += 1;
					n.resets = 1;
				}
				let next = offset;
				if (st.size > offset) {
					const chunk = readAt(fileFd, offset, Math.min(st.size, offset + MAX_READ_BYTES));
					const lastNewline = chunk.lastIndexOf(0x0a);
					if (lastNewline < 0 && chunk.length >= MAX_READ_BYTES) {
						// one line longer than the read cap: count it invalid and skip it, so it cannot block the file
						n.lines += 1;
						n.invalid += 1;
						invalid += 1;
						next = offset + chunk.length;
					} else if (lastNewline >= 0) {
						const now = Date.now();
						for (const line of chunk.subarray(0, lastNewline).toString('utf8').split('\n')) {
							if (!line.trim()) continue;
							n.lines += 1;
							const e = parseGuardEvent(line);
							if (!e) {
								if (isUnsupportedVersion(line)) {
									n.unsupported += 1;
									unsupported += 1;
								} else {
									n.invalid += 1;
									invalid += 1;
								}
								continue;
							}
							// the guard redacts before writing; redact again so the hub never stores more than it shows
							const summary = redactSecrets(e.summary).redacted.slice(0, 300);
							const res = insert.run(
								e.id,
								e.ts,
								e.harness,
								e.ring,
								e.check,
								e.outcome,
								e.latencyMs,
								summary,
								e.sessionId ?? null,
								e.repo ?? null,
								e.errorSig ?? null,
								e.schemaVersion,
								name,
								now,
							);
							if (Number(res.changes) > 0) n.inserted += 1;
							else n.duplicates += 1;
						}
						next = offset + lastNewline + 1;
					}
				}
				n.pending = st.size - next;
				if (
					!cur
					|| cur.identity !== identity
					|| cur.offset !== next
					|| cur.invalid_lines !== invalid
					|| cur.unsupported_lines !== unsupported
					|| cur.resets !== resets
				) {
					putCursor.run(name, identity, next, st.size, invalid, unsupported, resets, Date.now());
				}
			});
			report.lines += n.lines;
			report.inserted += n.inserted;
			report.duplicates += n.duplicates;
			report.invalid += n.invalid;
			report.unsupported += n.unsupported;
			report.resets += n.resets;
			report.pendingBytes += n.pending;
		} catch (err) {
			report.errors.push(`${name}: ${(err as Error).message}`);
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}
	return report;
}

export interface GuardSummaryQuery {
	/** Unix ms, inclusive. Defaults to 7 days before `until`. */
	since?: number;
	/** Unix ms, exclusive. Defaults to now. */
	until?: number;
	harness?: string;
	repo?: string;
	check?: string;
}

export interface GuardSummaryRow {
	harness: string;
	repo: string | null;
	check: string;
	blocked: number;
	asked: number;
	observed: number;
	failed: number;
	errors: number;
	lastTs: number;
}

export interface GuardRepeatedError {
	errorSig: string;
	harness: string;
	check: string;
	count: number;
	lastTs: number;
	lastSummary: string;
}

export interface GuardSummary {
	since: number;
	until: number;
	totals: Record<GuardOutcome, number>;
	byHarnessRepoCheck: GuardSummaryRow[];
	repeatedErrors: GuardRepeatedError[];
	byDay: Array<{ day: string; blocked: number; asked: number; failed: number; errors: number }>;
}

const countOutcome = (o: GuardOutcome) => `SUM(CASE WHEN outcome = '${o}' THEN 1 ELSE 0 END)`;

/** Blocks, asks, failed checks and repeated error signatures from guard_events. Read-only. */
export function summarizeGuardEvents(store: HubStore, q: GuardSummaryQuery = {}): GuardSummary {
	const until = q.until ?? Date.now();
	const since = q.since ?? until - 7 * 24 * 60 * 60 * 1000;
	const where = ['ts >= ?', 'ts < ?'];
	const params: Array<string | number> = [since, until];
	for (const [col, v] of [
		['harness', q.harness],
		['repo', q.repo],
		['check_id', q.check],
	] as const) {
		if (v) {
			where.push(`${col} = ?`);
			params.push(v);
		}
	}
	const w = where.join(' AND ');
	const db = store.db;
	const totals: Record<GuardOutcome, number> = {
		blocked: 0,
		escalated: 0,
		observed: 0,
		error: 0,
		passed: 0,
		failed: 0,
	};
	for (const r of db
		.prepare(`SELECT outcome, COUNT(*) AS n FROM guard_events WHERE ${w} GROUP BY outcome`)
		.all(...params) as Array<{ outcome: GuardOutcome; n: number }>) {
		totals[r.outcome] = Number(r.n);
	}
	const byHarnessRepoCheck = (
		db
			.prepare(
				`SELECT harness, repo, check_id, ${countOutcome('blocked')} AS blocked, ${countOutcome('escalated')} AS asked, ${countOutcome('observed')} AS observed,
				   ${countOutcome('failed')} AS failed, ${countOutcome('error')} AS errors, MAX(ts) AS last_ts
				 FROM guard_events WHERE ${w} AND outcome != 'passed'
				 GROUP BY harness, repo, check_id ORDER BY blocked + asked + failed + errors DESC, last_ts DESC LIMIT 100`,
			)
			.all(...params) as Array<Record<string, unknown>>
	).map((r) => ({
		harness: String(r.harness),
		repo: r.repo === null ? null : String(r.repo),
		check: String(r.check_id),
		blocked: Number(r.blocked),
		asked: Number(r.asked),
		observed: Number(r.observed),
		failed: Number(r.failed),
		errors: Number(r.errors),
		lastTs: Number(r.last_ts),
	}));
	const lastSummary = db.prepare(
		`SELECT summary FROM guard_events WHERE ${w} AND error_sig = ? AND harness = ? AND check_id = ?
		 ORDER BY ts DESC, id DESC LIMIT 1`,
	);
	const repeatedErrors = (
		db
			.prepare(
				`SELECT error_sig, harness, check_id, COUNT(*) AS n, MAX(ts) AS last_ts
				 FROM guard_events WHERE ${w} AND error_sig IS NOT NULL
				 GROUP BY error_sig, harness, check_id HAVING COUNT(*) >= 2 ORDER BY n DESC LIMIT 50`,
			)
			.all(...params) as Array<Record<string, unknown>>
	).map((r) => ({
		errorSig: String(r.error_sig),
		harness: String(r.harness),
		check: String(r.check_id),
		count: Number(r.n),
		lastTs: Number(r.last_ts),
		lastSummary: String(
			(
				lastSummary.get(
					...params,
					r.error_sig as string,
					r.harness as string,
					r.check_id as string,
				) as { summary?: string } | undefined
			)?.summary ?? '',
		),
	}));
	const byDay = (
		db
			.prepare(
				`SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS day, ${countOutcome('blocked')} AS blocked, ${countOutcome('escalated')} AS asked,
				   ${countOutcome('failed')} AS failed, ${countOutcome('error')} AS errors
				 FROM guard_events WHERE ${w} GROUP BY day ORDER BY day`,
			)
			.all(...params) as Array<Record<string, unknown>>
	).map((r) => ({
		day: String(r.day),
		blocked: Number(r.blocked),
		asked: Number(r.asked),
		failed: Number(r.failed),
		errors: Number(r.errors),
	}));
	return { since, until, totals, byHarnessRepoCheck, repeatedErrors, byDay };
}

/**
 * What the REST endpoint and the MCP tool return: refresh guard_events from the ledger (the
 * only write, into the hub's own cache table), then summarize the last `days` days.
 */
export function guardLedgerSummary(
	store: HubStore,
	q: { days?: number; harness?: string; repo?: string; check?: string } = {},
	dir = resolveGuardLedgerDir(),
): { ingest: GuardIngestReport; summary: GuardSummary } {
	const ingest = ingestGuardLedger(store, dir);
	const until = Date.now();
	const days = Math.min(90, Math.max(1, Math.trunc(q.days ?? 7)));
	const since = until - days * 24 * 60 * 60 * 1000;
	return {
		ingest,
		summary: summarizeGuardEvents(store, {
			since,
			until,
			harness: q.harness,
			repo: q.repo,
			check: q.check,
		}),
	};
}
