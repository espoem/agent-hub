import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { debuglog } from 'node:util';
import { resolveHubPaths } from './daemon';
import {
	compactHandoffContext,
	estimateTokens,
	evaluateBudgetStatus,
	type FinOpsBudgetRecord,
	type FinOpsBudgetStatus,
} from './finops';
import {
	computeLocalEmbedding,
	cosineSimilarity,
	DEFAULT_ROUTING_POLICIES,
	type TelemetrySample,
} from './policies';
import { parseUnifiedDiffHunks } from './patchReview';
import { computeNextCronRun } from './scheduler';
import {
	computeEventHash,
	GENESIS_HASH,
	redactSecrets,
	redactUnknownObject,
	verifyHashChainRecords,
	type ChainVerificationReport,
} from './security';
import { normalizeSandboxConfig } from './sandbox';
import type {
	BreakerCheck,
	BreakerRecord,
	ChatTurn,
	CheckpointRecord,
	CheckpointReplayResult,
	ContextMode,
	CreateReviewRoundInput,
	DagRunRecord,
	EventSeverity,
	ExecutionRoute,
	FederationPeerHealth,
	FederationPeerRecord,
	HandoffCapsule,
	HarnessId,
	HubConfig,
	HybridMemoryResult,
	MemoryEntry,
	MemoryKind,
	MemoryScope,
	ModelTier,
	ProvenanceLedgerRecord,
	QuotaCheck,
	QuotaConfig,
	RecordProvenanceInput,
	RecordWorkerRunInput,
	ReviewRoundJurorScore,
	ReviewRoundPattern,
	ReviewRoundRecord,
	ReviewRoundStatus,
	RoutingPolicyRule,
	RuntimeCatalogModelEntry,
	RuntimeCatalogSnapshot,
	RuntimeId,
	SandboxRuntimeConfig,
	ScheduledJobRecord,
	SessionState,
	ShadowBenchmarkResult,
	TaskInspectOptions,
	TaskInspectResult,
	TaskListItem,
	TaskRecord,
	TaskState,
	TelemetrySummaryRow,
	TosCoordinationMode,
	EffortLevel,
	UnifiedEvent,
	UpdateReviewRoundInput,
	WorkerRunRecord,
	WorkerRunStatus,
} from './types';

export function getDefaultConfigPath(): string {
	return resolveHubPaths().configPath;
}

export function getDefaultDbPath(): string {
	return resolveHubPaths().dbPath;
}

export interface RuntimeContext {
	depth: number;
	selfAgent: string;
	debug: boolean;
}

export function getRuntimeContext(): RuntimeContext {
	return {
		depth: Number(process.env.AGENT_HUB_DEPTH ?? '0') || 0,
		selfAgent: process.env.AGENT_HUB_SELF || '',
		debug: process.env.AGENT_HUB_DEBUG === '1',
	};
}

// Built-in Node.js stderr debug logger (NODE_DEBUG=agent-hub); never touches stdout (MCP/ACP stdio safe)
export const debugLog = debuglog('agent-hub');

export function loadConfig(configPath: string = getDefaultConfigPath()): HubConfig {
	const raw: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error(`Neplatná konfigurace agentů v "${configPath}": očekáván JSON objekt.`);
	}
	const rawObj = raw as Record<string, unknown>;
	if ('roles' in rawObj || 'agents' in rawObj) {
		throw new Error(
			`Neplatná konfigurace agentů v "${configPath}": legacy klíče "roles"/"agents" již nejsou podporovány, použijte "roleProfiles" a "backends".`,
		);
	}
	if (
		!rawObj.roleProfiles
		|| typeof rawObj.roleProfiles !== 'object'
		|| Array.isArray(rawObj.roleProfiles)
	) {
		throw new Error(
			`Neplatná konfigurace agentů v "${configPath}": chybí nebo je neplatný objekt "roleProfiles".`,
		);
	}
	if (!rawObj.backends || typeof rawObj.backends !== 'object' || Array.isArray(rawObj.backends)) {
		throw new Error(
			`Neplatná konfigurace agentů v "${configPath}": chybí nebo je neplatný objekt "backends".`,
		);
	}
	const parsed = rawObj as Partial<HubConfig>;
	const roleProfiles = parsed.roleProfiles as HubConfig['roleProfiles'];
	const backends = parsed.backends as HubConfig['backends'];
	return {
		defaults: {
			timeoutMs: 180_000,
			failureThreshold: 2,
			baseCooldownMs: 60_000,
			maxCooldownMs: 900_000,
			maxDepth: 5,
			defaultRole: Object.keys(roleProfiles)[0] ?? 'scout',
			maxHistoryMessages: 24,
			sandbox: 'auto',
			autoHandoffOnFallback: true,
			preHandoffThreshold: 0.85,
			dlpEnabled: true,
			scoutCacheTtlSec: 1800,
			...parsed.defaults,
		},
		roleProfiles,
		backends,
	};
}

export interface AppendEventInput {
	traceId?: string;
	taskId?: string | null;
	contextId?: string | null;
	harness: HarnessId;
	agentId?: string | null;
	eventType: string;
	severity?: EventSeverity;
	message: string;
	durationMs?: number | null;
	metadata?: Record<string, unknown>;
	extraDlpRedactions?: number;
}

export interface AddMemoryInput {
	scope?: MemoryScope;
	kind?: MemoryKind;
	contextId?: string | null;
	sourceHarness: HarnessId;
	sourceAgent?: string | null;
	title: string;
	content: string;
	tags?: string[];
	pinned?: boolean;
	confidence?: number;
	ttlSeconds?: number | null;
	boundFiles?: string[];
	boundCommit?: string | null;
}

export class HubStore {
	#db: DatabaseSync | null = null;
	#explicitDbPath: string | null;
	#resolvedDbPath: string | null = null;
	#lastMigrationBackupPath: string | null = null;
	#emitter = new EventEmitter();
	#txDepth = 0;
	#pendingEvents: UnifiedEvent[] = [];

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

