import { randomUUID } from 'node:crypto';
import {
	type ChainVerificationReport,
	computeEventHash,
	GENESIS_HASH,
	redactSecrets,
	redactUnknownObject,
	sanitizeEventText,
	verifyHashChainRecords,
} from '../security';
import { StoreDatabase } from './database';
import { safeJsonParse } from './json';
import type { EventSeverity, HarnessId, UnifiedEvent } from '../types';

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

interface EventChainCache {
	dataVersion: number;
	mutEpoch: number;
	verifiedUpToId: number;
	verifiedCount: number;
	headHash: string;
}

/** The event log with its hash chain. */
export abstract class EventStore extends StoreDatabase {
	#eventChainCache: EventChainCache | null = null;

	override close(): void {
		this.#eventChainCache = null;
		super.close();
	}

	// --- Unified Event Log (with DLP Guard & SHA-256 Hash-Chain) ---

	appendEvent(input: AppendEventInput): UnifiedEvent {
		return this.runInTransaction(() => {
			const timestamp = new Date().toISOString();
			const traceId = input.traceId || randomUUID().slice(0, 12);
			const severity: EventSeverity = input.severity ?? 'info';

			const sanitized = sanitizeEventText(input.message);
			const msgDlp = redactSecrets(sanitized.text);
			const metaDlp = redactUnknownObject(input.metadata ?? {});
			const dlpRedactions =
				msgDlp.totalRedacted
				+ metaDlp.totalRedacted
				+ sanitized.redactedCount
				+ (input.extraDlpRedactions ?? 0);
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

			const lastRow = this.stmt('SELECT event_hash FROM events ORDER BY id DESC LIMIT 1').get() as
				| { event_hash?: string }
				| undefined;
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

			const res = this.stmt(`
          INSERT INTO events (timestamp, trace_id, task_id, context_id, harness, agent_id, event_type, severity, message, duration_ms, metadata_json, prev_hash, event_hash, dlp_redactions)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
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

			this.publishEvent(event);
			return event;
		});
	}

	verifyEventChain(): ChainVerificationReport {
		const { dataVersion, epoch: mutEpoch } = this.readCoherency('events_mut');
		const stats = this.stmt(
			'SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id FROM events',
		).get() as { cnt?: number; max_id?: number } | undefined;
		const totalCount = Number(stats?.cnt ?? 0);
		const maxId = Number(stats?.max_id ?? 0);

		const cache = this.#eventChainCache;
		if (cache && cache.dataVersion === dataVersion && cache.mutEpoch === mutEpoch) {
			if (totalCount === cache.verifiedCount && maxId === cache.verifiedUpToId) {
				return {
					valid: true,
					checkedCount: totalCount,
					brokenIds: [],
					headHash: cache.headHash,
					verifiedAt: new Date().toISOString(),
				};
			}
			if (maxId > cache.verifiedUpToId && totalCount > cache.verifiedCount) {
				const deltaRows = this.stmt(
					'SELECT id, timestamp, trace_id, task_id, context_id, harness, agent_id, event_type, severity, message, metadata_json, prev_hash, event_hash FROM events WHERE id > ? ORDER BY id ASC',
				).all(cache.verifiedUpToId) as Array<Record<string, unknown>>;
				if (deltaRows.length === totalCount - cache.verifiedCount) {
					let expectedPrev = cache.headHash;
					let deltaValid = true;
					for (const r of deltaRows) {
						const fields = {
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
						};
						const computed = computeEventHash(expectedPrev, fields);
						const rowPrev = String(r.prev_hash ?? '');
						const rowHash = String(r.event_hash ?? '');
						if (rowPrev !== expectedPrev || rowHash !== computed) {
							deltaValid = false;
							break;
						}
						expectedPrev = rowHash;
					}
					if (deltaValid) {
						this.#eventChainCache = {
							dataVersion,
							mutEpoch,
							verifiedUpToId: maxId,
							verifiedCount: totalCount,
							headHash: expectedPrev,
						};
						return {
							valid: true,
							checkedCount: totalCount,
							brokenIds: [],
							headHash: expectedPrev,
							verifiedAt: new Date().toISOString(),
						};
					}
				}
			}
		}

		const rows = this.stmt(
			'SELECT id, timestamp, trace_id, task_id, context_id, harness, agent_id, event_type, severity, message, metadata_json, prev_hash, event_hash FROM events ORDER BY id ASC',
		).all() as Array<Record<string, unknown>>;
		const report = verifyHashChainRecords(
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
		this.#eventChainCache = report.valid
			? {
					dataVersion,
					mutEpoch,
					verifiedUpToId: maxId,
					verifiedCount: totalCount,
					headHash: report.headHash,
				}
			: null;
		return report;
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
}
