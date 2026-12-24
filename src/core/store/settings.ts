import { randomUUID } from 'node:crypto';
import { DEFAULT_ROUTING_POLICIES } from '../policies';
import { computeNextCronRun } from '../scheduler';
import { redactSecrets } from '../security';
import { safeJsonParse } from './json';
import { LimitStore } from './limits';
import type {
	FederationPeerHealth,
	FederationPeerRecord,
	RoutingPolicyRule,
	RuntimeCatalogModelEntry,
	RuntimeCatalogSnapshot,
	RuntimeId,
	ScheduledJobRecord,
	ShadowBenchmarkResult,
	TosCoordinationMode,
} from '../types';

/** What the user or the hub sets: policies, scheduled jobs, terms mode, federation peers. Also benchmarks and model catalogs. */
export abstract class SettingsStore extends LimitStore {
	// --- Routing Policy DSL Persistence ---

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
			message: `Saved routing policy "${full.name}" (priority ${full.priority}, role ${full.targetRole ?? 'default'}).`,
			metadata: { policyId: full.id, fileGlobs: full.fileGlobs },
		});
		return full;
	}

	deleteRoutingPolicy(id: string): boolean {
		const res = this.db.prepare('DELETE FROM routing_policies WHERE id = ?').run(id);
		return Number(res.changes) > 0;
	}

	// --- Autonomous Scheduled Jobs (Cron & Git Hooks) ---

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
				name: 'Nightly memory & dependency audit',
				triggerType: 'cron',
				cronExpr: '0 2 * * *',
				gitHook: null,
				role: 'scout',
				prompt: 'Check stale entries in unified memory and summarize project status.',
				enabled: false,
				nextRunAt: computeNextCronRun('0 2 * * *'),
			},
			{
				id: 'job-prepush-reviewer',
				name: 'Pre-push security review',
				triggerType: 'git-hook',
				cronExpr: null,
				gitHook: 'pre-push',
				role: 'reviewer',
				prompt: 'Assess security impact of pending changes before pushing commits.',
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
		const base = {
			id: String(r.id),
			name: String(r.name),
			role: String(r.role),
			prompt: String(r.prompt),
			enabled: Number(r.enabled) === 1,
			lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
			lastStatus: String(r.last_status || 'idle') as 'idle' | 'ok' | 'error',
			lastOutput: String(r.last_output ?? ''),
			updatedAt: String(r.updated_at),
		};
		if (String(r.trigger_type) === 'git-hook') {
			const hook = String(r.git_hook || 'pre-push') as 'pre-commit' | 'pre-push' | 'post-merge';
			return {
				...base,
				triggerType: 'git-hook',
				cronExpr: null,
				gitHook: hook,
				nextRunAt: null,
			};
		}
		return {
			...base,
			triggerType: 'cron',
			cronExpr: r.cron_expr ? String(r.cron_expr) : '0 * * * *',
			gitHook: null,
			nextRunAt: r.next_run_at ? String(r.next_run_at) : null,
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
			throw new Error(`Scheduled job "${id}" could not be saved.`);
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
			message: `Scheduled job ${id} completed (${status}).`,
			metadata: { jobId: id, nextRunAt },
		});
	}

	// --- Shadow A/B Benchmark Persistence ---

	saveBenchmark(result: ShadowBenchmarkResult): ShadowBenchmarkResult {
		this.db
			.prepare(`
        INSERT INTO benchmarks (id, prompt, context_id, result_json, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
			.run(
				result.id,
				redactSecrets(result.prompt).redacted,
				result.contextId,
				JSON.stringify(result),
				result.createdAt,
			);
		this.appendEvent({
			contextId: result.contextId,
			harness: 'ui',
			eventType: 'benchmark.completed',
			severity: 'info',
			message: `Shadow A/B benchmark (${result.branchA.agentId} vs ${result.branchB.agentId}): winner ${result.winner}.`,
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
					? 'ToS coordination mode switched to "cross-harness-official-cli" (official CLIs across harnesses + per-vendor FIFO queue).'
					: 'ToS coordination mode switched to "strict-api-only" (parallel race/council/DAG require an API key or local layer).',
			metadata: { mode },
		});
		return mode;
	}

	// --- A2A Federation Peers ---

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
			message: `Saved federated A2A peer "${input.name.trim()}" (${input.url.trim()}, auth: ${input.authMode}).`,
			metadata: { peerId: id, roles, authMode: input.authMode, enabled },
		});

		const saved = this.getFederationPeer(id);
		if (!saved) {
			throw new Error(`Failed to load saved A2A peer "${id}".`);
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
				message: `Removed federated A2A peer "${id}".`,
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
}