	#publishEvent(event: UnifiedEvent): void {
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
		const db = new DatabaseSync(resolvedPath);
		db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS breakers (
        key TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0,
        trips INTEGER NOT NULL DEFAULT 0,
        open_until INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT,
        role TEXT,
        strategy TEXT,
        agent_id TEXT NOT NULL,
        model TEXT,
        status TEXT NOT NULL,
        ttft_ms INTEGER,
        duration_ms INTEGER NOT NULL,
        hops INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_telemetry_agent_time ON telemetry(agent_id, created_at);

      CREATE TABLE IF NOT EXISTS sessions (
        context_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        native_session_id TEXT,
        last_harness TEXT,
        history_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (context_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL,
        state TEXT NOT NULL,
        role TEXT,
        source_harness TEXT NOT NULL DEFAULT 'ui',
        handled_by TEXT,
        output_text TEXT NOT NULL DEFAULT '',
        diff_text TEXT NOT NULL DEFAULT '',
        status_text TEXT NOT NULL DEFAULT '',
        pending_json TEXT,
        history_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_context_state ON tasks(context_id, state);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        task_id TEXT,
        context_id TEXT,
        harness TEXT NOT NULL,
        agent_id TEXT,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        message TEXT NOT NULL,
        duration_ms INTEGER,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        prev_hash TEXT NOT NULL DEFAULT '',
        event_hash TEXT NOT NULL DEFAULT '',
        dlp_redactions INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_events_time ON events(id DESC);
      CREATE INDEX IF NOT EXISTS idx_events_context ON events(context_id);
      CREATE INDEX IF NOT EXISTS idx_events_harness ON events(harness);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'project',
        kind TEXT NOT NULL DEFAULT 'fact',
        context_id TEXT,
        source_harness TEXT NOT NULL,
        source_agent TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        confidence REAL NOT NULL DEFAULT 0.9,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_context ON memories(context_id);

      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL,
        from_harness TEXT NOT NULL,
        to_harness TEXT NOT NULL,
        reason TEXT NOT NULL,
        summary TEXT NOT NULL,
        memory_count INTEGER NOT NULL DEFAULT 0,
        recent_turns INTEGER NOT NULL DEFAULT 0,
        prompt_envelope TEXT NOT NULL,
        compacted INTEGER NOT NULL DEFAULT 0,
        saved_tokens_percent INTEGER NOT NULL DEFAULT 0,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_handoffs_context ON handoffs(context_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS finops_budgets (
        harness TEXT PRIMARY KEY,
        daily_limit_usd REAL NOT NULL DEFAULT 5.0,
        weekly_limit_usd REAL NOT NULL DEFAULT 25.0,
        soft_warn_ratio REAL NOT NULL DEFAULT 0.8,
        hard_fallback_to_free INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scout_cache (
        cache_key TEXT PRIMARY KEY,
        repo_hash TEXT NOT NULL,
        prompt_norm TEXT NOT NULL,
        response_text TEXT NOT NULL,
        handled_by TEXT NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scout_cache_expires ON scout_cache(expires_at);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        title,
        content,
        tags,
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL,
        source_harness TEXT NOT NULL,
        event_cursor_id INTEGER NOT NULL DEFAULT 0,
        memory_snapshot_json TEXT NOT NULL DEFAULT '[]',
        git_patch TEXT NOT NULL DEFAULT '',
        changed_files_json TEXT NOT NULL DEFAULT '[]',
        git_head TEXT,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_checkpoints_context ON checkpoints(context_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS routing_policies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        rule_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        cron_expr TEXT,
        git_hook TEXT,
        role TEXT NOT NULL,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        last_run_at TEXT,
        next_run_at TEXT,
        last_status TEXT NOT NULL DEFAULT 'idle',
        last_output TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS benchmarks (
        id TEXT PRIMARY KEY,
        prompt TEXT NOT NULL,
        context_id TEXT NOT NULL,
        isolate INTEGER NOT NULL DEFAULT 0,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_benchmarks_time ON benchmarks(created_at DESC);

      CREATE TABLE IF NOT EXISTS sandbox_config (
        id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hub_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dag_runs (
        id TEXT PRIMARY KEY,
        objective TEXT NOT NULL,
        context_id TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dag_runs_time ON dag_runs(created_at DESC);

      CREATE TABLE IF NOT EXISTS federation_peers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        roles_json TEXT NOT NULL DEFAULT '[]',
        auth_mode TEXT NOT NULL DEFAULT 'none',
        auth_env_var TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        timeout_ms INTEGER NOT NULL DEFAULT 12000,
        last_health_status TEXT NOT NULL DEFAULT 'unknown',
        last_latency_ms INTEGER,
        last_agent_card_name TEXT,
        last_checked_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runtime_catalog_cache (
        runtime_id TEXT PRIMARY KEY,
        models_json TEXT NOT NULL,
        entries_json TEXT NOT NULL DEFAULT '[]',
        fetched_at TEXT NOT NULL,
        ttl_ms INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'cli'
      );
    `);

		// Backwards-compatible column migrations for pre-existing SQLite files
		const ensureColumn = (table: string, col: string, ddl: string) => {
			const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
			if (!cols.some((c) => c.name === col)) {
				db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
			}
		};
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

		this.#migrateLegacyNames(db);
		this.#migrateToCoordinatorContextV3(db);
		this.#db = db;
		this.recoverStaleRunningWorkerRuns();
		this.pruneWorkerRuns();
		this.seedDefaultBudgetsIfEmpty();
		this.seedDefaultPoliciesIfEmpty();
		this.seedDefaultScheduledJobsIfEmpty();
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
			db.exec(`
        CREATE TABLE IF NOT EXISTS worker_runs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          dag_run_id TEXT,
          parent_run_id TEXT,
          context_id TEXT NOT NULL,
          role TEXT,
          agent_id TEXT NOT NULL,
          route TEXT NOT NULL DEFAULT 'ephemeral',
          context_mode TEXT NOT NULL DEFAULT 'minimal_handoff',
          depth INTEGER NOT NULL DEFAULT 0,
          hop INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          prompt TEXT NOT NULL DEFAULT '',
          stdout TEXT NOT NULL DEFAULT '',
          stderr TEXT NOT NULL DEFAULT '',
          stdout_truncated INTEGER NOT NULL DEFAULT 0,
          stderr_truncated INTEGER NOT NULL DEFAULT 0,
          dlp_redactions INTEGER NOT NULL DEFAULT 0,
          tool_summaries_json TEXT NOT NULL DEFAULT '[]',
          exit_code INTEGER,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          artifact_paths_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_worker_runs_task ON worker_runs(task_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_worker_runs_dag ON worker_runs(dag_run_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_worker_runs_context ON worker_runs(context_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_worker_runs_parent ON worker_runs(parent_run_id);

        CREATE TABLE IF NOT EXISTS provenance_ledger (
          id TEXT PRIMARY KEY,
          worker_run_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          dag_run_id TEXT,
          artifact_ref TEXT,
          model TEXT NOT NULL,
          family TEXT NOT NULL,
          tier TEXT NOT NULL,
          effort TEXT NOT NULL,
          runtime TEXT NOT NULL,
          harness TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          hop INTEGER NOT NULL DEFAULT 0,
          fallback_chain_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_provenance_run ON provenance_ledger(worker_run_id);
        CREATE INDEX IF NOT EXISTS idx_provenance_task ON provenance_ledger(task_id);
        CREATE INDEX IF NOT EXISTS idx_provenance_dag ON provenance_ledger(dag_run_id);

        CREATE TABLE IF NOT EXISTS review_rounds (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          dag_run_id TEXT,
          round_index INTEGER NOT NULL,
          pattern TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'in_progress',
          anonymization_map_json TEXT NOT NULL DEFAULT '{}',
          juror_scores_json TEXT NOT NULL DEFAULT '[]',
          evidence_json TEXT NOT NULL DEFAULT '[]',
          unresolved_disagreement INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_review_rounds_task ON review_rounds(task_id, round_index);
        CREATE INDEX IF NOT EXISTS idx_review_rounds_status ON review_rounds(status);
      `);
			if (currentVersion < 3) {
				db.exec('PRAGMA user_version = 3');
			}
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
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

	// --- Unified Event Log (with IDEA-05 DLP Guard & IDEA-20 SHA-256 Hash-Chain) ---

	appendEvent(input: AppendEventInput): UnifiedEvent {
		return this.runInTransaction(() => {
			const timestamp = new Date().toISOString();
			const traceId = input.traceId || randomUUID().slice(0, 12);
			const severity: EventSeverity = input.severity ?? 'info';

			const msgDlp = redactSecrets(input.message);
			const metaDlp = redactUnknownObject(input.metadata ?? {});
			const dlpRedactions =
				msgDlp.totalRedacted + metaDlp.totalRedacted + (input.extraDlpRedactions ?? 0);
			const safeMessage = msgDlp.redacted;
			const safeMetadata: Record<string, unknown> =
				msgDlp.totalRedacted + metaDlp.totalRedacted > 0
					? {
							...metaDlp.redacted,
							dlpRedactedRules: [
								...new Set([...msgDlp.matches.map((m) => m.rule), ...metaDlp.rules]),
							],
						}
					: metaDlp.redacted;
			const metadataJson = JSON.stringify(safeMetadata);

			const lastRow = this.db
				.prepare('SELECT event_hash FROM events ORDER BY id DESC LIMIT 1')
				.get() as { event_hash?: string } | undefined;
			const prevHash = lastRow?.event_hash || GENESIS_HASH;
			const eventHash = computeEventHash(prevHash, {
				timestamp,
				traceId,
				taskId: input.taskId ?? null,
				contextId: input.contextId ?? null,
				harness: input.harness,
				agentId: input.agentId ?? null,
				eventType: input.eventType,
				severity,
				message: safeMessage,
				metadataJson,
			});

			const res = this.db
				.prepare(`
          INSERT INTO events (timestamp, trace_id, task_id, context_id, harness, agent_id, event_type, severity, message, duration_ms, metadata_json, prev_hash, event_hash, dlp_redactions)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
				.run(
					timestamp,
					traceId,
					input.taskId ?? null,
					input.contextId ?? null,
					input.harness,
					input.agentId ?? null,
					input.eventType,
					severity,
					safeMessage,
					input.durationMs != null ? Math.round(input.durationMs) : null,
					metadataJson,
					prevHash,
					eventHash,
					dlpRedactions,
				);

			const event: UnifiedEvent = {
				id: Number(res.lastInsertRowid),
				timestamp,
				traceId,
				taskId: input.taskId ?? null,
				contextId: input.contextId ?? null,
				harness: input.harness,
				agentId: input.agentId ?? null,
				eventType: input.eventType,
				severity,
				message: safeMessage,
				durationMs: input.durationMs != null ? Math.round(input.durationMs) : null,
				metadata: safeMetadata,
				prevHash,
				eventHash,
				dlpRedactions,
			};

			this.#publishEvent(event);
			return event;
		});
	}

	verifyEventChain(): ChainVerificationReport {
		const rows = this.db.prepare('SELECT * FROM events ORDER BY id ASC').all() as Array<
			Record<string, unknown>
		>;
		return verifyHashChainRecords(
			rows.map((r) => ({
				id: Number(r.id),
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
				prevHash: String(r.prev_hash ?? ''),
				eventHash: String(r.event_hash ?? ''),
			})),
		);
	}

	getDlpSummary(): { totalRedactedSecrets: number; eventsWithRedactions: number } {
		const row = this.db
			.prepare(
				'SELECT COALESCE(SUM(dlp_redactions), 0) AS total, SUM(CASE WHEN dlp_redactions > 0 THEN 1 ELSE 0 END) AS evt_cnt FROM events',
			)
			.get() as { total?: number; evt_cnt?: number } | undefined;
		return {
			totalRedactedSecrets: Number(row?.total ?? 0),
			eventsWithRedactions: Number(row?.evt_cnt ?? 0),
		};
	}

	queryEvents(
		opts: {
			limit?: number;
			harness?: string;
			severity?: string;
			contextId?: string;
			search?: string;
		} = {},
	): UnifiedEvent[] {
		const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
		const where: string[] = [];
		const params: (string | number)[] = [];

		if (opts.harness && opts.harness !== 'all') {
			where.push('harness = ?');
			params.push(opts.harness);
		}
		if (opts.severity && opts.severity !== 'all') {
			where.push('severity = ?');
			params.push(opts.severity);
		}
		if (opts.contextId) {
			where.push('context_id = ?');
			params.push(opts.contextId);
		}
		if (opts.search?.trim()) {
			const q = `%${opts.search.trim()}%`;
			where.push(
				"(message LIKE ? OR event_type LIKE ? OR COALESCE(agent_id, '') LIKE ? OR COALESCE(context_id, '') LIKE ?)",
			);
			params.push(q, q, q, q);
		}

		const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
		params.push(limit);

		const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			id: Number(r.id),
			timestamp: String(r.timestamp),
			traceId: String(r.trace_id),
			taskId: r.task_id ? String(r.task_id) : null,
			contextId: r.context_id ? String(r.context_id) : null,
			harness: String(r.harness) as HarnessId,
			agentId: r.agent_id ? String(r.agent_id) : null,
			eventType: String(r.event_type),
			severity: String(r.severity) as EventSeverity,
			message: String(r.message),
			durationMs: r.duration_ms != null ? Number(r.duration_ms) : null,
			metadata: safeJsonParse<Record<string, unknown>>(r.metadata_json, {}),
			prevHash: String(r.prev_hash ?? ''),
			eventHash: String(r.event_hash ?? ''),
			dlpRedactions: Number(r.dlp_redactions ?? 0),
		}));
	}

	// --- Unified Memory (with IDEA-05 DLP Guard & IDEA-27 Batch Import) ---

	addMemory(input: AddMemoryInput): MemoryEntry & { dlpRedactedCount?: number } {
		return this.runInTransaction(() => {
			const nowMs = Date.now();
			const now = new Date(nowMs).toISOString();
			const id = `mem_${randomUUID().slice(0, 10)}`;
			const scope: MemoryScope = input.scope ?? 'project';
			const kind: MemoryKind = input.kind ?? 'fact';
			const tags = Array.isArray(input.tags) ? input.tags.map((t) => t.trim()).filter(Boolean) : [];
			const pinned = Boolean(input.pinned);
			const confidence =
				typeof input.confidence === 'number' ? Math.min(1, Math.max(0, input.confidence)) : 0.9;
			const ttlSeconds =
				typeof input.ttlSeconds === 'number' && input.ttlSeconds > 0
					? Math.round(input.ttlSeconds)
					: null;
			const expiresAt = ttlSeconds ? new Date(nowMs + ttlSeconds * 1000).toISOString() : null;
			const boundFiles = Array.isArray(input.boundFiles)
				? [...new Set(input.boundFiles.map((f) => f.trim()).filter(Boolean))]
				: [];
			const boundCommit =
				input.boundCommit !== undefined
					? input.boundCommit
					: boundFiles.length > 0
						? getGitHeadShort(process.cwd())
						: null;

			const titleDlp = redactSecrets(input.title.trim());
			const contentDlp = redactSecrets(input.content.trim());
			const dlpRedactedCount = titleDlp.totalRedacted + contentDlp.totalRedacted;
			const embedding = computeLocalEmbedding(
				`${titleDlp.redacted} ${contentDlp.redacted} ${tags.join(' ')}`,
			);

			this.db
				.prepare(`
          INSERT INTO memories (
            id, scope, kind, context_id, source_harness, source_agent, title, content,
            tags_json, pinned, confidence, version, ttl_seconds, expires_at,
            bound_files_json, bound_commit, stale, stale_reason, embedding_json,
            created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
				.run(
					id,
					scope,
					kind,
					input.contextId ?? null,
					input.sourceHarness,
					input.sourceAgent ?? null,
					titleDlp.redacted,
					contentDlp.redacted,
					JSON.stringify(tags),
					pinned ? 1 : 0,
					confidence,
					1,
					ttlSeconds,
					expiresAt,
					JSON.stringify(boundFiles),
					boundCommit,
					0,
					null,
					JSON.stringify(embedding),
					now,
					now,
				);

			this.db
				.prepare('INSERT INTO memories_fts (memory_id, title, content, tags) VALUES (?, ?, ?, ?)')
				.run(id, titleDlp.redacted, contentDlp.redacted, tags.join(' '));

			const entry: MemoryEntry & { dlpRedactedCount?: number } = {
				id,
				scope,
				kind,
				contextId: input.contextId ?? null,
				sourceHarness: input.sourceHarness,
				sourceAgent: input.sourceAgent ?? null,
				title: titleDlp.redacted,
				content: contentDlp.redacted,
				tags,
				pinned,
				confidence,
				version: 1,
				ttlSeconds,
				expiresAt,
				boundFiles,
				boundCommit,
				stale: false,
				staleReason: null,
				createdAt: now,
				updatedAt: now,
				dlpRedactedCount,
			};

			this.appendEvent({
				contextId: entry.contextId,
				harness: entry.sourceHarness,
				agentId: entry.sourceAgent,
				eventType: dlpRedactedCount > 0 ? 'dlp.memory_redacted' : 'memory.write',
				severity: dlpRedactedCount > 0 ? 'warn' : 'info',
				message:
					dlpRedactedCount > 0
						? `DLP guard redigoval ${dlpRedactedCount} tajemství při zápisu paměti: ${entry.title}`
						: `Uloženo do jednotné paměti (${entry.scope}/${entry.kind}): ${entry.title}`,
				metadata: {
					memoryId: entry.id,
					tags: entry.tags,
					dlpRedactedCount,
					rules: [...titleDlp.matches, ...contentDlp.matches].map((m) => m.rule),
				},
				extraDlpRedactions: dlpRedactedCount,
			});

			return entry;
		});
	}

	importMemoriesBatch(entries: MemoryEntry[]): { imported: number; skippedDuplicates: number } {
		return this.runInTransaction(() => {
			const existing = this.queryMemories({ limit: 200 });
			const sigs = new Set(existing.map((m) => `${m.scope}|${m.title}|${m.content}`));
			let imported = 0;
			let skippedDuplicates = 0;

			for (const item of entries) {
				const safeTitle = redactSecrets(String(item.title ?? '').trim()).redacted;
				const safeContent = redactSecrets(String(item.content ?? '').trim()).redacted;
				if (!safeTitle || !safeContent) continue;
				const scope = item.scope ?? 'project';
				const sig = `${scope}|${safeTitle}|${safeContent}`;
				if (sigs.has(sig)) {
					skippedDuplicates += 1;
					continue;
				}
				sigs.add(sig);
				this.addMemory({
					scope,
					kind: item.kind ?? 'fact',
					contextId: item.contextId ?? null,
					sourceHarness: item.sourceHarness ?? 'ui',
					sourceAgent: item.sourceAgent ?? null,
					title: safeTitle,
					content: safeContent,
					tags: Array.isArray(item.tags) ? item.tags : [],
					pinned: Boolean(item.pinned),
					confidence: typeof item.confidence === 'number' ? item.confidence : 0.9,
					ttlSeconds: item.ttlSeconds ?? null,
					boundFiles: Array.isArray(item.boundFiles) ? item.boundFiles : [],
					boundCommit: item.boundCommit ?? null,
				});
				imported += 1;
			}

			this.appendEvent({
				harness: 'ui',
				eventType: 'memory.bundle_imported',
				severity: 'success',
				message: `Importován šifrovaný .ahub balíček: ${imported} nových záznamů (${skippedDuplicates} duplicit přeskočeno).`,
				metadata: { imported, skippedDuplicates },
			});

			return { imported, skippedDuplicates };
		});
	}

	#hydrateMemory(r: Record<string, unknown>): MemoryEntry {
		return {
			id: String(r.id),
			scope: String(r.scope) as MemoryScope,
			kind: String(r.kind) as MemoryKind,
			contextId: r.context_id ? String(r.context_id) : null,
			sourceHarness: String(r.source_harness) as HarnessId,
			sourceAgent: r.source_agent ? String(r.source_agent) : null,
			title: String(r.title),
			content: String(r.content),
			tags: safeJsonParse<string[]>(r.tags_json, []),
			pinned: Number(r.pinned) === 1,
			confidence: Number(r.confidence),
			version: Number(r.version ?? 1),
			ttlSeconds: r.ttl_seconds != null ? Number(r.ttl_seconds) : null,
			expiresAt: r.expires_at ? String(r.expires_at) : null,
			boundFiles: safeJsonParse<string[]>(r.bound_files_json, []),
			boundCommit: r.bound_commit ? String(r.bound_commit) : null,
			stale: Number(r.stale ?? 0) === 1,
			staleReason: r.stale_reason ? String(r.stale_reason) : null,
			createdAt: String(r.created_at),
			updatedAt: String(r.updated_at),
		};
	}

	queryMemories(
		opts: {
			scope?: string;
			kind?: string;
			contextId?: string;
			search?: string;
			limit?: number;
		} = {},
	): MemoryEntry[] {
		const limit = Math.min(Math.max(opts.limit ?? 80, 1), 200);
		const where: string[] = [];
		const params: (string | number)[] = [];

		if (opts.scope && opts.scope !== 'all') {
			where.push('scope = ?');
			params.push(opts.scope);
		}
		if (opts.kind && opts.kind !== 'all') {
			where.push('kind = ?');
			params.push(opts.kind);
		}
		if (opts.contextId) {
			where.push("(context_id = ? OR scope = 'global' OR scope = 'project')");
			params.push(opts.contextId);
		}
		if (opts.search?.trim()) {
			const q = `%${opts.search.trim()}%`;
			where.push('(title LIKE ? OR content LIKE ? OR tags_json LIKE ?)');
			params.push(q, q, q);
		}

		const sql = `SELECT * FROM memories ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY pinned DESC, updated_at DESC LIMIT ?`;
		params.push(limit);

		const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
		return rows.map((r) => this.#hydrateMemory(r));
	}

	/**
	 * IDEA-03: Hybrid FTS5 (BM25) + Local Vector Cosine Similarity search over unified memory.
	 */
	hybridSearchMemories(
		query: string,
		opts: { scope?: string; contextId?: string; limit?: number } = {},
	): HybridMemoryResult[] {
		const trimmed = query.trim();
		const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
		if (!trimmed) {
			return this.queryMemories({ scope: opts.scope, contextId: opts.contextId, limit }).map(
				(entry) => ({
					entry,
					bm25Score: 0,
					vectorScore: 0,
					hybridScore: entry.pinned ? 1 : 0.5,
				}),
			);
		}

		// Sanitize FTS5 terms (quote each token + prefix match to prevent FTS5 syntax injection)
		const tokens = trimmed
			.split(/\s+/)
			.map((t) => t.replace(/[^a-zA-Z0-9\u00C0-\u024F_-]/g, ''))
			.filter((t) => t.length >= 2)
			.slice(0, 12);

		const bm25Scores = new Map<string, number>();
		if (tokens.length > 0) {
			const ftsExpr = tokens.map((t) => `"${t}"*`).join(' OR ');
			try {
				const ftsRows = this.db
					.prepare(
						'SELECT memory_id, bm25(memories_fts, 0.0, 4.0, 2.0, 1.5) AS rank FROM memories_fts WHERE memories_fts MATCH ? LIMIT 100',
					)
					.all(ftsExpr) as Array<{ memory_id: string; rank: number }>;
				for (const r of ftsRows) {
					// SQLite bm25 returns negative values (more negative = stronger match),
					// and can be 0 on tiny corpora (N <= 2 where ln((N-n+0.5)/(n+0.5)) == 0).
					const raw = Math.abs(Number(r.rank ?? 0));
					const normalized = raw > 0 ? 0.35 + 0.65 * (raw / (1 + raw)) : 0.5;
					bm25Scores.set(String(r.memory_id), Math.round(normalized * 1000) / 1000);
				}
			} catch {
				// fallback gracefully to vector scoring only
			}
		}

		const where: string[] = [];
		const params: (string | number)[] = [];
		if (opts.scope && opts.scope !== 'all') {
			where.push('scope = ?');
			params.push(opts.scope);
		}
		if (opts.contextId) {
			where.push("(context_id = ? OR scope = 'global' OR scope = 'project')");
			params.push(opts.contextId);
		}

		const allRows = this.db
			.prepare(`SELECT * FROM memories ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`)
			.all(...params) as Array<Record<string, unknown>>;

		const queryVec = computeLocalEmbedding(trimmed);
		const results: HybridMemoryResult[] = [];

		for (const r of allRows) {
			const entry = this.#hydrateMemory(r);
			const emb = safeJsonParse<number[]>(r.embedding_json, []);
			const vec =
				emb.length > 0
					? emb
					: computeLocalEmbedding(`${entry.title} ${entry.content} ${entry.tags.join(' ')}`);
			const bm25Score = bm25Scores.get(entry.id) ?? 0;
			const vectorScore = Math.round(cosineSimilarity(queryVec, vec) * 1000) / 1000;
			const hybridScore = Math.round((bm25Score * 0.6 + vectorScore * 0.4) * 1000) / 1000;
			if (bm25Score > 0 || vectorScore >= 0.08) {
				results.push({ entry, bm25Score, vectorScore, hybridScore });
			}
		}

		return results
			.toSorted((a, b) => {
				if (b.hybridScore !== a.hybridScore) return b.hybridScore - a.hybridScore;
				return Number(b.entry.pinned) - Number(a.entry.pinned);
			})
			.slice(0, limit);
	}

	/**
	 * IDEA-18: Explicit memory staleness sweep (TTL expiration + git diff changes on bound files).
	 */
	detectStaleMemories(
		repoDir: string = process.cwd(),
		nowMs: number = Date.now(),
	): { checked: number; newlyStale: number; staleIds: string[] } {
		const all = this.queryMemories({ limit: 200 });
		let newlyStale = 0;
		const staleIds: string[] = [];

		const upd = this.db.prepare(
			'UPDATE memories SET stale = 1, stale_reason = ?, updated_at = ? WHERE id = ?',
		);
		const nowIso = new Date(nowMs).toISOString();

		for (const mem of all) {
			let reason: string | null = null;
			if (mem.expiresAt && Date.parse(mem.expiresAt) <= nowMs) {
				reason = `Vypršelo TTL (${mem.expiresAt.slice(0, 16)}).`;
			} else if (mem.boundFiles.length > 0) {
				const missing = mem.boundFiles.filter((f) => !existsSync(resolve(repoDir, f)));
				if (missing.length > 0) {
					reason = `Navázané soubory již neexistují: ${missing.join(', ')}`;
				} else if (mem.boundCommit) {
					const changedSince = getChangedFilesSinceCommit(repoDir, mem.boundCommit);
					const hit = mem.boundFiles.filter((f) => changedSince.has(f));
					if (hit.length > 0) {
						reason = `Navázané soubory se změnily od commitu ${mem.boundCommit}: ${hit.join(', ')}`;
					}
				}
			}

			if (reason) {
				staleIds.push(mem.id);
				if (!mem.stale || mem.staleReason !== reason) {
					upd.run(reason, nowIso, mem.id);
					newlyStale += 1;
					this.appendEvent({
						contextId: mem.contextId,
						harness: 'ui',
						eventType: 'memory.stale_detected',
						severity: 'warn',
						message: `Paměť "${mem.title}" označena jako zastaralá: ${reason}`,
						metadata: { memoryId: mem.id, version: mem.version, reason },
					});
				}
			}
		}

		return { checked: all.length, newlyStale, staleIds };
	}

	/**
	 * IDEA-18: Revalidates a memory entry, bumps its explicit version, refreshes TTL & bound commit.
	 */
	revalidateMemory(
		id: string,
		opts: { content?: string; ttlSeconds?: number | null; repoDir?: string } = {},
	): MemoryEntry | null {
		return this.runInTransaction(() => {
			const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as
				| Record<string, unknown>
				| undefined;
			if (!row) return null;
			const prev = this.#hydrateMemory(row);
			const nowMs = Date.now();
			const now = new Date(nowMs).toISOString();
			const nextVersion = prev.version + 1;
			const nextContent = opts.content?.trim()
				? redactSecrets(opts.content.trim()).redacted
				: prev.content;
			const nextTtl = opts.ttlSeconds !== undefined ? opts.ttlSeconds : prev.ttlSeconds;
			const nextExpiresAt =
				nextTtl && nextTtl > 0 ? new Date(nowMs + nextTtl * 1000).toISOString() : null;
			const nextCommit =
				prev.boundFiles.length > 0
					? (getGitHeadShort(opts.repoDir ?? process.cwd()) ?? prev.boundCommit)
					: prev.boundCommit;
			const embedding = computeLocalEmbedding(
				`${prev.title} ${nextContent} ${prev.tags.join(' ')}`,
			);

			this.db
				.prepare(`
          UPDATE memories
          SET content = ?, version = ?, ttl_seconds = ?, expires_at = ?,
              bound_commit = ?, stale = 0, stale_reason = NULL,
              embedding_json = ?, updated_at = ?
          WHERE id = ?
        `)
				.run(
					nextContent,
					nextVersion,
					nextTtl,
					nextExpiresAt,
					nextCommit,
					JSON.stringify(embedding),
					now,
					id,
				);

			this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
			this.db
				.prepare('INSERT INTO memories_fts (memory_id, title, content, tags) VALUES (?, ?, ?, ?)')
				.run(id, prev.title, nextContent, prev.tags.join(' '));

			this.appendEvent({
				contextId: prev.contextId,
				harness: 'ui',
				eventType: 'memory.revalidated',
				severity: 'success',
				message: `Paměť "${prev.title}" revalidována na verzi v${nextVersion}.`,
				metadata: { memoryId: id, version: nextVersion },
			});

			const refreshed = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as
				| Record<string, unknown>
				| undefined;
			return refreshed ? this.#hydrateMemory(refreshed) : null;
		});
	}

	togglePinMemory(id: string): MemoryEntry | null {
		return this.runInTransaction(() => {
			const row = this.db.prepare('SELECT pinned FROM memories WHERE id = ?').get(id) as
				| { pinned: number }
				| undefined;
			if (!row) return null;
			const nextPinned = row.pinned === 1 ? 0 : 1;
			this.db
				.prepare('UPDATE memories SET pinned = ?, updated_at = ? WHERE id = ?')
				.run(nextPinned, new Date().toISOString(), id);
			const updatedRow = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as
				| Record<string, unknown>
				| undefined;
			return updatedRow ? this.#hydrateMemory(updatedRow) : null;
		});
	}

	deleteMemory(id: string): boolean {
		return this.runInTransaction(() => {
			const res = this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
			this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
			return Number(res.changes) > 0;
		});
	}

	// --- Cross-Harness Handoff Capsules (with IDEA-05 DLP & IDEA-06 Semantic Compaction) ---

	createHandoffCapsule(input: {
		contextId: string;
		fromHarness: HarnessId;
		toHarness: HarnessId;
		reason: string;
		note?: string;
		compact?: boolean;
	}): HandoffCapsule {
		const memories = this.queryMemories({ contextId: input.contextId, limit: 8 });
		const turns = this.getUnifiedContextHistory(input.contextId, 8);
		const createdAt = new Date().toISOString();
		const id = `hof_${randomUUID().slice(0, 10)}`;

		const safeReason = redactSecrets(input.reason).redacted;
		const safeNote = input.note ? redactSecrets(input.note).redacted : undefined;

		const memLines = memories.map(
			(m) => `- [${m.scope}/${m.kind}${m.pinned ? '/pinned' : ''}] ${m.title}: ${m.content}`,
		);
		const turnLines = turns.map(
			(t) =>
				`- (${t.role}${t.harness ? `@${t.harness}` : ''}): ${redactSecrets(t.content).redacted.slice(0, 260)}`,
		);

		const rawEnvelope = [
			'=== AGENT HUB CROSS-HARNESS HANDOFF CAPSULE ===',
			`Context ID: ${input.contextId}`,
			`Source Harness: ${input.fromHarness} -> Target Harness: ${input.toHarness}`,
			`Reason: ${safeReason}`,
			safeNote ? `Operator Note: ${safeNote}` : '',
			'',
			'--- Shared Unified Memory ---',
			memLines.length > 0 ? memLines.join('\n') : '(žádné paměťové záznamy)',
			'',
			'--- Recent Cross-Harness Conversation Turns ---',
			turnLines.length > 0 ? turnLines.join('\n') : '(nové vlákno)',
			'=== END HANDOFF CAPSULE ===',
		]
			.filter((l) => l !== '')
			.join('\n');

		const wantCompact = input.compact !== false;
		let promptEnvelope = redactSecrets(rawEnvelope).redacted;
		let compacted = false;
		let savedTokensPercent = 0;
		let estimatedTokens = estimateTokens(promptEnvelope);

		if (wantCompact) {
			const comp = compactHandoffContext({
				contextId: input.contextId,
				fromHarness: input.fromHarness,
				toHarness: input.toHarness,
				reason: safeReason,
				note: safeNote,
				memories,
				turns,
				rawEnvelope,
			});
			promptEnvelope = redactSecrets(comp.compactedEnvelope).redacted;
			compacted = true;
			savedTokensPercent = comp.savedPercent;
			estimatedTokens = comp.estimatedCompactedTokens;
		}

		const summary = [
			`Přenos kontextu "${input.contextId}" z harnessu ${input.fromHarness} -> ${input.toHarness}.`,
			`Důvod: ${safeReason}.`,
			safeNote ? `Poznámka: ${safeNote}` : '',
			`Přibaleno ${memories.length} záznamů z paměti a ${turns.length} kroků (${compacted ? `komprese -${savedTokensPercent} %, ~${estimatedTokens} tokenů` : `~${estimatedTokens} tokenů`}).`,
		]
			.filter(Boolean)
			.join(' ');

		this.db
			.prepare(`
        INSERT INTO handoffs (id, context_id, from_harness, to_harness, reason, summary, memory_count, recent_turns, prompt_envelope, compacted, saved_tokens_percent, estimated_tokens, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
			.run(
				id,
				input.contextId,
				input.fromHarness,
				input.toHarness,
				safeReason,
				summary,
				memories.length,
				turns.length,
				promptEnvelope,
				compacted ? 1 : 0,
				savedTokensPercent,
				estimatedTokens,
				createdAt,
			);

		this.appendEvent({
			contextId: input.contextId,
			harness: input.toHarness,
			eventType: 'harness.handoff',
			severity: 'warn',
			message: `Handoff ${input.fromHarness} -> ${input.toHarness} (${safeReason}${compacted ? ` · komprese -${savedTokensPercent} %` : ''})`,
			metadata: {
				handoffId: id,
				fromHarness: input.fromHarness,
				toHarness: input.toHarness,
				memoryCount: memories.length,
				recentTurns: turns.length,
				compacted,
				savedTokensPercent,
				estimatedTokens,
			},
		});

		return {
			id,
			contextId: input.contextId,
			fromHarness: input.fromHarness,
			toHarness: input.toHarness,
			reason: safeReason,
			summary,
			memoryCount: memories.length,
			recentTurns: turns.length,
			promptEnvelope,
			compacted,
			savedTokensPercent,
			estimatedTokens,
			createdAt,
		};
	}

	listHandoffs(limit = 20): HandoffCapsule[] {
		const rows = this.db
			.prepare('SELECT * FROM handoffs ORDER BY created_at DESC LIMIT ?')
			.all(limit) as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			id: String(r.id),
			contextId: String(r.context_id),
			fromHarness: String(r.from_harness) as HarnessId,
			toHarness: String(r.to_harness) as HarnessId,
			reason: String(r.reason),
			summary: String(r.summary),
			memoryCount: Number(r.memory_count),
			recentTurns: Number(r.recent_turns),
			promptEnvelope: String(r.prompt_envelope),
			compacted: Number(r.compacted ?? 0) === 1,
			savedTokensPercent: Number(r.saved_tokens_percent ?? 0),
			estimatedTokens: Number(
				r.estimated_tokens ?? estimateTokens(String(r.prompt_envelope ?? '')),
			),
			createdAt: String(r.created_at),
		}));
	}

	// --- IDEA-10: FinOps Budgets & Cost Caps ---

	seedDefaultBudgetsIfEmpty(): void {
		const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM finops_budgets').get() as
			| { cnt?: number }
			| undefined;
		if (Number(row?.cnt ?? 0) > 0) return;

		const now = new Date().toISOString();
		const defaults: Array<[HarnessId, number, number, number, number]> = [
			['claude-code', 6.0, 30.0, 0.8, 1],
			['antigravity', 4.0, 20.0, 0.8, 1],
			['opencode', 3.5, 18.0, 0.8, 1],
			['pi', 2.5, 12.0, 0.8, 1],
			['copilot', 3.0, 15.0, 0.8, 1],
			['openrouter', 1.0, 5.0, 0.8, 1],
			['local-llm', 0.0, 0.0, 0.8, 1],
		];
		const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO finops_budgets (harness, daily_limit_usd, weekly_limit_usd, soft_warn_ratio, hard_fallback_to_free, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
		for (const [harness, daily, weekly, warn, hard] of defaults) {
			stmt.run(harness, daily, weekly, warn, hard, now);
		}
	}

	listBudgets(): FinOpsBudgetRecord[] {
		const rows = this.db
			.prepare('SELECT * FROM finops_budgets ORDER BY harness ASC')
			.all() as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			harness: String(r.harness) as HarnessId,
			dailyLimitUsd: Number(r.daily_limit_usd),
			weeklyLimitUsd: Number(r.weekly_limit_usd),
			softWarnRatio: Number(r.soft_warn_ratio),
			hardFallbackToFree: Number(r.hard_fallback_to_free) === 1,
			updatedAt: String(r.updated_at),
		}));
	}

	upsertBudget(input: {
		harness: HarnessId;
		dailyLimitUsd: number;
		weeklyLimitUsd: number;
		softWarnRatio?: number;
		hardFallbackToFree?: boolean;
	}): FinOpsBudgetRecord {
		const now = new Date().toISOString();
		const softWarnRatio = Math.min(0.95, Math.max(0.5, input.softWarnRatio ?? 0.8));
		const hardFallback = input.hardFallbackToFree !== false;
		this.db
			.prepare(`
        INSERT INTO finops_budgets (harness, daily_limit_usd, weekly_limit_usd, soft_warn_ratio, hard_fallback_to_free, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(harness) DO UPDATE SET
          daily_limit_usd = excluded.daily_limit_usd,
          weekly_limit_usd = excluded.weekly_limit_usd,
          soft_warn_ratio = excluded.soft_warn_ratio,
          hard_fallback_to_free = excluded.hard_fallback_to_free,
          updated_at = excluded.updated_at
      `)
			.run(
				input.harness,
				Math.max(0, input.dailyLimitUsd),
				Math.max(0, input.weeklyLimitUsd),
				softWarnRatio,
				hardFallback ? 1 : 0,
				now,
			);

		this.appendEvent({
			harness: input.harness,
			eventType: 'finops.budget_updated',
			severity: 'info',
			message: `Aktualizován FinOps strop pro ${input.harness}: denní $${input.dailyLimitUsd.toFixed(2)}, týdenní $${input.weeklyLimitUsd.toFixed(2)}`,
			metadata: {
				harness: input.harness,
				dailyLimitUsd: input.dailyLimitUsd,
				weeklyLimitUsd: input.weeklyLimitUsd,
				hardFallbackToFree: hardFallback,
			},
		});

		return {
			harness: input.harness,
			dailyLimitUsd: Math.max(0, input.dailyLimitUsd),
			weeklyLimitUsd: Math.max(0, input.weeklyLimitUsd),
			softWarnRatio,
			hardFallbackToFree: hardFallback,
			updatedAt: now,
		};
	}

	getBudgetStatuses(cfgDoc: HubConfig): FinOpsBudgetStatus[] {
		const budgets = this.listBudgets();
		const now = Date.now();
		const dayCutoff = now - 24 * 3_600_000;
		const weekCutoff = now - 7 * 24 * 3_600_000;

		const rows = this.db
			.prepare("SELECT agent_id, created_at FROM telemetry WHERE status = 'ok' AND created_at >= ?")
			.all(weekCutoff) as Array<{ agent_id: string; created_at: number }>;

		const spendByHarness = new Map<
			string,
			{ dailyUsd: number; weeklyUsd: number; dailyCalls: number; weeklyCalls: number }
		>();

		for (const r of rows) {
			const a = cfgDoc.backends[r.agent_id];
			if (!a) continue;
			const harness = a.harness;
			const cost = a.estimatedCostPerCallUsd ?? 0;
			const bucket = spendByHarness.get(harness) ?? {
				dailyUsd: 0,
				weeklyUsd: 0,
				dailyCalls: 0,
				weeklyCalls: 0,
			};
			bucket.weeklyUsd += cost;
			bucket.weeklyCalls += 1;
			if (r.created_at >= dayCutoff) {
				bucket.dailyUsd += cost;
				bucket.dailyCalls += 1;
			}
			spendByHarness.set(harness, bucket);
		}

		return budgets.map((b) => {
			const s = spendByHarness.get(b.harness) ?? {
				dailyUsd: 0,
				weeklyUsd: 0,
				dailyCalls: 0,
				weeklyCalls: 0,
			};
			return evaluateBudgetStatus(b, s.dailyUsd, s.weeklyUsd, s.dailyCalls, s.weeklyCalls);
		});
	}

	// --- IDEA-21: Semantic Cache for Read-Only Scout Queries ---

	getScoutCache(
		cacheKey: string,
		repoHash: string,
	): { responseText: string; handledBy: string; hits: number; ageMs: number } | null {
		const now = Date.now();
		const row = this.db
			.prepare(
				'SELECT response_text, handled_by, hits, created_at FROM scout_cache WHERE cache_key = ? AND repo_hash = ? AND expires_at > ?',
			)
			.get(cacheKey, repoHash, now) as
			| { response_text: string; handled_by: string; hits: number; created_at: number }
			| undefined;
		if (!row) return null;
		this.db.prepare('UPDATE scout_cache SET hits = hits + 1 WHERE cache_key = ?').run(cacheKey);
		return {
			responseText: row.response_text,
			handledBy: row.handled_by,
			hits: row.hits + 1,
			ageMs: Math.max(0, now - row.created_at),
		};
	}

	setScoutCache(input: {
		cacheKey: string;
		repoHash: string;
		promptNorm: string;
		responseText: string;
		handledBy: string;
		ttlSec?: number;
	}): void {
		const now = Date.now();
		const expiresAt = now + Math.max(60, input.ttlSec ?? 1800) * 1000;
		const safeResponse = redactSecrets(input.responseText).redacted;
		this.db
			.prepare(`
        INSERT INTO scout_cache (cache_key, repo_hash, prompt_norm, response_text, handled_by, hits, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          repo_hash = excluded.repo_hash,
          prompt_norm = excluded.prompt_norm,
          response_text = excluded.response_text,
          handled_by = excluded.handled_by,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at
      `)
			.run(
				input.cacheKey,
				input.repoHash,
				input.promptNorm.slice(0, 400),
				safeResponse,
				input.handledBy,
				now,
				expiresAt,
			);
	}

	clearScoutCache(): number {
		const res = this.db.prepare('DELETE FROM scout_cache').run();
		this.appendEvent({
			harness: 'ui',
			eventType: 'cache.scout_cleared',
			severity: 'info',
			message: `Vyčištěna sémantická cache role scout (${Number(res.changes)} položek).`,
		});
		return Number(res.changes);
	}

	getScoutCacheStats(): { entries: number; totalHits: number } {
		const now = Date.now();
		const row = this.db
			.prepare(
				'SELECT COUNT(*) AS entries, COALESCE(SUM(hits), 0) AS total_hits FROM scout_cache WHERE expires_at > ?',
			)
			.get(now) as { entries?: number; total_hits?: number } | undefined;
		return {
			entries: Number(row?.entries ?? 0),
			totalHits: Number(row?.total_hits ?? 0),
		};
	}

	// --- Circuit Breakers ---

	checkBreaker(key: string): BreakerCheck {
		const row = this.db.prepare('SELECT * FROM breakers WHERE key = ?').get(key) as
			| BreakerRecord
			| undefined;
		const now = Date.now();
		if (!row) return { allowed: true, status: 'closed' };
		if (row.open_until > now) {
			return {
				allowed: false,
				status: 'open',
				remainingSec: Math.ceil((row.open_until - now) / 1000),
				lastError: row.last_error,
			};
		}
		return { allowed: true, status: row.open_until > 0 ? 'half-open' : 'closed' };
	}

	recordSuccess(key: string): void {
		this.db.prepare('DELETE FROM breakers WHERE key = ?').run(key);
	}

	recordFailure(
		key: string,
		errorText: string,
		opts: {
			immediateTrip?: boolean;
			failureThreshold: number;
			baseCooldownMs: number;
			maxCooldownMs: number;
			cooldownMs?: number;
		},
	): { tripped: boolean; cooldownMs: number } {
		return this.runInTransaction(() => {
			const now = Date.now();
			const prev = (this.db.prepare('SELECT * FROM breakers WHERE key = ?').get(key) as
				| BreakerRecord
				| undefined) ?? {
				key,
				failures: 0,
				trips: 0,
				open_until: 0,
				last_error: '',
				updated_at: now,
			};

			const failures = prev.failures + 1;
			const shouldTrip =
				Boolean(opts.immediateTrip)
				|| failures >= opts.failureThreshold
				|| (prev.open_until > 0 && prev.open_until <= now);

			let trips = prev.trips;
			let openUntil = prev.open_until;
			let cooldown = 0;

			if (shouldTrip) {
				trips = prev.trips + 1;
				const computed = Math.min(opts.baseCooldownMs * 2 ** (trips - 1), opts.maxCooldownMs);
				cooldown =
					typeof opts.cooldownMs === 'number' && opts.cooldownMs > 0
						? Math.max(computed, opts.cooldownMs)
						: computed;
				openUntil = now + cooldown;
				debugLog('Circuit OPEN pro %s na %ds (trip #%d)', key, Math.round(cooldown / 1000), trips);
			}

			this.db
				.prepare(`
          INSERT INTO breakers (key, failures, trips, open_until, last_error, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            failures = excluded.failures,
            trips = excluded.trips,
            open_until = excluded.open_until,
            last_error = excluded.last_error,
            updated_at = excluded.updated_at
        `)
				.run(key, failures, trips, openUntil, String(errorText).slice(0, 240), now);

			if (shouldTrip) {
				this.appendEvent({
					harness: 'ui',
					agentId: key.split('::')[0],
					eventType: 'breaker.open',
					severity: 'error',
					message: `Circuit breaker OPEN pro "${key}" na ${Math.round(cooldown / 1000)}s (${String(errorText).slice(0, 120)})`,
					metadata: { key, trips, cooldownSec: Math.round(cooldown / 1000) },
				});
			}

			return { tripped: shouldTrip, cooldownMs: cooldown };
		});
	}

	tripBreaker(
		key: string,
		reason = 'Ručně otevřený circuit breaker (test fallbacku)',
		cooldownSec = 180,
	): void {
		const now = Date.now();
		this.db
			.prepare(`
        INSERT INTO breakers (key, failures, trips, open_until, last_error, updated_at)
        VALUES (?, 2, 1, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          failures = breakers.failures + 1,
          trips = breakers.trips + 1,
          open_until = excluded.open_until,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
      `)
			.run(key, now + cooldownSec * 1000, reason, now);

		this.appendEvent({
			harness: 'ui',
			agentId: key.split('::')[0],
			eventType: 'breaker.manual_trip',
			severity: 'warn',
			message: `Ručně otevřen circuit breaker "${key}" na ${cooldownSec}s: ${reason}`,
			metadata: { key, cooldownSec },
		});
	}

	resetBreaker(target?: string): string {
		if (!target || target === 'all') {
			this.db.prepare('DELETE FROM breakers').run();
			this.appendEvent({
				harness: 'ui',
				eventType: 'breaker.reset',
				severity: 'success',
				message: 'Všechny circuit breakery byly resetovány.',
			});
			return 'Všechny circuit breakery byly resetovány.';
		}
		const res = this.db
			.prepare('DELETE FROM breakers WHERE key = ? OR key LIKE ?')
			.run(target, `${target}::%`);
		const msg =
			Number(res.changes) > 0
				? `Resetováno ${res.changes} záznamů pro "${target}".`
				: `Pro "${target}" nebyl aktivní žádný záznam.`;
		this.appendEvent({
			harness: 'ui',
			agentId: target,
			eventType: 'breaker.reset',
			severity: 'info',
			message: msg,
		});
		return msg;
	}

	listBreakers(): BreakerRecord[] {
		return this.db
			.prepare('SELECT * FROM breakers ORDER BY key')
			.all() as unknown as BreakerRecord[];
	}

	// --- Quotas & Telemetry ---

	checkQuota(agentId: string, quotaCfg?: QuotaConfig): QuotaCheck {
		if (!quotaCfg?.maxCalls) {
			return { allowed: true, used: 0, max: 0, windowMinutes: 0 };
		}
		const windowMin = quotaCfg.windowMinutes ?? 60;
		const cutoff = Date.now() - windowMin * 60_000;
		const row = this.db
			.prepare(
				"SELECT COUNT(*) AS cnt FROM telemetry WHERE agent_id = ? AND status = 'ok' AND created_at >= ?",
			)
			.get(agentId, cutoff) as { cnt?: number } | undefined;
		const used = Number(row?.cnt ?? 0);
		return {
			allowed: used < quotaCfg.maxCalls,
			used,
			max: quotaCfg.maxCalls,
			windowMinutes: windowMin,
		};
	}

	recordTelemetry(input: {
		taskId?: string | null;
		role?: string | null;
		strategy?: string | null;
		agentId: string;
		model?: string | null;
		status: string;
		ttftMs?: number | null;
		durationMs: number;
		hops?: number;
		error?: string | null;
	}): void {
		this.db
			.prepare(`
        INSERT INTO telemetry (task_id, role, strategy, agent_id, model, status, ttft_ms, duration_ms, hops, error, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
			.run(
				input.taskId ?? null,
				input.role ?? null,
				input.strategy ?? null,
				input.agentId,
				input.model ?? null,
				input.status,
				input.ttftMs != null ? Math.round(input.ttftMs) : null,
				Math.round(input.durationMs),
				input.hops ?? 0,
				input.error ? String(input.error).slice(0, 240) : null,
				Date.now(),
			);
	}

	getTelemetrySummary(hours = 24): TelemetrySummaryRow[] {
		const cutoff = Date.now() - hours * 3_600_000;
		return this.db
			.prepare(`
        SELECT
          agent_id,
          COALESCE(model, '-') AS model,
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_count,
          ROUND(AVG(CASE WHEN ttft_ms IS NOT NULL THEN ttft_ms END)) AS avg_ttft_ms,
          ROUND(AVG(duration_ms)) AS avg_dur_ms
        FROM telemetry
        WHERE created_at >= ?
        GROUP BY agent_id, model
        ORDER BY total DESC
      `)
			.all(cutoff) as unknown as TelemetrySummaryRow[];
	}

	// --- Multi-turn Sessions (Unified & Per-Agent) ---

	getSession(contextId: string, agentId: string): SessionState {
		if (!contextId) return { nativeSessionId: null, history: [], lastHarness: null };
		const row = this.db
			.prepare(
				'SELECT native_session_id, last_harness, history_json FROM sessions WHERE context_id = ? AND agent_id = ?',
			)
			.get(contextId, agentId) as
			| { native_session_id: string | null; last_harness: string | null; history_json: string }
			| undefined;
		if (!row) return { nativeSessionId: null, history: [], lastHarness: null };
		return {
			nativeSessionId: row.native_session_id || null,
			lastHarness: (row.last_harness as HarnessId) || null,
			history: safeJsonParse<ChatTurn[]>(row.history_json, []),
		};
	}

	getUnifiedContextHistory(contextId: string, maxTurns = 16): ChatTurn[] {
		if (!contextId) return [];
		const row = this.db
			.prepare('SELECT history_json FROM sessions WHERE context_id = ? AND agent_id = ?')
			.get(contextId, '__unified__') as { history_json: string } | undefined;
		if (!row) return [];
		return safeJsonParse<ChatTurn[]>(row.history_json, []).slice(-maxTurns);
	}

	appendUnifiedTurn(contextId: string, turn: ChatTurn, maxHistory = 24): void {
		if (!contextId) return;
		const dlp = redactSecrets(turn.content);
		const safeTurn: ChatTurn = {
			...turn,
			content: dlp.redacted,
			timestamp: turn.timestamp ?? new Date().toISOString(),
		};
		const prev = this.getUnifiedContextHistory(contextId, maxHistory);
		const next = [...prev, safeTurn].slice(-maxHistory);
		this.saveSession(
			contextId,
			'__unified__',
			{ history: next, lastHarness: turn.harness ?? null },
			maxHistory,
		);
		if (dlp.totalRedacted > 0) {
			this.appendEvent({
				contextId,
				harness: turn.harness ?? 'ui',
				agentId: turn.agentId ?? null,
				eventType: 'dlp.session_redacted',
				severity: 'warn',
				message: `DLP guard redigoval ${dlp.totalRedacted} tajemství v historii konverzace (${contextId}).`,
				metadata: { rules: dlp.matches.map((m) => m.rule) },
				extraDlpRedactions: dlp.totalRedacted,
			});
		}
	}

	saveSession(
		contextId: string,
		agentId: string,
		data: { nativeSessionId?: string | null; history?: ChatTurn[]; lastHarness?: HarnessId | null },
		maxHistory = 24,
	): void {
		if (!contextId) return;
		const trimmed = Array.isArray(data.history)
			? data.history.slice(-maxHistory).map((t) => ({
					...t,
					content: redactSecrets(t.content).redacted,
				}))
			: [];
		this.db
			.prepare(`
        INSERT INTO sessions (context_id, agent_id, native_session_id, last_harness, history_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(context_id, agent_id) DO UPDATE SET
          native_session_id = COALESCE(excluded.native_session_id, sessions.native_session_id),
          last_harness = COALESCE(excluded.last_harness, sessions.last_harness),
          history_json = excluded.history_json,
          updated_at = excluded.updated_at
      `)
			.run(
				contextId,
				agentId,
				data.nativeSessionId ?? null,
				data.lastHarness ?? null,
				JSON.stringify(trimmed),
				Date.now(),
			);
	}

	listActiveContexts(limit = 20): Array<{
		contextId: string;
		lastHarness: HarnessId | null;
		turnCount: number;
		updatedAt: string;
	}> {
		const rows = this.db
			.prepare(
				"SELECT context_id, last_harness, history_json, updated_at FROM sessions WHERE agent_id = '__unified__' ORDER BY updated_at DESC LIMIT ?",
			)
			.all(limit) as Array<{
			context_id: string;
			last_harness: string | null;
			history_json: string;
			updated_at: number;
		}>;

		return rows.map((r) => ({
			contextId: r.context_id,
			lastHarness: (r.last_harness as HarnessId) || null,
			turnCount: safeJsonParse<ChatTurn[]>(r.history_json, []).length,
			updatedAt: new Date(r.updated_at).toISOString(),
		}));
	}

	// --- Tasks Persistence ---

	saveTask(record: TaskRecord): void {
		const outDlp = redactSecrets(record.outputText ?? '');
		const statusDlp = redactSecrets(record.statusText ?? '');
		let historyRedactions = 0;
		const safeHistory = (record.history ?? []).map((item) => {
			const hDlp = redactSecrets(item.text ?? '');
			historyRedactions += hDlp.totalRedacted;
			return { ...item, text: hDlp.redacted };
		});
		const totalRedacted = outDlp.totalRedacted + statusDlp.totalRedacted + historyRedactions;

		this.db
			.prepare(`
        INSERT INTO tasks (id, context_id, state, role, source_harness, handled_by, output_text, diff_text, status_text, pending_json, history_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          state = excluded.state,
          source_harness = excluded.source_harness,
          handled_by = excluded.handled_by,
          output_text = excluded.output_text,
          diff_text = excluded.diff_text,
          status_text = excluded.status_text,
          pending_json = excluded.pending_json,
          history_json = excluded.history_json,
          updated_at = excluded.updated_at
      `)
			.run(
				record.id,
				record.contextId,
				record.state,
				record.role ?? null,
				record.sourceHarness ?? 'ui',
				record.handledBy ?? null,
				outDlp.redacted,
				record.diffText ?? '',
				statusDlp.redacted,
				record.pending ? JSON.stringify(record.pending) : null,
				JSON.stringify(safeHistory),
				record.updatedAt,
			);

		if (totalRedacted > 0) {
			this.appendEvent({
				taskId: record.id,
				contextId: record.contextId,
				harness: record.sourceHarness ?? 'ui',
				agentId: record.handledBy ?? null,
				eventType: 'dlp.task_redacted',
				severity: 'warn',
				message: `DLP guard redigoval ${totalRedacted} tajemství při ukládání úkolu ${record.id.slice(0, 12)}.`,
				extraDlpRedactions: totalRedacted,
			});
		}
	}

	getTask(id: string): TaskRecord | null {
		const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
			| Record<string, unknown>
			| undefined;
		return row ? this.#hydrateTask(row) : null;
	}

	findPausedTaskByContext(contextId: string): TaskRecord | null {
		const row = this.db
			.prepare(
				"SELECT * FROM tasks WHERE context_id = ? AND state = 'input-required' ORDER BY updated_at DESC LIMIT 1",
			)
			.get(contextId) as Record<string, unknown> | undefined;
		return row ? this.#hydrateTask(row) : null;
	}

	listTasks(limit = 30): TaskRecord[] {
		const rows = this.db
			.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?')
			.all(limit) as Array<Record<string, unknown>>;
		return rows.map((r) => this.#hydrateTask(r));
	}

	#hydrateTask(row: Record<string, unknown>): TaskRecord {
		return {
			id: String(row.id),
			contextId: String(row.context_id),
			state: String(row.state) as TaskRecord['state'],
			role: row.role ? String(row.role) : null,
			sourceHarness: (row.source_harness ? String(row.source_harness) : 'ui') as HarnessId,
			handledBy: row.handled_by ? String(row.handled_by) : null,
			outputText: String(row.output_text ?? ''),
			diffText: String(row.diff_text ?? ''),
			statusText: String(row.status_text ?? ''),
			pending: row.pending_json ? safeJsonParse(row.pending_json, null) : null,
			history: safeJsonParse(row.history_json, []),
			updatedAt: String(row.updated_at),
		};
	}

	// --- IDEA-12: Recent Telemetry Samples for Adaptive EWMA Ranking ---

	getRecentTelemetrySamples(windowMinutes = 60): TelemetrySample[] {
		const cutoff = Date.now() - windowMinutes * 60_000;
		const rows = this.db
			.prepare(
				'SELECT agent_id, status, ttft_ms, duration_ms, created_at FROM telemetry WHERE created_at >= ? ORDER BY created_at DESC LIMIT 500',
			)
			.all(cutoff) as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			agentId: String(r.agent_id),
			status: String(r.status),
			ttftMs: r.ttft_ms != null ? Number(r.ttft_ms) : null,
			durationMs: Number(r.duration_ms ?? 0),
			createdAt: Number(r.created_at),
		}));
	}

	// --- IDEA-02: Immutable Checkpoints & Cross-Harness Replay ---

	createCheckpoint(input: {
		contextId: string;
		sourceHarness: HarnessId;
		note?: string;
		gitPatch?: string;
		changedFiles?: string[];
		repoDir?: string;
	}): CheckpointRecord {
		const id = `chk_${randomUUID().slice(0, 10)}`;
		const createdAt = new Date().toISOString();
		const cursorRow = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM events').get() as
			| { max_id?: number }
			| undefined;
		const eventCursorId = Number(cursorRow?.max_id ?? 0);

		const memories = this.queryMemories({ contextId: input.contextId, limit: 40 });
		const pausedTask = this.findPausedTaskByContext(input.contextId);
		const gitPatch = input.gitPatch ?? pausedTask?.pending?.diff ?? '';
		const changedFiles = input.changedFiles ?? pausedTask?.pending?.changedFiles ?? [];
		const gitHead = getGitHeadShort(input.repoDir ?? process.cwd());
		const safeNote = redactSecrets(
			input.note?.trim() || 'Snapshot stavu pro přenos mezi harnessy',
		).redacted;

		this.db
			.prepare(`
        INSERT INTO checkpoints (id, context_id, source_harness, event_cursor_id, memory_snapshot_json, git_patch, changed_files_json, git_head, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
			.run(
				id,
				input.contextId,
				input.sourceHarness,
				eventCursorId,
				JSON.stringify(memories),
				gitPatch,
				JSON.stringify(changedFiles),
				gitHead,
				safeNote,
				createdAt,
			);

		this.appendEvent({
			contextId: input.contextId,
			harness: input.sourceHarness,
			eventType: 'checkpoint.created',
			severity: 'info',
			message: `Vytvořen neměnný checkpoint ${id} (cursor #${eventCursorId}, ${memories.length} pamětí${changedFiles.length ? `, ${changedFiles.length} změn` : ''}).`,
			metadata: { checkpointId: id, eventCursorId, memoryCount: memories.length, changedFiles },
		});

		return {
			id,
			contextId: input.contextId,
			sourceHarness: input.sourceHarness,
			eventCursorId,
			memoryCount: memories.length,
			memorySnapshot: memories,
			gitPatch,
			changedFiles,
			gitHead,
			note: safeNote,
			createdAt,
		};
	}

	#hydrateCheckpoint(r: Record<string, unknown>): CheckpointRecord {
		const memorySnapshot = safeJsonParse<MemoryEntry[]>(r.memory_snapshot_json, []);
		return {
			id: String(r.id),
			contextId: String(r.context_id),
			sourceHarness: String(r.source_harness) as HarnessId,
			eventCursorId: Number(r.event_cursor_id ?? 0),
			memoryCount: memorySnapshot.length,
			memorySnapshot,
			gitPatch: String(r.git_patch ?? ''),
			changedFiles: safeJsonParse<string[]>(r.changed_files_json, []),
			gitHead: r.git_head ? String(r.git_head) : null,
			note: String(r.note ?? ''),
			createdAt: String(r.created_at),
		};
	}

	getCheckpoint(id: string): CheckpointRecord | null {
		const row = this.db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as
			| Record<string, unknown>
			| undefined;
		return row ? this.#hydrateCheckpoint(row) : null;
	}

	listCheckpoints(limit = 25): CheckpointRecord[] {
		const rows = this.db
			.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC LIMIT ?')
			.all(limit) as Array<Record<string, unknown>>;
		return rows.map((r) => this.#hydrateCheckpoint(r));
	}

	replayCheckpoint(id: string, targetHarness: HarnessId): CheckpointReplayResult {
		return this.runInTransaction(() => {
			const checkpoint = this.getCheckpoint(id);
			if (!checkpoint) {
				throw new Error(`Checkpoint "${id}" nebyl nalezen.`);
			}

			const existing = this.queryMemories({ limit: 200 });
			const sigs = new Set(existing.map((m) => `${m.scope}|${m.title}|${m.content}`));
			let restoredMemories = 0;
			let skippedMemories = 0;

			for (const snapMem of checkpoint.memorySnapshot) {
				const sig = `${snapMem.scope}|${snapMem.title}|${snapMem.content}`;
				if (sigs.has(sig)) {
					skippedMemories += 1;
					continue;
				}
				sigs.add(sig);
				this.addMemory({
					scope: snapMem.scope,
					kind: snapMem.kind,
					contextId: checkpoint.contextId,
					sourceHarness: targetHarness,
					sourceAgent: snapMem.sourceAgent,
					title: snapMem.title,
					content: snapMem.content,
					tags: snapMem.tags,
					pinned: snapMem.pinned,
					confidence: snapMem.confidence,
					ttlSeconds: snapMem.ttlSeconds,
					boundFiles: snapMem.boundFiles,
					boundCommit: snapMem.boundCommit,
				});
				restoredMemories += 1;
			}

			const deltaRow = this.db
				.prepare('SELECT COUNT(*) AS cnt FROM events WHERE id > ? AND context_id = ?')
				.get(checkpoint.eventCursorId, checkpoint.contextId) as { cnt?: number } | undefined;
			const eventsSinceCursor = Number(deltaRow?.cnt ?? 0);

			const replayEnvelope = [
				'=== AGENT HUB CHECKPOINT REPLAY ===',
				`Checkpoint: ${checkpoint.id} (${checkpoint.createdAt})`,
				`Context: ${checkpoint.contextId} | ${checkpoint.sourceHarness} -> ${targetHarness}`,
				`Event Cursor: #${checkpoint.eventCursorId} (nových událostí po snapshotu: ${eventsSinceCursor})`,
				checkpoint.gitHead ? `Git HEAD: ${checkpoint.gitHead}` : '',
				`Poznámka: ${checkpoint.note}`,
				'',
				`Obnovené paměti (${checkpoint.memorySnapshot.length}):`,
				...checkpoint.memorySnapshot
					.slice(0, 8)
					.map((m) => `- [${m.scope}/${m.kind}] ${m.title}: ${m.content.slice(0, 180)}`),
				checkpoint.gitPatch
					? `\nPřiložený git patch (${checkpoint.changedFiles.join(', ')}):\n${checkpoint.gitPatch.slice(0, 1400)}`
					: '',
				'=== END CHECKPOINT REPLAY ===',
			]
				.filter(Boolean)
				.join('\n');

			this.appendEvent({
				contextId: checkpoint.contextId,
				harness: targetHarness,
				eventType: 'checkpoint.replayed',
				severity: 'success',
				message: `Checkpoint ${checkpoint.id} přehrán do harnessu ${targetHarness} (obnoveno ${restoredMemories} pamětí, cursor #${checkpoint.eventCursorId}).`,
				metadata: {
					checkpointId: checkpoint.id,
					fromHarness: checkpoint.sourceHarness,
					toHarness: targetHarness,
					restoredMemories,
					eventsSinceCursor,
				},
			});

			return {
				checkpoint,
				targetHarness,
				restoredMemories,
				skippedMemories,
				eventsSinceCursor,
				replayEnvelope,
			};
		});
	}

	// --- IDEA-07: Routing Policy DSL Persistence ---

	seedDefaultPoliciesIfEmpty(): void {
		const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM routing_policies').get() as
			| { cnt?: number }
			| undefined;
		if (Number(row?.cnt ?? 0) > 0) return;

		const now = new Date().toISOString();
		const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO routing_policies (id, name, enabled, priority, rule_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
		for (const rule of DEFAULT_ROUTING_POLICIES) {
			const full: RoutingPolicyRule = { ...rule, updatedAt: now };
			stmt.run(full.id, full.name, full.enabled ? 1 : 0, full.priority, JSON.stringify(full), now);
		}
	}

	listRoutingPolicies(): RoutingPolicyRule[] {
		const rows = this.db
			.prepare('SELECT rule_json FROM routing_policies ORDER BY priority ASC, name ASC')
			.all() as Array<{ rule_json: string }>;
		return rows
			.map((r) => safeJsonParse<RoutingPolicyRule | null>(r.rule_json, null))
			.filter((r): r is RoutingPolicyRule => r !== null);
	}

	upsertRoutingPolicy(
		rule: Omit<RoutingPolicyRule, 'id' | 'updatedAt'> & { id?: string },
	): RoutingPolicyRule {
		const now = new Date().toISOString();
		const full: RoutingPolicyRule = {
			...rule,
			id: rule.id?.trim() || `pol_${randomUUID().slice(0, 8)}`,
			updatedAt: now,
		};
		this.db
			.prepare(`
        INSERT INTO routing_policies (id, name, enabled, priority, rule_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          enabled = excluded.enabled,
          priority = excluded.priority,
          rule_json = excluded.rule_json,
          updated_at = excluded.updated_at
      `)
			.run(full.id, full.name, full.enabled ? 1 : 0, full.priority, JSON.stringify(full), now);

		this.appendEvent({
			harness: 'ui',
			eventType: 'policy.updated',
			severity: 'info',
			message: `Uloženo routing pravidlo "${full.name}" (priorita ${full.priority}, role ${full.targetRole ?? 'výchozí'}).`,
			metadata: { policyId: full.id, fileGlobs: full.fileGlobs },
		});
		return full;
	}

	deleteRoutingPolicy(id: string): boolean {
		const res = this.db.prepare('DELETE FROM routing_policies WHERE id = ?').run(id);
		return Number(res.changes) > 0;
	}

	// --- IDEA-26: Autonomous Scheduled Jobs (Cron & Git Hooks) ---

	seedDefaultScheduledJobsIfEmpty(): void {
		const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM scheduled_jobs').get() as
			| { cnt?: number }
			| undefined;
		if (Number(row?.cnt ?? 0) > 0) return;

		const now = new Date().toISOString();
		const defaults: Array<
			Omit<ScheduledJobRecord, 'lastRunAt' | 'lastStatus' | 'lastOutput' | 'updatedAt'>
		> = [
			{
				id: 'job-nightly-audit',
				name: 'Noční audit paměti a závislostí',
				triggerType: 'cron',
				cronExpr: '0 2 * * *',
				gitHook: null,
				role: 'scout',
				prompt: 'Zkontroluj zastaralé záznamy v jednotné paměti a shrň stav projektu.',
				enabled: false,
				nextRunAt: computeNextCronRun('0 2 * * *'),
			},
			{
				id: 'job-prepush-reviewer',
				name: 'Pre-push bezpečnostní review',
				triggerType: 'git-hook',
				cronExpr: null,
				gitHook: 'pre-push',
				role: 'reviewer',
				prompt: 'Zhodnoť bezpečnostní dopady změn před odesláním commitu.',
				enabled: false,
				nextRunAt: null,
			},
		];

		const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO scheduled_jobs (
        id, name, trigger_type, cron_expr, git_hook, role, prompt, enabled,
        last_run_at, next_run_at, last_status, last_output, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'idle', '', ?)
    `);
		for (const j of defaults) {
			stmt.run(
				j.id,
				j.name,
				j.triggerType,
				j.cronExpr,
				j.gitHook,
				j.role,
				j.prompt,
				j.enabled ? 1 : 0,
				j.nextRunAt,
				now,
			);
		}
	}

	#hydrateScheduledJob(r: Record<string, unknown>): ScheduledJobRecord {
		return {
			id: String(r.id),
			name: String(r.name),
			triggerType: String(r.trigger_type) as 'cron' | 'git-hook',
			cronExpr: r.cron_expr ? String(r.cron_expr) : null,
			gitHook: r.git_hook ? (String(r.git_hook) as 'pre-commit' | 'pre-push' | 'post-merge') : null,
			role: String(r.role),
			prompt: String(r.prompt),
			enabled: Number(r.enabled) === 1,
			lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
			nextRunAt: r.next_run_at ? String(r.next_run_at) : null,
			lastStatus: String(r.last_status || 'idle') as 'idle' | 'ok' | 'error',
			lastOutput: String(r.last_output ?? ''),
			updatedAt: String(r.updated_at),
		};
	}

	listScheduledJobs(): ScheduledJobRecord[] {
		const rows = this.db
			.prepare('SELECT * FROM scheduled_jobs ORDER BY trigger_type ASC, name ASC')
			.all() as Array<Record<string, unknown>>;
		return rows.map((r) => this.#hydrateScheduledJob(r));
	}

	getScheduledJob(id: string): ScheduledJobRecord | null {
		const row = this.db.prepare('SELECT * FROM scheduled_jobs WHERE id = ?').get(id) as
			| Record<string, unknown>
			| undefined;
		return row ? this.#hydrateScheduledJob(row) : null;
	}

	upsertScheduledJob(input: {
		id?: string;
		name: string;
		triggerType: 'cron' | 'git-hook';
		cronExpr?: string | null;
		gitHook?: 'pre-commit' | 'pre-push' | 'post-merge' | null;
		role: string;
		prompt: string;
		enabled?: boolean;
	}): ScheduledJobRecord {
		const id = input.id?.trim() || `job_${randomUUID().slice(0, 8)}`;
		const now = new Date().toISOString();
		const cronExpr = input.triggerType === 'cron' ? input.cronExpr?.trim() || '0 * * * *' : null;
		const gitHook = input.triggerType === 'git-hook' ? (input.gitHook ?? 'pre-push') : null;
		const nextRunAt = cronExpr ? computeNextCronRun(cronExpr) : null;
		const enabled = Boolean(input.enabled);

		this.db
			.prepare(`
        INSERT INTO scheduled_jobs (
          id, name, trigger_type, cron_expr, git_hook, role, prompt, enabled,
          last_run_at, next_run_at, last_status, last_output, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'idle', '', ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          trigger_type = excluded.trigger_type,
          cron_expr = excluded.cron_expr,
          git_hook = excluded.git_hook,
          role = excluded.role,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          next_run_at = excluded.next_run_at,
          updated_at = excluded.updated_at
      `)
			.run(
				id,
				input.name.trim(),
				input.triggerType,
				cronExpr,
				gitHook,
				input.role,
				redactSecrets(input.prompt.trim()).redacted,
				enabled ? 1 : 0,
				nextRunAt,
				now,
			);

		const saved = this.getScheduledJob(id);
		if (!saved) {
			throw new Error(`Plánovaná úloha "${id}" nebyla uložena.`);
		}
		return saved;
	}

	toggleScheduledJob(id: string, enabled?: boolean): ScheduledJobRecord | null {
		return this.runInTransaction(() => {
			const cur = this.getScheduledJob(id);
			if (!cur) return null;
			const nextEnabled = enabled !== undefined ? enabled : !cur.enabled;
			const nextRunAt =
				cur.triggerType === 'cron' && cur.cronExpr && nextEnabled
					? computeNextCronRun(cur.cronExpr)
					: cur.nextRunAt;
			this.db
				.prepare(
					'UPDATE scheduled_jobs SET enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?',
				)
				.run(nextEnabled ? 1 : 0, nextRunAt, new Date().toISOString(), id);
			return this.getScheduledJob(id);
		});
	}

	deleteScheduledJob(id: string): boolean {
		const res = this.db.prepare('DELETE FROM scheduled_jobs WHERE id = ?').run(id);
		return Number(res.changes) > 0;
	}

	recordJobRun(id: string, status: 'ok' | 'error', output: string, nextRunAt: string | null): void {
		const now = new Date().toISOString();
		const safeOut = redactSecrets(output).redacted.slice(0, 600);
		this.db
			.prepare(
				'UPDATE scheduled_jobs SET last_run_at = ?, next_run_at = ?, last_status = ?, last_output = ?, updated_at = ? WHERE id = ?',
			)
			.run(now, nextRunAt, status, safeOut, now, id);
		this.appendEvent({
			harness: 'ui',
			eventType: status === 'ok' ? 'scheduler.job_completed' : 'scheduler.job_failed',
			severity: status === 'ok' ? 'success' : 'error',
			message: `Plánovaná úloha ${id} dokončena (${status}).`,
			metadata: { jobId: id, nextRunAt },
		});
	}

	// --- IDEA-25: Shadow A/B Benchmark Persistence ---

	saveBenchmark(result: ShadowBenchmarkResult): ShadowBenchmarkResult {
		this.db
			.prepare(`
        INSERT INTO benchmarks (id, prompt, context_id, isolate, result_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
			.run(
				result.id,
				redactSecrets(result.prompt).redacted,
				result.contextId,
				result.isolate ? 1 : 0,
				JSON.stringify(result),
				result.createdAt,
			);
		this.appendEvent({
			contextId: result.contextId,
			harness: 'ui',
			eventType: 'benchmark.completed',
			severity: 'info',
			message: `Shadow A/B benchmark (${result.branchA.agentId} vs ${result.branchB.agentId}): vítěz ${result.winner}.`,
			metadata: {
				benchmarkId: result.id,
				winner: result.winner,
				agentA: result.branchA.agentId,
				agentB: result.branchB.agentId,
			},
		});
		return result;
	}

	listBenchmarks(limit = 15): ShadowBenchmarkResult[] {
		const rows = this.db
			.prepare('SELECT result_json FROM benchmarks ORDER BY created_at DESC LIMIT ?')
			.all(limit) as Array<{ result_json: string }>;
		return rows
			.map((r) => safeJsonParse<ShadowBenchmarkResult | null>(r.result_json, null))
			.filter((r): r is ShadowBenchmarkResult => r !== null);
	}

	formatStatus(cfgDoc: HubConfig): string {
		const now = Date.now();
		const runtime = getRuntimeContext();
		const lines: string[] = [
			`SQLite DB: ${this.dbPath}`,
			`Node.js: ${process.version} | Self agent: ${runtime.selfAgent || '(nenastaveno)'} | Depth: ${runtime.depth}/${cfgDoc.defaults.maxDepth}`,
			'',
			'Role a strategie:',
			...Object.entries(cfgDoc.roleProfiles).map(([r, c]) => {
				const strat = c.strategy ?? 'fallback';
				const targets =
					strat === 'council'
						? `members=[${(c.members ?? []).join(', ')}] -> synth=[${(c.synthesizer ?? []).join(' -> ')}]`
						: (c.backends ?? []).join(' -> ');
				const flags = [c.isolate ? 'isolated' : '', c.requireApproval ? 'approval' : '']
					.filter(Boolean)
					.join(',');
				return `- ${r} [${strat}${flags ? `/${flags}` : ''}]: ${targets}`;
			}),
			'',
			'Kvóty (klouzavé okno):',
		];

		for (const [id, cfg] of Object.entries(cfgDoc.backends)) {
			if (!cfg.quota) continue;
			const q = this.checkQuota(id, cfg.quota);
			lines.push(
				`- ${id} (${cfg.harness}): ${q.used}/${q.max} za ${q.windowMinutes}m${q.allowed ? '' : ' [VYČERPÁNO]'}`,
			);
		}

		lines.push('', 'Circuit breakery:');
		const breakers = this.listBreakers();
		if (breakers.length === 0) {
			lines.push('- Všechny agenty a modely jsou zdravé (CLOSED).');
		} else {
			for (const b of breakers) {
				const st =
					b.open_until > now
						? `OPEN (${Math.ceil((b.open_until - now) / 1000)}s)`
						: b.open_until > 0
							? 'HALF-OPEN'
							: 'CLOSED (s chybou)';
				lines.push(`- ${b.key}: ${st} | trips=${b.trips} | last="${b.last_error}"`);
			}
		}

		lines.push('', 'Telemetrie (posledních 24 h):');
		const stats = this.getTelemetrySummary(24);
		if (stats.length === 0) {
			lines.push('- Zatím žádná volání.');
		} else {
			for (const s of stats) {
				const rate = s.total > 0 ? Math.round((s.ok_count / s.total) * 100) : 0;
				const ttft = s.avg_ttft_ms != null ? `${s.avg_ttft_ms}ms` : '-';
				lines.push(
					`- ${s.agent_id} (${s.model}): ${s.ok_count}/${s.total} ok (${rate}%) | TTFT ${ttft} | avg ${s.avg_dur_ms}ms`,
				);
			}
		}

		const memCount = Number(
			(this.db.prepare('SELECT COUNT(*) AS cnt FROM memories').get() as { cnt?: number })?.cnt ?? 0,
		);
		const evtCount = Number(
			(this.db.prepare('SELECT COUNT(*) AS cnt FROM events').get() as { cnt?: number })?.cnt ?? 0,
		);
		lines.push(
			'',
			`Jednotná paměť: ${memCount} záznamů | Jednotný log událostí: ${evtCount} událostí`,
		);

		return lines.join('\n');
	}

	/**
	 * Seeds realistic initial state on a fresh database so the dashboard is immediately
	 * actionable for exploring cross-harness fallbacks, unified memory, and patch review.
	 */
	seedInitialDataIfEmpty(): void {
		const existingEvents = Number(
			(this.db.prepare('SELECT COUNT(*) AS cnt FROM events').get() as { cnt?: number })?.cnt ?? 0,
		);
		if (existingEvents > 0) return;

		const ctxAuth = 'ctx-auth-migration';
		const ctxSearch = 'ctx-fts5-memory';

		// Seed unified memory across multiple harnesses
		this.addMemory({
			scope: 'project',
			kind: 'decision',
			contextId: ctxAuth,
			sourceHarness: 'claude-code',
			sourceAgent: 'claude-sub',
			title: 'Jednotný protokol MCP + A2A + ACP nad jedním SQLite WAL jádrem',
			content:
				'Všechny transporty (MCP Streamable HTTP/stdio, A2A HTTP+SSE, ACP stdio) sdílí jednu SQLite databázi v režimu WAL, aby kvóty, breakery a kontexty byly okamžitě konzistentní napříč procesy.',
			tags: ['architektura', 'sqlite', 'wal'],
			pinned: true,
			confidence: 0.98,
		});

		this.addMemory({
			scope: 'project',
			kind: 'constraint',
			contextId: ctxAuth,
			sourceHarness: 'antigravity',
			sourceAgent: 'antigravity',
			title: 'Zákaz Reactu — frontend výhradně v SolidJS 2.x + TypeScript',
			content:
				'Veškeré UI i MCP App kontrolní panely používají solid-js 2.x, @solidjs/web a @solidjs/vite-plugin s jemnozrnnou reaktivitou bez Virtual DOM.',
			tags: ['solidjs', 'frontend', 'mcp-app'],
			pinned: true,
			confidence: 1.0,
		});

		this.addMemory({
			scope: 'session',
			kind: 'handoff_summary',
			contextId: ctxAuth,
			sourceHarness: 'opencode',
			sourceAgent: 'opencode-go',
			title: 'Stav migrace OAuth middleware při přechodu z Claude Code na OpenCode',
			content:
				'Claude Code dokončil návrh rozhraní TokenVerifier a dosáhl 5h kvóty. OpenCode převzal implementaci v izolovaném git worktree a připravil diff s jednotkovými testy.',
			tags: ['handoff', 'auth', 'worktree'],
			pinned: false,
			confidence: 0.92,
		});

		this.addMemory({
			scope: 'global',
			kind: 'code_pattern',
			contextId: ctxSearch,
			sourceHarness: 'pi',
			sourceAgent: 'pi',
			title: 'Povinný INPUT_REQUIRED gate pro všechny write operace role implementer',
			content:
				'Každý zápis do kódu musí projít přes git worktree + Seatbelt/bwrap sandbox a vrátit unified diff ke schválení před aplikací přes git apply.',
			tags: ['sandbox', 'security', 'diff'],
			pinned: false,
			confidence: 0.95,
		});

		// Seed unified conversation history
		this.appendUnifiedTurn(ctxAuth, {
			role: 'user',
			content:
				'Navrhni přechod na sdílenou paměť a automatický fallback mezi claude-code, antigravity a opencode.',
			harness: 'claude-code',
		});
		this.appendUnifiedTurn(ctxAuth, {
			role: 'assistant',
			content:
				'Navrhl jsem vrstvený router s WAL SQLite storem, klouzavými kvótami a přenosnou handoff kapslí.',
			harness: 'claude-code',
			agentId: 'claude-sub',
		});
		this.appendUnifiedTurn(ctxAuth, {
			role: 'user',
			content:
				'Pokračuj v implementaci v izolovaném worktree, i když primární agent narazí na limit.',
			harness: 'opencode',
		});

		// Seed realistic telemetry samples
		this.recordTelemetry({
			taskId: 'task-seed-arch',
			role: 'architect',
			strategy: 'fallback',
			agentId: 'claude-sub',
			status: 'ok',
			ttftMs: 640,
			durationMs: 3820,
			hops: 0,
		});
		this.recordTelemetry({
			taskId: 'task-seed-scout',
			role: 'scout',
			strategy: 'race',
			agentId: 'openrouter-free',
			model: 'deepseek-v4.1-flash',
			status: 'ok',
			ttftMs: 410,
			durationMs: 1490,
			hops: 0,
		});
		this.recordTelemetry({
			taskId: 'task-seed-implementer',
			role: 'implementer',
			strategy: 'fallback',
			agentId: 'opencode-go',
			status: 'ok',
			ttftMs: 280,
			durationMs: 2640,
			hops: 1,
		});
		this.recordTelemetry({
			taskId: 'task-seed-pi',
			role: 'reviewer',
			strategy: 'council-member',
			agentId: 'pi',
			status: 'ok',
			ttftMs: 520,
			durationMs: 2110,
			hops: 0,
		});

		// Seed one cross-harness handoff capsule
		this.createHandoffCapsule({
			contextId: ctxAuth,
			fromHarness: 'claude-code',
			toHarness: 'opencode',
			reason: 'Klouzavý limit claude-sub (25/25 za 300m) — automatický fallback vrstvy',
			note: 'Zachovat izolaci git worktree a vyžadovat schválení diffu.',
		});

		// Seed a realistic completed task and a pending INPUT_REQUIRED task
		const sampleDiff = [
			'diff --git a/src/middleware/rateGuard.ts b/src/middleware/rateGuard.ts',
			'--- a/src/middleware/rateGuard.ts',
			'+++ b/src/middleware/rateGuard.ts',
			'@@ -12,2 +12,10 @@ export function checkRateLimit(agentId: string, used: number, max: number) {',
			'+  const utilization = max > 0 ? used / max : 0;',
			'+  if (utilization >= 0.85) {',
			'+    return {',
			'+      allowed: used < max,',
			'+      shouldPreHandoff: true,',
			'+      utilization,',
			'+    };',
			'+  }',
			'   return { allowed: used < max, shouldPreHandoff: false, utilization };',
			' }',
		].join('\n');

		this.saveTask({
			id: 'task-seed-review',
			contextId: ctxAuth,
			state: 'input-required',
			role: 'implementer',
			sourceHarness: 'opencode',
			handledBy: 'opencode-go',
			outputText:
				'Implementován práh 85 % pro prediktivní pre-handoff před vyčerpáním kvóty agenta. Změna byla vytvořena v izolovaném worktree a čeká na schválení.',
			diffText: sampleDiff,
			statusText: 'Čeká na ruční schválení patche (1 změněný soubor).',
			pending: {
				workDir: '/tmp/agent-hub-ws/demo-virtual',
				repoDir: process.cwd(),
				mode: 'virtual',
				isGit: false,
				diff: sampleDiff,
				changedFiles: ['M src/middleware/rateGuard.ts'],
				req: {
					taskId: 'task-seed-review',
					role: 'implementer',
					prompt: 'Přidej prediktivní pre-handoff práh 85 % do rateGuard.ts',
					contextId: ctxAuth,
					sourceHarness: 'opencode',
					isolate: true,
					requireApproval: true,
				},
			},
			history: [
				{
					messageId: 'm-seed-1',
					role: 'user',
					text: 'Přidej prediktivní pre-handoff práh 85 % do rateGuard.ts',
				},
				{
					messageId: 'm-seed-2',
					role: 'agent',
					text: 'Diff připraven v izolovaném worktree a čeká na schválení.',
				},
			],
			updatedAt: new Date().toISOString(),
		});

		this.appendEvent({
			taskId: 'task-seed-review',
			contextId: ctxAuth,
			harness: 'opencode',
			agentId: 'opencode-go',
			eventType: 'sandbox.diff_ready',
			severity: 'warn',
			message:
				'Izolovaný patch připraven ke schválení (TASK_STATE_INPUT_REQUIRED): M src/middleware/rateGuard.ts',
			durationMs: 2640,
			metadata: { changedFiles: ['M src/middleware/rateGuard.ts'], mode: 'worktree' },
		});
	}

	// --- IDEA-29: Configurable Sandbox Runtime (srt, microsandbox, docker, podman, seatbelt, bwrap) ---

	getSandboxConfig(fallback?: Partial<SandboxRuntimeConfig> | null): SandboxRuntimeConfig {
		const row = this.db
			.prepare('SELECT config_json, updated_at FROM sandbox_config WHERE id = ?')
			.get('default') as { config_json: string; updated_at: string } | undefined;
		if (!row) {
			return normalizeSandboxConfig(fallback);
		}
		const parsed = safeJsonParse<Partial<SandboxRuntimeConfig>>(row.config_json, {});
		return normalizeSandboxConfig({ ...parsed, updatedAt: row.updated_at });
	}

	saveSandboxConfig(input: Partial<SandboxRuntimeConfig>): SandboxRuntimeConfig {
		const now = new Date().toISOString();
		const normalized = normalizeSandboxConfig({ ...input, updatedAt: now });
		this.db
			.prepare(`
        INSERT INTO sandbox_config (id, config_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          config_json = excluded.config_json,
          updated_at = excluded.updated_at
      `)
			.run('default', JSON.stringify(normalized), now);

		this.appendEvent({
			harness: 'ui',
			eventType: 'sandbox.config_updated',
			severity: 'info',
			message: `Konfigurace sandboxu uložena: výchozí režim "${normalized.defaultMode}", pořadí auto [${normalized.autoPreference.join(' -> ')}].`,
			metadata: {
				defaultMode: normalized.defaultMode,
				srtEnabled: normalized.srt.enabled,
				microsandboxEnabled: normalized.microsandbox.enabled,
				containerRuntime: normalized.container.runtime,
			},
		});
		return normalized;
	}

	// --- Explicit ToS Multi-Harness Coordination Mode ---

	getTosCoordinationMode(
		fallback: TosCoordinationMode = 'cross-harness-official-cli',
	): TosCoordinationMode {
		const row = this.db
			.prepare('SELECT value_json FROM hub_settings WHERE key = ?')
			.get('tos_coordination_mode') as { value_json: string } | undefined;
		if (!row) return fallback;
		const parsed = safeJsonParse<string | null>(row.value_json, null);
		if (parsed === 'cross-harness-official-cli' || parsed === 'strict-api-only') {
			return parsed;
		}
		return fallback;
	}

	setTosCoordinationMode(mode: TosCoordinationMode): TosCoordinationMode {
		const now = new Date().toISOString();
		this.db
			.prepare(`
        INSERT INTO hub_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at
      `)
			.run('tos_coordination_mode', JSON.stringify(mode), now);

		this.appendEvent({
			harness: 'ui',
			eventType: 'tos.mode_updated',
			severity: 'info',
			message:
				mode === 'cross-harness-official-cli'
					? 'Režim ToS koordinace přepnut na "cross-harness-official-cli" (oficiální CLI napříč harnessy + per-vendor FIFO fronta).'
					: 'Režim ToS koordinace přepnut na "strict-api-only" (paralelní race/council/DAG vyžadují API klíč nebo lokální vrstvu).',
			metadata: { mode },
		});
		return mode;
	}

	// --- IDEA-17: Hierarchical DAG Orchestrator Runs ---

	saveDagRun(run: DagRunRecord): DagRunRecord {
		this.db
			.prepare(`
        INSERT INTO dag_runs (id, objective, context_id, status, result_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          result_json = excluded.result_json
      `)
			.run(run.id, run.objective, run.contextId, run.status, JSON.stringify(run), run.createdAt);
		return run;
	}

	listDagRuns(limit = 15): DagRunRecord[] {
		const rows = this.db
			.prepare('SELECT result_json FROM dag_runs ORDER BY created_at DESC LIMIT ?')
			.all(limit) as Array<{ result_json: string }>;
		return rows
			.map((r) => safeJsonParse<DagRunRecord | null>(r.result_json, null))
			.filter((r): r is DagRunRecord => r !== null);
	}

	getDagRun(id: string): DagRunRecord | null {
		const row = this.db.prepare('SELECT result_json FROM dag_runs WHERE id = ?').get(id) as
			| { result_json: string }
			| undefined;
		return row ? safeJsonParse<DagRunRecord | null>(row.result_json, null) : null;
	}

	// --- IDEA-28: A2A Federation Peers ---

	#mapFederationPeerRow(r: Record<string, unknown>): FederationPeerRecord {
		return {
			id: String(r.id),
			name: String(r.name),
			url: String(r.url),
			roles: safeJsonParse<string[]>(r.roles_json, ['scout']),
			authMode: (String(r.auth_mode) as FederationPeerRecord['authMode']) || 'none',
			authEnvVar: r.auth_env_var ? String(r.auth_env_var) : null,
			enabled: Number(r.enabled ?? 1) === 1,
			timeoutMs: Number(r.timeout_ms ?? 12000),
			lastHealthStatus:
				(String(r.last_health_status) as FederationPeerRecord['lastHealthStatus']) || 'unknown',
			lastLatencyMs:
				r.last_latency_ms === null || r.last_latency_ms === undefined
					? null
					: Number(r.last_latency_ms),
			lastAgentCardName: r.last_agent_card_name ? String(r.last_agent_card_name) : null,
			lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null,
			lastError: r.last_error ? String(r.last_error) : null,
			updatedAt: String(r.updated_at),
		};
	}

	listFederationPeers(): FederationPeerRecord[] {
		const rows = this.db
			.prepare('SELECT * FROM federation_peers ORDER BY updated_at DESC, name ASC')
			.all() as Array<Record<string, unknown>>;
		return rows.map((r) => this.#mapFederationPeerRow(r));
	}

	getFederationPeer(id: string): FederationPeerRecord | null {
		const row = this.db.prepare('SELECT * FROM federation_peers WHERE id = ?').get(id) as
			| Record<string, unknown>
			| undefined;
		return row ? this.#mapFederationPeerRow(row) : null;
	}

	upsertFederationPeer(input: {
		id?: string;
		name: string;
		url: string;
		roles: string[];
		authMode: 'none' | 'bearer' | 'mtls';
		authEnvVar?: string | null;
		enabled?: boolean;
		timeoutMs?: number;
	}): FederationPeerRecord {
		const id = input.id?.trim() || `peer-${randomUUID().slice(0, 8)}`;
		const now = new Date().toISOString();
		const roles = [...new Set(input.roles.map((r) => r.trim()).filter(Boolean))];
		const enabled = input.enabled !== false;
		const timeoutMs = Math.min(60_000, Math.max(1500, input.timeoutMs ?? 12_000));

		this.db
			.prepare(`
        INSERT INTO federation_peers (
          id, name, url, roles_json, auth_mode, auth_env_var, enabled, timeout_ms, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          url = excluded.url,
          roles_json = excluded.roles_json,
          auth_mode = excluded.auth_mode,
          auth_env_var = excluded.auth_env_var,
          enabled = excluded.enabled,
          timeout_ms = excluded.timeout_ms,
          updated_at = excluded.updated_at
      `)
			.run(
				id,
				input.name.trim(),
				input.url.trim(),
				JSON.stringify(roles),
				input.authMode,
				input.authEnvVar ?? null,
				enabled ? 1 : 0,
				timeoutMs,
				now,
			);

		this.appendEvent({
			harness: 'a2a',
			eventType: 'federation.peer_saved',
			severity: 'info',
			message: `Uložen federovaný A2A peer "${input.name.trim()}" (${input.url.trim()}, auth: ${input.authMode}).`,
			metadata: { peerId: id, roles, authMode: input.authMode, enabled },
		});

		const saved = this.getFederationPeer(id);
		if (!saved) {
			throw new Error(`Nepodařilo se načíst uložený A2A peer "${id}".`);
		}
		return saved;
	}

	deleteFederationPeer(id: string): boolean {
		const res = this.db.prepare('DELETE FROM federation_peers WHERE id = ?').run(id);
		if (Number(res.changes ?? 0) > 0) {
			this.appendEvent({
				harness: 'a2a',
				eventType: 'federation.peer_deleted',
				severity: 'warn',
				message: `Odstraněn federovaný A2A peer "${id}".`,
				metadata: { peerId: id },
			});
			return true;
		}
		return false;
	}

	updateFederationPeerHealth(health: FederationPeerHealth): FederationPeerRecord | null {
		this.db
			.prepare(`
        UPDATE federation_peers
        SET last_health_status = ?,
            last_latency_ms = ?,
            last_agent_card_name = ?,
            last_checked_at = ?,
            last_error = ?
        WHERE id = ?
      `)
			.run(
				health.status,
				health.latencyMs,
				health.agentCardName,
				health.checkedAt,
				health.error,
				health.peerId,
			);
		return this.getFederationPeer(health.peerId);
	}

	// --- Layer 2 Runtime Catalog TTL Cache ---

	getRuntimeCatalogCache(runtimeId: RuntimeId, nowMs = Date.now()): RuntimeCatalogSnapshot | null {
		const row = this.db
			.prepare('SELECT * FROM runtime_catalog_cache WHERE runtime_id = ?')
			.get(runtimeId) as
			| {
					runtime_id: string;
					models_json: string;
					entries_json: string;
					fetched_at: string;
					ttl_ms: number;
					source: string;
			  }
			| undefined;
		if (!row) return null;

		const models = safeJsonParse<string[]>(row.models_json, []);
		const entries = safeJsonParse<RuntimeCatalogModelEntry[]>(row.entries_json, []);
		const fetchedMs = Date.parse(row.fetched_at);
		const ttlMs = Number(row.ttl_ms ?? 0);
		const stale = Number.isNaN(fetchedMs) || ttlMs <= 0 || nowMs - fetchedMs >= ttlMs;

		return {
			runtimeId: row.runtime_id as RuntimeId,
			models,
			entries,
			fetchedAt: row.fetched_at,
			ttlMs,
			source: 'cache',
			stale,
			error: null,
		};
	}

	// --- Isolated Coordinator Context (worker_runs, provenance_ledger, review_rounds) ---

	recordWorkerRun(input: RecordWorkerRunInput): WorkerRunRecord {
		const id = input.id?.trim() || `run-${randomUUID()}`;
		const now = new Date().toISOString();

		const promptRed = redactSecrets(input.prompt);
		const stdoutRed = redactSecrets(input.stdout ?? '');
		const stderrRed = redactSecrets(input.stderr ?? '');
		const totalRedactions =
			promptRed.totalRedacted + stdoutRed.totalRedacted + stderrRed.totalRedacted;

		const promptCap = capTranscriptBytes(promptRed.redacted);
		const stdoutCap = capTranscriptBytes(stdoutRed.redacted);
		const stderrCap = capTranscriptBytes(stderrRed.redacted);
		const toolSummaries = (input.toolSummaries ?? []).map((t) => redactSecrets(t).redacted);

		const record: WorkerRunRecord = {
			id,
			taskId: input.taskId,
			dagRunId: input.dagRunId ?? null,
			parentRunId: input.parentRunId ?? null,
			contextId: input.contextId,
			role: input.role ?? null,
			agentId: input.agentId,
			route: input.route ?? 'ephemeral',
			contextMode: input.contextMode ?? 'minimal_handoff',
			depth: input.depth ?? 0,
			hop: input.hop ?? 0,
			status: input.status,
			prompt: promptCap.text,
			stdout: stdoutCap.text,
			stderr: stderrCap.text,
			stdoutTruncated: stdoutCap.truncated,
			stderrTruncated: stderrCap.truncated,
			dlpRedactions: totalRedactions,
			toolSummaries,
			exitCode: input.exitCode ?? null,
			durationMs: Math.max(0, Math.trunc(input.durationMs ?? 0)),
			artifactPaths: input.artifactPaths ?? [],
			createdAt: now,
		};

		this.db
			.prepare(`
        INSERT INTO worker_runs (
          id, task_id, dag_run_id, parent_run_id, context_id, role, agent_id,
          route, context_mode, depth, hop, status, prompt, stdout, stderr,
          stdout_truncated, stderr_truncated, dlp_redactions, tool_summaries_json,
          exit_code, duration_ms, artifact_paths_json, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
			.run(
				record.id,
				record.taskId,
				record.dagRunId,
				record.parentRunId,
				record.contextId,
				record.role,
				record.agentId,
				record.route,
				record.contextMode,
				record.depth,
				record.hop,
				record.status,
				record.prompt,
				record.stdout,
				record.stderr,
				record.stdoutTruncated ? 1 : 0,
				record.stderrTruncated ? 1 : 0,
				record.dlpRedactions,
				JSON.stringify(record.toolSummaries),
				record.exitCode,
				record.durationMs,
				JSON.stringify(record.artifactPaths),
				record.createdAt,
			);

		if (totalRedactions > 0) {
			this.appendEvent({
				taskId: record.taskId,
				contextId: record.contextId,
				harness: 'mcp',
				agentId: record.agentId,
				eventType: 'dlp.worker_run_redacted',
				severity: 'warn',
				message: `DLP guard redigoval ${totalRedactions} tajemství v worker_run ${record.id.slice(0, 12)}.`,
				extraDlpRedactions: totalRedactions,
			});
		}

		return record;
	}

	/** Starts a worker run in `'running'` state before spawning its external process or API call. */
	startWorkerRun(input: Omit<RecordWorkerRunInput, 'status'>): WorkerRunRecord {
		return this.recordWorkerRun({ ...input, status: 'running' });
	}

	/** Finalizes an in-flight `'running'` worker run with outputs, exit status, and DLP redactions. */
	completeWorkerRun(
		id: string,
		update: {
			status: Exclude<WorkerRunStatus, 'running'>;
			stdout?: string;
			stderr?: string;
			toolSummaries?: string[];
			exitCode?: number | null;
			durationMs?: number;
			artifactPaths?: string[];
		},
	): WorkerRunRecord | null {
		const existing = this.db
			.prepare('SELECT task_id, context_id, agent_id, dlp_redactions FROM worker_runs WHERE id = ?')
			.get(id) as
			| { task_id: string; context_id: string; agent_id: string; dlp_redactions: number }
			| undefined;
		if (!existing) return null;

		const stdoutRed = redactSecrets(update.stdout ?? '');
		const stderrRed = redactSecrets(update.stderr ?? '');
		const newRedactions = stdoutRed.totalRedacted + stderrRed.totalRedacted;
		const totalRedactions = Number(existing.dlp_redactions ?? 0) + newRedactions;

		const stdoutCap = capTranscriptBytes(stdoutRed.redacted);
		const stderrCap = capTranscriptBytes(stderrRed.redacted);
		const toolSummaries = (update.toolSummaries ?? []).map((t) => redactSecrets(t).redacted);

		this.db
			.prepare(`
        UPDATE worker_runs
        SET status = ?,
            stdout = ?,
            stderr = ?,
            stdout_truncated = ?,
            stderr_truncated = ?,
            dlp_redactions = ?,
            tool_summaries_json = ?,
            exit_code = ?,
            duration_ms = ?,
            artifact_paths_json = ?
        WHERE id = ?
      `)
			.run(
				update.status,
				stdoutCap.text,
				stderrCap.text,
				stdoutCap.truncated ? 1 : 0,
				stderrCap.truncated ? 1 : 0,
				totalRedactions,
				JSON.stringify(toolSummaries),
				update.exitCode ?? null,
				Math.max(0, Math.trunc(update.durationMs ?? 0)),
				JSON.stringify(update.artifactPaths ?? []),
				id,
			);

		if (newRedactions > 0) {
			this.appendEvent({
				taskId: existing.task_id,
				contextId: existing.context_id,
				harness: 'mcp',
				agentId: existing.agent_id,
				eventType: 'dlp.worker_run_redacted',
				severity: 'warn',
				message: `DLP guard redigoval ${newRedactions} tajemství ve výstupu worker_run ${id.slice(0, 12)}.`,
				extraDlpRedactions: newRedactions,
			});
		}

		return this.getWorkerRun(id);
	}

	getWorkerRun(id: string): WorkerRunRecord | null {
		const row = this.db.prepare('SELECT * FROM worker_runs WHERE id = ?').get(id) as
			| Record<string, unknown>
			| undefined;
		return row ? this.#hydrateWorkerRun(row) : null;
	}

	/** Counts all worker runs belonging to a root task tree via recursive CTE over `parent_run_id`. */
	countNestedRunsForRootTask(rootTaskId: string): number {
		const row = this.db
			.prepare(`
        WITH RECURSIVE tree(id) AS (
          SELECT id FROM worker_runs WHERE task_id = ?
          UNION ALL
          SELECT w.id FROM worker_runs w JOIN tree t ON w.parent_run_id = t.id
        )
        SELECT COUNT(DISTINCT id) AS cnt FROM tree
      `)
			.get(rootTaskId) as { cnt?: number } | undefined;
		return Number(row?.cnt ?? 0);
	}

	/** Marks orphaned `'running'` worker runs from an interrupted daemon process as `'failed'`. */
	recoverStaleRunningWorkerRuns(): number {
		const info = this.db
			.prepare(`
        UPDATE worker_runs
        SET status = 'failed',
            stderr = CASE
              WHEN stderr = '' THEN 'Interrupted by daemon restart'
              ELSE stderr || char(10) || 'Interrupted by daemon restart'
            END
        WHERE status = 'running'
      `)
			.run();
		return Number(info.changes ?? 0);
	}

	#hydrateWorkerRun(row: Record<string, unknown>): WorkerRunRecord {
		return {
			id: String(row.id),
			taskId: String(row.task_id),
			dagRunId: row.dag_run_id ? String(row.dag_run_id) : null,
			parentRunId: row.parent_run_id ? String(row.parent_run_id) : null,
			contextId: String(row.context_id),
			role: row.role ? String(row.role) : null,
			agentId: String(row.agent_id),
			route: String(row.route) as ExecutionRoute,
			contextMode: String(row.context_mode) as ContextMode,
			depth: Number(row.depth ?? 0),
			hop: Number(row.hop ?? 0),
			status: String(row.status) as WorkerRunRecord['status'],
			prompt: String(row.prompt ?? ''),
			stdout: String(row.stdout ?? ''),
			stderr: String(row.stderr ?? ''),
			stdoutTruncated: Number(row.stdout_truncated ?? 0) === 1,
			stderrTruncated: Number(row.stderr_truncated ?? 0) === 1,
			dlpRedactions: Number(row.dlp_redactions ?? 0),
			toolSummaries: safeJsonParse<string[]>(row.tool_summaries_json, []),
			exitCode:
				row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
			durationMs: Number(row.duration_ms ?? 0),
			artifactPaths: safeJsonParse<string[]>(row.artifact_paths_json, []),
			createdAt: String(row.created_at),
		};
	}

	listWorkerRuns(filter: {
		taskId?: string;
		runId?: string;
		dagRunId?: string;
		contextId?: string;
		limit?: number;
	}): WorkerRunRecord[] {
		const where: string[] = [];
		const args: Array<string | number> = [];
		if (filter.runId) {
			where.push('id = ?');
			args.push(filter.runId);
		}
		if (filter.taskId) {
			where.push('task_id = ?');
			args.push(filter.taskId);
		}
		if (filter.dagRunId) {
			where.push('dag_run_id = ?');
			args.push(filter.dagRunId);
		}
		if (filter.contextId) {
			where.push('context_id = ?');
			args.push(filter.contextId);
		}
		const sql = `SELECT * FROM worker_runs ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, hop ASC LIMIT ?`;
		args.push(Math.min(200, Math.max(1, filter.limit ?? 50)));
		const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
		return rows.map((r) => this.#hydrateWorkerRun(r));
	}

	recordProvenance(input: RecordProvenanceInput): ProvenanceLedgerRecord {
		const id = input.id?.trim() || `prov-${randomUUID()}`;
		const now = new Date().toISOString();
		const record: ProvenanceLedgerRecord = {
			id,
			workerRunId: input.workerRunId,
			taskId: input.taskId,
			dagRunId: input.dagRunId ?? null,
			artifactRef: input.artifactRef ?? null,
			model: input.model,
			family: input.family,
			tier: input.tier,
			effort: input.effort,
			runtime: input.runtime,
			harness: input.harness,
			agentId: input.agentId,
			hop: input.hop ?? 0,
			fallbackChain: input.fallbackChain ?? [],
			createdAt: now,
		};

		this.db
			.prepare(`
        INSERT INTO provenance_ledger (
          id, worker_run_id, task_id, dag_run_id, artifact_ref,
          model, family, tier, effort, runtime, harness, agent_id, hop,
          fallback_chain_json, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
			.run(
				record.id,
				record.workerRunId,
				record.taskId,
				record.dagRunId,
				record.artifactRef,
				record.model,
				record.family,
				record.tier,
				record.effort,
				record.runtime,
				record.harness,
				record.agentId,
				record.hop,
				JSON.stringify(record.fallbackChain),
				record.createdAt,
			);

		return record;
	}

	listProvenance(filter: {
		taskId?: string;
		workerRunId?: string;
		dagRunId?: string;
	}): ProvenanceLedgerRecord[] {
		const where: string[] = [];
		const args: string[] = [];
		if (filter.workerRunId) {
			where.push('worker_run_id = ?');
			args.push(filter.workerRunId);
		}
		if (filter.taskId) {
			where.push('task_id = ?');
			args.push(filter.taskId);
		}
		if (filter.dagRunId) {
			where.push('dag_run_id = ?');
			args.push(filter.dagRunId);
		}
		const sql = `SELECT * FROM provenance_ledger ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, hop ASC`;
		const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			id: String(r.id),
			workerRunId: String(r.worker_run_id),
			taskId: String(r.task_id),
			dagRunId: r.dag_run_id ? String(r.dag_run_id) : null,
			artifactRef: r.artifact_ref ? String(r.artifact_ref) : null,
			model: String(r.model),
			family: String(r.family),
			tier: String(r.tier) as ModelTier,
			effort: String(r.effort) as EffortLevel,
			runtime: String(r.runtime) as RuntimeId,
			harness: String(r.harness) as HarnessId,
			agentId: String(r.agent_id),
			hop: Number(r.hop ?? 0),
			fallbackChain: safeJsonParse<string[]>(r.fallback_chain_json, []),
			createdAt: String(r.created_at),
		}));
	}

	createReviewRound(input: CreateReviewRoundInput): ReviewRoundRecord {
		const id = input.id?.trim() || `rev-${randomUUID()}`;
		const now = new Date().toISOString();
		const record: ReviewRoundRecord = {
			id,
			taskId: input.taskId,
			dagRunId: input.dagRunId ?? null,
			roundIndex: input.roundIndex,
			pattern: input.pattern,
			status: input.status ?? 'in_progress',
			anonymizationMap: input.anonymizationMap ?? {},
			jurorScores: input.jurorScores ?? [],
			evidence: input.evidence ?? [],
			unresolvedDisagreement: Boolean(input.unresolvedDisagreement),
			createdAt: now,
			updatedAt: now,
		};

		this.db
			.prepare(`
        INSERT INTO review_rounds (
          id, task_id, dag_run_id, round_index, pattern, status,
          anonymization_map_json, juror_scores_json, evidence_json,
          unresolved_disagreement, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
			.run(
				record.id,
				record.taskId,
				record.dagRunId,
				record.roundIndex,
				record.pattern,
				record.status,
				JSON.stringify(record.anonymizationMap ?? {}),
				JSON.stringify(record.jurorScores),
				JSON.stringify(record.evidence),
				record.unresolvedDisagreement ? 1 : 0,
				record.createdAt,
				record.updatedAt,
			);

		return record;
	}

	updateReviewRound(id: string, patch: UpdateReviewRoundInput): ReviewRoundRecord | null {
		const existing = this.db.prepare('SELECT * FROM review_rounds WHERE id = ?').get(id) as
			| Record<string, unknown>
			| undefined;
		if (!existing) return null;

		const updatedAt = new Date().toISOString();
		const status = patch.status ?? (String(existing.status) as ReviewRoundStatus);
		const jurorScores =
			patch.jurorScores ?? safeJsonParse<ReviewRoundJurorScore[]>(existing.juror_scores_json, []);
		const evidence =
			patch.evidence ?? safeJsonParse<ReviewRoundRecord['evidence']>(existing.evidence_json, []);
		const unresolvedDisagreement =
			patch.unresolvedDisagreement !== undefined
				? patch.unresolvedDisagreement
				: Number(existing.unresolved_disagreement ?? 0) === 1;

		this.db
			.prepare(`
        UPDATE review_rounds
        SET status = ?,
            juror_scores_json = ?,
            evidence_json = ?,
            unresolved_disagreement = ?,
            updated_at = ?
        WHERE id = ?
      `)
			.run(
				status,
				JSON.stringify(jurorScores),
				JSON.stringify(evidence),
				unresolvedDisagreement ? 1 : 0,
				updatedAt,
				id,
			);

		const row = this.db.prepare('SELECT * FROM review_rounds WHERE id = ?').get(id) as Record<
			string,
			unknown
		>;
		return this.#hydrateReviewRound(row);
	}

	#hydrateReviewRound(row: Record<string, unknown>): ReviewRoundRecord {
		return {
			id: String(row.id),
			taskId: String(row.task_id),
			dagRunId: row.dag_run_id ? String(row.dag_run_id) : null,
			roundIndex: Number(row.round_index) === 2 ? 2 : 1,
			pattern: String(row.pattern) as ReviewRoundPattern,
			status: String(row.status) as ReviewRoundStatus,
			anonymizationMap: safeJsonParse<Record<string, string>>(row.anonymization_map_json, {}),
			jurorScores: safeJsonParse<ReviewRoundJurorScore[]>(row.juror_scores_json, []),
			evidence: safeJsonParse<ReviewRoundRecord['evidence']>(row.evidence_json, []),
			unresolvedDisagreement: Number(row.unresolved_disagreement ?? 0) === 1,
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	listReviewRounds(filter: {
		taskId?: string;
		dagRunId?: string;
		status?: ReviewRoundStatus;
	}): ReviewRoundRecord[] {
		const where: string[] = [];
		const args: string[] = [];
		if (filter.taskId) {
			where.push('task_id = ?');
			args.push(filter.taskId);
		}
		if (filter.dagRunId) {
			where.push('dag_run_id = ?');
			args.push(filter.dagRunId);
		}
		if (filter.status) {
			where.push('status = ?');
			args.push(filter.status);
		}
		const sql = `SELECT * FROM review_rounds ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY round_index ASC, created_at ASC`;
		const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
		return rows.map((r) => this.#hydrateReviewRound(r));
	}

	hasActiveBlindReviewRound(taskId: string): boolean {
		const row = this.db
			.prepare("SELECT 1 FROM review_rounds WHERE task_id = ? AND status = 'in_progress' LIMIT 1")
			.get(taskId);
		return Boolean(row);
	}

	listActiveBlindReviewTaskIds(): string[] {
		const rows = this.db
			.prepare("SELECT DISTINCT task_id FROM review_rounds WHERE status = 'in_progress'")
			.all() as Array<{ task_id: string }>;
		return rows.map((r) => r.task_id);
	}

	pruneWorkerRuns(opts?: { maxRuns?: number; maxAgeDays?: number }): {
		deletedRuns: number;
		deletedProvenance: number;
	} {
		const maxRuns = Math.max(1, opts?.maxRuns ?? 500);
		const maxAgeDays = Math.max(1, opts?.maxAgeDays ?? 30);
		const cutoffIso = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();

		const delByAge = this.db.prepare('DELETE FROM worker_runs WHERE created_at < ?').run(cutoffIso);
		const delByCount = this.db
			.prepare(`
        DELETE FROM worker_runs
        WHERE id NOT IN (
          SELECT id FROM worker_runs ORDER BY created_at DESC LIMIT ?
        )
      `)
			.run(maxRuns);
		const delProv = this.db
			.prepare(
				'DELETE FROM provenance_ledger WHERE worker_run_id NOT IN (SELECT id FROM worker_runs)',
			)
			.run();

		return {
			deletedRuns: Number(delByAge.changes ?? 0) + Number(delByCount.changes ?? 0),
			deletedProvenance: Number(delProv.changes ?? 0),
		};
	}

	listTaskSummaries(opts?: {
		limit?: number;
		state?: TaskState;
		contextId?: string;
	}): TaskListItem[] {
		const limit = Math.min(100, Math.max(1, opts?.limit ?? 20));
		const where: string[] = [];
		const args: Array<string | number> = [];
		if (opts?.state) {
			where.push('state = ?');
			args.push(opts.state);
		}
		if (opts?.contextId) {
			where.push('context_id = ?');
			args.push(opts.contextId);
		}
		args.push(limit);

		const rows = this.db
			.prepare(
				`SELECT * FROM tasks ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`,
			)
			.all(...args) as Array<Record<string, unknown>>;

		const activeBlindSet = new Set(this.listActiveBlindReviewTaskIds());
		const countRunsStmt = this.db.prepare(
			'SELECT COUNT(*) AS cnt FROM worker_runs WHERE task_id = ?',
		);

		return rows.map((row) => {
			const t = this.#hydrateTask(row);
			const runsCount = Number((countRunsStmt.get(t.id) as { cnt?: number })?.cnt ?? 0);
			const changedFilesCount =
				t.pending?.changedFiles.length
				?? (t.diffText ? parseUnifiedDiffHunks(t.diffText).length : 0);
			const escalationReason =
				t.state === 'input-required'
					? t.pending?.gateReport && !t.pending.gateReport.passed
						? 'high_risk_gate'
						: 'patch_approval'
					: null;
			return {
				taskId: t.id,
				contextId: t.contextId,
				state: t.state,
				role: t.role,
				escalationReason,
				changedFilesCount,
				runsCount,
				blindReviewActive: activeBlindSet.has(t.id),
				updatedAt: t.updatedAt,
			};
		});
	}

	inspectTask(options: TaskInspectOptions): TaskInspectResult | null {
		let resolvedTaskId = options.taskId?.trim() || undefined;
		let resolvedDagRunId = options.dagRunId?.trim() || undefined;
		const runIdFilter = options.runId?.trim() || undefined;

		if (runIdFilter && !resolvedTaskId) {
			const runRow = this.db
				.prepare('SELECT task_id, dag_run_id FROM worker_runs WHERE id = ?')
				.get(runIdFilter) as { task_id?: string; dag_run_id?: string | null } | undefined;
			if (!runRow?.task_id) return null;
			resolvedTaskId = runRow.task_id;
			if (!resolvedDagRunId && runRow.dag_run_id) {
				resolvedDagRunId = runRow.dag_run_id;
			}
		}

		const task = resolvedTaskId ? this.getTask(resolvedTaskId) : null;
		const dagRun = resolvedDagRunId ? this.getDagRun(resolvedDagRunId) : null;
		if (!task && !dagRun && !resolvedTaskId && !resolvedDagRunId) return null;

		const targetTaskId = task?.id ?? resolvedTaskId ?? dagRun?.id ?? '';
		const runs = this.listWorkerRuns({
			taskId: task?.id ?? resolvedTaskId,
			runId: runIdFilter,
			dagRunId: resolvedDagRunId,
		});
		if (!task && !dagRun && runs.length === 0) return null;

		const rounds = this.listReviewRounds({
			taskId: task?.id ?? resolvedTaskId,
			dagRunId: resolvedDagRunId,
		});
		const blindReviewActive = rounds.some((r) => r.status === 'in_progress');
		const provenanceRedacted = Boolean(options.enforceBlindLock && blindReviewActive);

		const rawDiffFull = task?.pending?.diff || task?.diffText || '';
		const allFiles = rawDiffFull ? parseUnifiedDiffHunks(rawDiffFull) : [];
		const changedFiles =
			task?.pending?.changedFiles
			?? (dagRun
				? [...new Set(dagRun.nodeResults.flatMap((n) => n.changedFiles))]
				: allFiles.map((f) => f.filePath));

		const out: TaskInspectResult = {
			taskId: targetTaskId,
			contextId: task?.contextId ?? dagRun?.contextId ?? runs[0]?.contextId ?? '',
			dagRunId: resolvedDagRunId ?? runs[0]?.dagRunId ?? null,
			state: task?.state ?? (dagRun?.status === 'completed' ? 'completed' : 'failed'),
			role: task?.role ?? (dagRun ? 'orchestrator' : (runs[0]?.role ?? null)),
			statusText: task?.statusText ?? (dagRun ? dagRun.status : ''),
			changedFiles,
			updatedAt:
				task?.updatedAt ?? dagRun?.createdAt ?? runs[0]?.createdAt ?? new Date().toISOString(),
			blindReviewActive,
			provenanceRedacted,
		};

		if (options.includeRuns || options.includeTranscript) {
			const offset = Math.max(0, Math.trunc(options.transcriptOffset ?? 0));
			const limit = Math.min(65_536, Math.max(256, Math.trunc(options.transcriptLimit ?? 8192)));
			out.runs = runs.map((run) => {
				const { stdout, stderr, toolSummaries, ...meta } = run;
				const safeMeta = provenanceRedacted ? { ...meta, agentId: '[redacted]' } : meta;
				if (!options.includeTranscript) {
					return safeMeta;
				}
				const stdoutBuf = Buffer.from(stdout, 'utf8');
				const stderrBuf = Buffer.from(stderr, 'utf8');
				const stdoutSlice = stdoutBuf.subarray(offset, offset + limit).toString('utf8');
				const stderrSlice = stderrBuf.subarray(offset, offset + limit).toString('utf8');
				const hasMore =
					offset + limit < stdoutBuf.byteLength || offset + limit < stderrBuf.byteLength;
				return {
					...safeMeta,
					transcript: {
						stdoutSlice,
						stderrSlice,
						totalStdoutBytes: stdoutBuf.byteLength,
						totalStderrBytes: stderrBuf.byteLength,
						offset,
						limit,
						hasMore,
						toolSummaries,
					},
				};
			});
		}

		if (options.includeDiff) {
			const filterPath = options.filePath?.trim() || null;
			const filteredFiles = filterPath
				? allFiles.filter((f) => f.filePath === filterPath || f.filePath.endsWith(filterPath))
				: allFiles;
			out.diff = {
				filePathFilter: filterPath,
				rawDiff: rawDiffFull,
				files: filteredFiles,
			};
		}

		if (options.includeProvenance) {
			out.provenance = provenanceRedacted
				? []
				: this.listProvenance({
						taskId: task?.id ?? resolvedTaskId,
						workerRunId: runIdFilter,
						dagRunId: resolvedDagRunId,
					});
		}

		if (options.includeReviews) {
			out.reviews = provenanceRedacted
				? rounds.map((r) => ({ ...r, anonymizationMap: null }))
				: rounds;
		}

		return out;
	}

	buildStructuredStatus(cfgDoc: HubConfig, resetMessage: string | null = null) {
		const now = Date.now();
		const runtime = getRuntimeContext();
		const roleProfiles = Object.entries(cfgDoc.roleProfiles).map(([name, c]) => {
			const strategy = c.strategy ?? 'fallback';
			const targets = strategy === 'council' ? (c.members ?? []) : (c.backends ?? []);
			return {
				name,
				strategy,
				targets,
				isolate: Boolean(c.isolate),
				requireApproval: Boolean(c.requireApproval),
			};
		});

		const quotas = Object.entries(cfgDoc.backends)
			.filter(([, cfg]) => Boolean(cfg.quota))
			.map(([agentId, cfg]) => {
				const q = this.checkQuota(agentId, cfg.quota);
				return {
					agentId,
					harness: cfg.harness,
					used: q.used,
					max: q.max,
					windowMinutes: q.windowMinutes,
					allowed: q.allowed,
				};
			});

		const breakers = this.listBreakers().map((b) => ({
			key: b.key,
			status:
				b.open_until > now
					? `OPEN (${Math.ceil((b.open_until - now) / 1000)}s)`
					: b.open_until > 0
						? 'HALF-OPEN'
						: 'CLOSED (s chybou)',
			trips: b.trips,
			lastError: b.last_error,
		}));

		const telemetry24h = this.getTelemetrySummary(24).map((s) => ({
			agentId: s.agent_id,
			model: s.model ?? null,
			okCount: s.ok_count,
			total: s.total,
			avgDurationMs: s.avg_dur_ms,
		}));

		const countTable = (table: string, whereClause = ''): number =>
			Number(
				(
					this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} ${whereClause}`).get() as
						| { cnt?: number }
						| undefined
				)?.cnt ?? 0,
			);

		return {
			resetMessage,
			dbPath: this.dbPath,
			nodeVersion: process.version,
			selfAgent: runtime.selfAgent || null,
			depth: runtime.depth,
			maxDepth: cfgDoc.defaults.maxDepth,
			roleProfiles,
			quotas,
			breakers,
			telemetry24h,
			counts: {
				memories: countTable('memories'),
				events: countTable('events'),
				tasks: countTable('tasks'),
				workerRuns: countTable('worker_runs'),
				pendingApprovals: countTable('tasks', "WHERE state = 'input-required'"),
			},
		};
	}

	setRuntimeCatalogCache(snapshot: RuntimeCatalogSnapshot): RuntimeCatalogSnapshot {
		const models = [...new Set(snapshot.models)];
		const entries = snapshot.entries ?? models.map((id) => ({ id }));
		this.db
			.prepare(`
        INSERT INTO runtime_catalog_cache (
          runtime_id, models_json, entries_json, fetched_at, ttl_ms, source
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(runtime_id) DO UPDATE SET
          models_json = excluded.models_json,
          entries_json = excluded.entries_json,
          fetched_at = excluded.fetched_at,
          ttl_ms = excluded.ttl_ms,
          source = excluded.source
      `)
			.run(
				snapshot.runtimeId,
				JSON.stringify(models),
				JSON.stringify(entries),
				snapshot.fetchedAt,
				Math.max(0, Math.trunc(snapshot.ttlMs)),
				snapshot.source,
			);
		return {
			...snapshot,
			models,
			entries,
		};
	}

	clearRuntimeCatalogCache(runtimeId?: RuntimeId): void {
		if (runtimeId) {
			this.db.prepare('DELETE FROM runtime_catalog_cache WHERE runtime_id = ?').run(runtimeId);
		} else {
			this.db.exec('DELETE FROM runtime_catalog_cache');
		}
	}
}

function getGitHeadShort(repoDir: string): string | null {
	try {
		const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
			cwd: repoDir,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 3000,
		}).trim();
		return out || null;
	} catch {
		return null;
	}
}

function getChangedFilesSinceCommit(repoDir: string, commitSha: string): Set<string> {
	if (!/^[a-f0-9]{6,40}$/i.test(commitSha)) return new Set();
	try {
		const out = execFileSync('git', ['diff', '--name-only', `${commitSha}..HEAD`], {
			cwd: repoDir,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 4000,
		});
		return new Set(
			out
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter(Boolean),
		);
	} catch {
		return new Set();
	}
}

const MAX_TRANSCRIPT_BYTES = 256 * 1024;

function capTranscriptBytes(
	text: string,
	maxBytes = MAX_TRANSCRIPT_BYTES,
): { text: string; truncated: boolean } {
	const buf = Buffer.from(text, 'utf8');
	if (buf.byteLength <= maxBytes) {
		return { text, truncated: false };
	}
	const markerReserve = 96;
	const half = Math.max(64, Math.floor((maxBytes - markerReserve) / 2));
	const head = buf
		.subarray(0, half)
		.toString('utf8')
		.replace(/\uFFFD+$/, '');
	const tail = buf
		.subarray(buf.byteLength - half)
		.toString('utf8')
		.replace(/^\uFFFD+/, '');
	const omitted =
		buf.byteLength - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8');
	return {
		text: `${head}\n\n...[truncated ${Math.max(0, omitted)} bytes]...\n\n${tail}`,
		truncated: true,
	};
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== 'string') return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

export const store = new HubStore();
export function hasConfigFile(configPath = getDefaultConfigPath()): boolean {
	return existsSync(configPath);
}
export function getDefaultDbDir(): string {
	return join(process.cwd(), 'data');
}
