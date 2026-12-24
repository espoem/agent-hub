import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { resolveHubPaths } from '../daemon';
import { CONSENT_DDL, EXECUTION_DDL } from '../execution/schema';
import { debugLog } from '../hubConfig';
import { computeLocalEmbedding } from '../policies';
import { computeEventHash, GENESIS_HASH } from '../security';
import { safeJsonParse } from './json';
import {
	BASE_DDL,
	CHANGE_COUNTERS_DDL,
	COORDINATOR_CONTEXT_V3_DDL,
	GUARD_LEDGER_V4_DDL,
} from './schema';
import type { UnifiedEvent } from '../types';

export function getDefaultDbPath(): string {
	return resolveHubPaths().dbPath;
}

/** The connection, its migrations, transactions and listeners. The other files of this folder add one subject each. */
export abstract class StoreDatabase {
	#db: DatabaseSync | null = null;
	#explicitDbPath: string | null;
	#resolvedDbPath: string | null = null;
	#lastMigrationBackupPath: string | null = null;
	#emitter = new EventEmitter();
	#txDepth = 0;
	#pendingEvents: UnifiedEvent[] = [];
	#stmts = new Map<string, StatementSync>();

	/** Runs once, right after the database was opened and migrated. */
	protected abstract onOpen(): void;

	protected stmt(sql: string): StatementSync {
		let stmt = this.#stmts.get(sql);
		if (!stmt) {
			stmt = this.db.prepare(sql);
			this.#stmts.set(sql, stmt);
		}
		return stmt;
	}

	protected readCoherency(tbl: 'memories' | 'events_mut'): { dataVersion: number; epoch: number } {
		const dvRow = this.stmt('PRAGMA data_version').get() as { data_version?: number } | undefined;
		const epRow = this.stmt('SELECT epoch FROM temp._ahub_mut_epoch WHERE tbl = ?').get(tbl) as
			| { epoch?: number }
			| undefined;
		return {
			dataVersion: Number(dvRow?.data_version ?? 0),
			epoch: Number(epRow?.epoch ?? 0),
		};
	}

	constructor(dbPath?: string) {
		this.#explicitDbPath = dbPath ?? null;
		this.#emitter.setMaxListeners(100);
	}

	get dbPath(): string {
		return this.#resolvedDbPath ?? this.#explicitDbPath ?? getDefaultDbPath();
	}

	get lastMigrationBackupPath(): string | null {
		return this.#lastMigrationBackupPath;
	}

