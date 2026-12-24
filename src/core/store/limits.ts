import {
	DEFAULT_QUOTA_BANDS,
	evaluateBudgetStatus,
	type FinOpsBudgetRecord,
	type FinOpsBudgetStatus,
	type QuotaBand,
	type QuotaBandAssessment,
	resolveQuotaBand,
} from '../finops';
import { debugLog } from '../hubConfig';
import type { TelemetrySample } from '../policies';
import { redactSecrets, sanitizeEventText } from '../security';
import { safeJsonParse } from './json';
import { MemoryStore } from './memory';
import type {
	BreakerCheck,
	BreakerRecord,
	HarnessId,
	HubConfig,
	QuotaCheck,
	QuotaConfig,
	TelemetrySummaryRow,
} from '../types';

/** What limits a backend: budgets, breakers, quotas and telemetry. Also the cache of scout answers. */
export abstract class LimitStore extends MemoryStore {
	// --- FinOps Budgets & Cost Caps ---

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
			message: `Updated FinOps budget cap for ${input.harness}: daily $${input.dailyLimitUsd.toFixed(2)}, weekly $${input.weeklyLimitUsd.toFixed(2)}`,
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

	// --- Semantic Cache for Read-Only Scout Queries ---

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
			message: `Cleared scout semantic cache (${Number(res.changes)} entries).`,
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
		if (row.open_until > 0) {
			return { allowed: true, status: 'half-open', lastError: row.last_error };
		}
		return { allowed: true, status: 'closed' };
	}

	/**
	 * Monotonic revision stamp combining cross-process SQLite `PRAGMA data_version`
	 * with connection-local mutation triggers for O(1) `/api/overview` cache invalidation.
	 */
	getOverviewRevision(): string {
		const dv =
			(this.db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined)
				?.data_version ?? 0;
		const ep =
			(
				this.db.prepare("SELECT epoch FROM temp._ahub_mut_epoch WHERE tbl = 'overview'").get() as
					| { epoch?: number }
					| undefined
			)?.epoch ?? 0;
		return `${dv}:${ep}`;
	}

	recordSuccess(key: string): void {
		const prev = this.db.prepare('SELECT failures, trips FROM breakers WHERE key = ?').get(key) as
			| { failures?: number; trips?: number }
			| undefined;
		if (!prev) return;
		// Close and decay instead of deleting: the row keeps last_error for the UI
		// and audit, while the next incident starts from a fresh backoff instead of
		// inheriting an escalation from an earlier one.
		this.db
			.prepare(
				'UPDATE breakers SET failures = 0, trips = 0, open_until = 0, updated_at = ? WHERE key = ?',
			)
			.run(Date.now(), key);
		if ((prev.trips ?? 0) > 0) {
			this.appendEvent({
				harness: 'ui',
				agentId: key.split('::')[0],
				eventType: 'breaker.recovered',
				severity: 'info',
				message: `Circuit breaker CLOSED for "${key}" after ${prev.trips} trip(s); failure backoff reset.`,
				metadata: { key, trips: prev.trips },
			});
		}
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
				debugLog('Circuit OPEN for %s for %ds (trip #%d)', key, Math.round(cooldown / 1000), trips);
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
				.run(key, failures, trips, openUntil, sanitizeEventText(String(errorText), 240).text, now);

			if (shouldTrip) {
				this.appendEvent({
					harness: 'ui',
					agentId: key.split('::')[0],
					eventType: 'breaker.open',
					severity: 'error',
					message: `Circuit breaker OPEN for "${key}" for ${Math.round(cooldown / 1000)}s (${sanitizeEventText(String(errorText), 120).text})`,
					metadata: { key, trips, cooldownSec: Math.round(cooldown / 1000) },
				});
			}

			return { tripped: shouldTrip, cooldownMs: cooldown };
		});
	}

	tripBreaker(
		key: string,
		reason = 'Manually tripped circuit breaker (fallback test)',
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
			.run(key, now + cooldownSec * 1000, sanitizeEventText(reason, 240).text, now);

		this.appendEvent({
			harness: 'ui',
			agentId: key.split('::')[0],
			eventType: 'breaker.manual_trip',
			severity: 'warn',
			message: `Manually tripped circuit breaker "${key}" for ${cooldownSec}s: ${reason}`,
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
				message: 'All circuit breakers have been reset.',
			});
			return 'All circuit breakers have been reset.';
		}
		const res = this.db
			.prepare('DELETE FROM breakers WHERE key = ? OR key LIKE ?')
			.run(target, `${target}::%`);
		const msg =
			Number(res.changes) > 0
				? `Reset ${res.changes} breaker record(s) for "${target}".`
				: `No active breaker record found for "${target}".`;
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

	/**
	 * Quota band of one backend at this moment, with hysteresis against the band last recorded
	 * in the event log. With `record`, a change is appended once as a `quota.band_changed` event:
	 * the quota count, breaker state, previous band and append all happen in one write
	 * transaction, so concurrent callers record a change once and from fresh data. Without
	 * `record` (status reads) nothing is written. Bands are informational: nothing switches
	 * models on them.
	 */
	assessQuotaBand(
		agentId: string,
		backend: { harness: HarnessId; quota?: QuotaConfig },
		cfgDoc: HubConfig,
		opts: { record?: boolean } = {},
	): QuotaBandAssessment & { previous: QuotaBand | null; changed: boolean } {
		const thresholds = cfgDoc.defaults.quotaBands ?? DEFAULT_QUOTA_BANDS;
		const assess = () => {
			const quota = backend.quota?.maxCalls ? this.checkQuota(agentId, backend.quota) : null;
			const breakerOpen = this.checkBreaker(agentId).status === 'open';
			const row = this.db
				.prepare(
					"SELECT metadata_json FROM events WHERE event_type = 'quota.band_changed' AND agent_id = ? ORDER BY id DESC LIMIT 1",
				)
				.get(agentId) as { metadata_json?: string } | undefined;
			const recorded = row ? safeJsonParse<{ band?: unknown }>(row.metadata_json ?? '{}', {}) : {};
			const previous = isQuotaBand(recorded.band) ? recorded.band : null;
			const result = resolveQuotaBand({ quota, breakerOpen, previous, thresholds });
			return { result, previous, quota, breakerOpen, changed: result.band !== previous };
		};
		if (!opts.record) {
			const { result, previous, changed } = assess();
			return { ...result, previous, changed };
		}
		return this.runInTransaction(() => {
			const { result, previous, quota, breakerOpen, changed } = assess();
			if (changed) {
				const pct =
					result.utilization === null ? 'n/a' : `${Math.round(result.utilization * 100)}%`;
				this.appendEvent({
					harness: backend.harness,
					agentId,
					eventType: 'quota.band_changed',
					severity:
						result.band === 'RED'
							? 'error'
							: result.band === 'YELLOW' || result.band === 'ORANGE'
								? 'warn'
								: 'info',
					message: `Quota band for "${agentId}": ${previous ?? 'none'} -> ${result.band} (${pct}, ${result.reason}).`,
					metadata: {
						band: result.band,
						previous,
						reason: result.reason,
						utilization: result.utilization,
						used: quota?.used ?? null,
						max: quota?.max ?? null,
						breakerOpen,
					},
				});
			}
			return { ...result, previous, changed };
		});
	}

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
				input.error ? sanitizeEventText(String(input.error), 240).text : null,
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

	// --- Recent Telemetry Samples for Adaptive EWMA Ranking ---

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
}

function isQuotaBand(value: unknown): value is QuotaBand {
	return (
		value === 'GREEN'
		|| value === 'YELLOW'
		|| value === 'ORANGE'
		|| value === 'RED'
		|| value === 'UNKNOWN'
	);
}