	/**
	 * Executes a synchronous SQLite unit of work atomically using BEGIN IMMEDIATE (outermost)
	 * or SAVEPOINT (nested). Emits event-bus notifications only after the outermost commit
	 * succeeds, preventing rolled-back phantom events.
	 */
	runInTransaction<T>(fn: () => T): T {
		const db = this.db;
		const isOuter = this.#txDepth === 0;
		const spName = `sp_${this.#txDepth}`;
		const pendingMark = this.#pendingEvents.length;

		if (isOuter) {
			db.exec('BEGIN IMMEDIATE');
		} else {
			db.exec(`SAVEPOINT ${spName}`);
		}
		this.#txDepth += 1;

		let result: T;
		try {
			result = fn();
			this.#txDepth -= 1;
			if (isOuter) {
				db.exec('COMMIT');
			} else {
				db.exec(`RELEASE SAVEPOINT ${spName}`);
			}
		} catch (err) {
			this.#txDepth -= 1;
			this.#pendingEvents.length = pendingMark;
			try {
				if (isOuter) {
					db.exec('ROLLBACK');
				} else {
					db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}`);
				}
			} catch {
				// SQLite may already have auto-rolled back on busy/fatal error
			}
			throw err;
		}

		if (isOuter && this.#pendingEvents.length > 0) {
			const toEmit = this.#pendingEvents.splice(0, this.#pendingEvents.length);
			for (const evt of toEmit) {
				this.#emitter.emit('event', evt);
			}
		}

		return result;
	}

	protected publishEvent(event: UnifiedEvent): void {
		if (this.#txDepth > 0) {
			this.#pendingEvents.push(event);
		} else {
			this.#emitter.emit('event', event);
		}
	}

	get db(): DatabaseSync {
		if (this.#db) return this.#db;
		const resolvedPath = this.#explicitDbPath ?? getDefaultDbPath();
		this.#resolvedDbPath = resolvedPath;
		if (resolvedPath !== ':memory:') {
			mkdirSync(dirname(resolvedPath), { recursive: true });
		}
		// From the first statement on: the switch to WAL already needs a lock that another process can hold.
		const db = new DatabaseSync(resolvedPath, { timeout: 5000 });
		db.exec(BASE_DDL);

		// Backwards-compatible column migrations for pre-existing SQLite files
		const ensureColumn = (table: string, col: string, ddl: string) => {
			const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
			if (!cols.some((c) => c.name === col)) {
				db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
			}
		};
		// Two processes can open an old database at once. The second waits here and then sees the new columns.
		db.exec('BEGIN IMMEDIATE');
		ensureColumn('events', 'prev_hash', "prev_hash TEXT NOT NULL DEFAULT ''");
		ensureColumn('events', 'event_hash', "event_hash TEXT NOT NULL DEFAULT ''");
		ensureColumn('events', 'dlp_redactions', 'dlp_redactions INTEGER NOT NULL DEFAULT 0');
		ensureColumn('handoffs', 'compacted', 'compacted INTEGER NOT NULL DEFAULT 0');
		ensureColumn(
			'handoffs',
			'saved_tokens_percent',
			'saved_tokens_percent INTEGER NOT NULL DEFAULT 0',
		);
		ensureColumn('handoffs', 'estimated_tokens', 'estimated_tokens INTEGER NOT NULL DEFAULT 0');
		ensureColumn('memories', 'version', 'version INTEGER NOT NULL DEFAULT 1');
		ensureColumn('memories', 'ttl_seconds', 'ttl_seconds INTEGER');
		ensureColumn('memories', 'expires_at', 'expires_at TEXT');
		ensureColumn('memories', 'bound_files_json', "bound_files_json TEXT NOT NULL DEFAULT '[]'");
		ensureColumn('memories', 'bound_commit', 'bound_commit TEXT');
		ensureColumn('memories', 'stale', 'stale INTEGER NOT NULL DEFAULT 0');
		ensureColumn('memories', 'stale_reason', 'stale_reason TEXT');
		ensureColumn('memories', 'embedding_json', "embedding_json TEXT NOT NULL DEFAULT '[]'");
		db.exec('COMMIT');

		// Backfill SHA-256 hash chain for any legacy events missing hashes
		const unhashed = db
			.prepare("SELECT COUNT(*) AS cnt FROM events WHERE event_hash = '' OR event_hash IS NULL")
			.get() as { cnt?: number };
		if (Number(unhashed?.cnt ?? 0) > 0) {
			const allRows = db.prepare('SELECT * FROM events ORDER BY id ASC').all() as Array<
				Record<string, unknown>
			>;
			let prev = GENESIS_HASH;
			const upd = db.prepare('UPDATE events SET prev_hash = ?, event_hash = ? WHERE id = ?');
			for (const r of allRows) {
				const hash = computeEventHash(prev, {
					timestamp: String(r.timestamp),
					traceId: String(r.trace_id),
					taskId: r.task_id ? String(r.task_id) : null,
					contextId: r.context_id ? String(r.context_id) : null,
					harness: String(r.harness),
					agentId: r.agent_id ? String(r.agent_id) : null,
					eventType: String(r.event_type),
					severity: String(r.severity),
					message: String(r.message),
					metadataJson: String(r.metadata_json ?? '{}'),
				});
				upd.run(prev, hash, Number(r.id));
				prev = hash;
			}
		}

		// Backfill FTS5 index & local embedding vectors for any pre-existing memories
		const memCount = Number(
			(db.prepare('SELECT COUNT(*) AS cnt FROM memories').get() as { cnt?: number })?.cnt ?? 0,
		);
		const ftsCount = Number(
			(db.prepare('SELECT COUNT(*) AS cnt FROM memories_fts').get() as { cnt?: number })?.cnt ?? 0,
		);
		if (memCount > 0 && ftsCount < memCount) {
			db.exec('DELETE FROM memories_fts');
			const allMems = db
				.prepare('SELECT id, title, content, tags_json, embedding_json FROM memories')
				.all() as Array<Record<string, unknown>>;
			const insFts = db.prepare(
				'INSERT INTO memories_fts (memory_id, title, content, tags) VALUES (?, ?, ?, ?)',
			);
			const updEmb = db.prepare('UPDATE memories SET embedding_json = ? WHERE id = ?');
			for (const m of allMems) {
				const tags = safeJsonParse<string[]>(m.tags_json, []);
				const title = String(m.title ?? '');
				const content = String(m.content ?? '');
				insFts.run(String(m.id), title, content, tags.join(' '));
				const existingEmb = String(m.embedding_json ?? '[]');
				if (existingEmb === '[]' || !existingEmb) {
					const emb = computeLocalEmbedding(`${title} ${content} ${tags.join(' ')}`);
					updEmb.run(JSON.stringify(emb), String(m.id));
				}
			}
		}

		const versionAtOpen = Number(
			(db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)
				?.user_version ?? 0,
		);
		this.#migrateLegacyNames(db);
		this.#migrateToCoordinatorContextV3(db);
		this.#migrateToGuardLedgerV4(db, versionAtOpen);
		// The execution core (ADR 0011) and the user's consents (ADR 0013). The new tables stand next to the old
		// ones, so an older build still opens the database.
		this.#migrateTo(5, EXECUTION_DDL, db, versionAtOpen);
		this.#migrateTo(6, CONSENT_DDL, db, versionAtOpen);
		// Connection-local TEMP triggers track same-connection raw SQL mutations without touching sqlite_master or user_version
		db.exec(CHANGE_COUNTERS_DDL);
		this.#db = db;
		this.onOpen();
		return db;
	}

	/** Migrates SQLite storage to user_version = 3 with worker_runs, provenance_ledger, and review_rounds. */
	#migrateToCoordinatorContextV3(db: DatabaseSync): void {
		const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
		const currentVersion = Number(row?.user_version ?? 0);

		if (
			currentVersion > 0
			&& currentVersion < 3
			&& !this.#lastMigrationBackupPath
			&& this.#resolvedDbPath
			&& this.#resolvedDbPath !== ':memory:'
		) {
			const stamp = new Date().toISOString().replace(/[:.]/g, '-');
			const backupPath = `${this.#resolvedDbPath}.pre-v3-${stamp}-${randomUUID().slice(0, 6)}.bak`;
			db.prepare('VACUUM INTO ?').run(backupPath);
			this.#lastMigrationBackupPath = backupPath;
			debugLog('Created pre-v3 SQLite backup: %s', backupPath);
		}

		db.exec('BEGIN IMMEDIATE');
		try {
			db.exec(COORDINATOR_CONTEXT_V3_DDL);
			if (currentVersion < 3) {
				db.exec('PRAGMA user_version = 3');
			}
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
	}

	/**
	 * Migrates SQLite storage to user_version = 4 with the guard ledger tables. The new tables are
	 * STRICT with CHECK constraints; existing tables stay as they are (see ADR 0008). Older code
	 * ignores the two tables, so a v4 database still opens with a v3 build.
	 */
	#migrateToGuardLedgerV4(db: DatabaseSync, versionAtOpen: number): void {
		const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
		const currentVersion = Number(row?.user_version ?? 0);
		if (currentVersion >= 4) return;

		this.#backUpBefore(4, db, versionAtOpen);
		db.exec('BEGIN IMMEDIATE');
		try {
			db.exec(GUARD_LEDGER_V4_DDL);
			db.exec('PRAGMA user_version = 4');
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
	}

	#migrateTo(target: number, ddl: string, db: DatabaseSync, versionAtOpen: number): void {
		const version = () =>
			Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
		if (version() >= target) return;
		this.#backUpBefore(target, db, versionAtOpen);
		db.exec('BEGIN IMMEDIATE');
		try {
			// Another process may have migrated while this one waited for the lock.
			if (version() < target) db.exec(`${ddl}; PRAGMA user_version = ${target}`);
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
	}

	/** Backs up only a database that existed before this open, once per open. */
	#backUpBefore(version: number, db: DatabaseSync, versionAtOpen: number): void {
		if (
			versionAtOpen === 0
			|| this.#lastMigrationBackupPath
			|| !this.#resolvedDbPath
			|| this.#resolvedDbPath === ':memory:'
		) {
			return;
		}
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const backupPath = `${this.#resolvedDbPath}.pre-v${version}-${stamp}-${randomUUID().slice(0, 6)}.bak`;
		db.prepare('VACUUM INTO ?').run(backupPath);
		this.#lastMigrationBackupPath = backupPath;
		debugLog('Created pre-v%d SQLite backup: %s', version, backupPath);
	}

	#hasLegacyNames(db: DatabaseSync): boolean {
		const scalarExists = (sql: string): boolean => Boolean(db.prepare(sql).get());
		if (
			scalarExists("SELECT 1 FROM scheduled_jobs WHERE role IN ('coder', 'council') LIMIT 1")
			|| scalarExists(
				"SELECT 1 FROM finops_budgets WHERE harness IN ('pi-agent', 'github-copilot') LIMIT 1",
			)
			|| scalarExists("SELECT 1 FROM breakers WHERE key IN ('pi-agent', 'github-copilot') LIMIT 1")
			|| scalarExists(
				"SELECT 1 FROM sessions WHERE agent_id IN ('pi-agent', 'github-copilot') LIMIT 1",
			)
			|| scalarExists(
				"SELECT 1 FROM tasks WHERE source_harness IN ('pi-agent', 'github-copilot') OR role IN ('coder', 'council') LIMIT 1",
			)
		) {
			return true;
		}

		const policyRows = db.prepare('SELECT rule_json FROM routing_policies').all() as Array<{
			rule_json: string;
		}>;
		for (const row of policyRows) {
			const parsed = safeJsonParse<Record<string, unknown> | null>(row.rule_json, null);
			if (parsed && (parsed.targetRole === 'coder' || parsed.targetRole === 'council')) {
				return true;
			}
		}

		const peerRows = db.prepare('SELECT roles_json FROM federation_peers').all() as Array<{
			roles_json: string;
		}>;
		for (const row of peerRows) {
			const roles = safeJsonParse<unknown>(row.roles_json, null);
			if (Array.isArray(roles) && roles.some((r) => r === 'coder' || r === 'council')) {
				return true;
			}
		}

		return false;
	}

	/** Idempotent transactional startup migration for legacy role/harness identifiers. */
	#migrateLegacyNames(db: DatabaseSync): void {
		this.#lastMigrationBackupPath = null;
		if (!this.#hasLegacyNames(db)) {
			return;
		}

		if (this.#resolvedDbPath && this.#resolvedDbPath !== ':memory:') {
			const stamp = new Date().toISOString().replace(/[:.]/g, '-');
			const backupPath = `${this.#resolvedDbPath}.pre-canonical-${stamp}-${randomUUID().slice(0, 6)}.bak`;
			db.prepare('VACUUM INTO ?').run(backupPath);
			this.#lastMigrationBackupPath = backupPath;
			debugLog('Created pre-migration SQLite backup: %s', backupPath);
		}

		const roleMap: Record<string, string> = {
			coder: 'implementer',
			council: 'reviewer',
		};
		const harnessMap: Record<string, string> = {
			'pi-agent': 'pi',
			'github-copilot': 'copilot',
		};

		db.exec('BEGIN IMMEDIATE');
		try {
			const policyRows = db.prepare('SELECT id, rule_json FROM routing_policies').all() as Array<{
				id: string;
				rule_json: string;
			}>;
			const updPolicy = db.prepare('UPDATE routing_policies SET rule_json = ? WHERE id = ?');
			for (const row of policyRows) {
				const parsed = safeJsonParse<Record<string, unknown> | null>(row.rule_json, null);
				if (!parsed || typeof parsed.targetRole !== 'string') continue;
				const mapped = roleMap[parsed.targetRole];
				if (mapped) {
					parsed.targetRole = mapped;
					updPolicy.run(JSON.stringify(parsed), row.id);
				}
			}

			const updJob = db.prepare('UPDATE scheduled_jobs SET role = ? WHERE role = ?');
			for (const [legacy, canonical] of Object.entries(roleMap)) {
				updJob.run(canonical, legacy);
			}

			const updBudget = db.prepare(
				'UPDATE finops_budgets SET harness = ? WHERE harness = ? AND NOT EXISTS (SELECT 1 FROM finops_budgets WHERE harness = ?)',
			);
			for (const [legacy, canonical] of Object.entries(harnessMap)) {
				updBudget.run(canonical, legacy, canonical);
			}

			const updBreaker = db.prepare(
				'UPDATE breakers SET key = ? WHERE key = ? AND NOT EXISTS (SELECT 1 FROM breakers WHERE key = ?)',
			);
			for (const [legacy, canonical] of Object.entries(harnessMap)) {
				updBreaker.run(canonical, legacy, canonical);
			}

			const updSession = db.prepare(
				'UPDATE sessions SET agent_id = ? WHERE agent_id = ? AND NOT EXISTS (SELECT 1 FROM sessions s2 WHERE s2.context_id = sessions.context_id AND s2.agent_id = ?)',
			);
			for (const [legacy, canonical] of Object.entries(harnessMap)) {
				updSession.run(canonical, legacy, canonical);
			}

			const updTaskHarness = db.prepare(
				'UPDATE tasks SET source_harness = ? WHERE source_harness = ?',
			);
			for (const [legacy, canonical] of Object.entries(harnessMap)) {
				updTaskHarness.run(canonical, legacy);
			}

			const updTaskRole = db.prepare('UPDATE tasks SET role = ? WHERE role = ?');
			for (const [legacy, canonical] of Object.entries(roleMap)) {
				updTaskRole.run(canonical, legacy);
			}

			const peerRows = db.prepare('SELECT id, roles_json FROM federation_peers').all() as Array<{
				id: string;
				roles_json: string;
			}>;
			const updPeer = db.prepare('UPDATE federation_peers SET roles_json = ? WHERE id = ?');
			for (const row of peerRows) {
				const roles = safeJsonParse<unknown>(row.roles_json, null);
				if (!Array.isArray(roles)) continue;
				let changed = false;
				const mappedRoles = roles.map((r) => {
					if (typeof r === 'string' && roleMap[r]) {
						changed = true;
						return roleMap[r];
					}
					return r;
				});
				if (changed) {
					updPeer.run(JSON.stringify([...new Set(mappedRoles)]), row.id);
				}
			}

			db.exec('PRAGMA user_version = 2');
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
	}

	close(): void {
		this.#stmts.clear();
		if (this.#db) {
			this.#db.close();
			this.#db = null;
		}
	}

	onEvent(listener: (event: UnifiedEvent) => void): () => void {
		const safeListener = (event: UnifiedEvent) => {
			try {
				listener(event);
			} catch {
				// listener failure must never break persistence
			}
		};
		this.#emitter.on('event', safeListener);
		return () => {
			this.#emitter.off('event', safeListener);
		};
	}
}
