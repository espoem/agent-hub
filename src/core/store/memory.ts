import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compactHandoffContext, estimateTokens } from '../finops';
import { computeLocalEmbedding } from '../policies';
import { redactSecrets } from '../security';
import { CoordinatorContextStore } from './coordinatorContext';
import { safeJsonParse } from './json';
import type {
	CheckpointRecord,
	CheckpointReplayResult,
	HandoffCapsule,
	HarnessId,
	HybridMemoryResult,
	MemoryEntry,
	MemoryKind,
	MemoryScope,
} from '../types';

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

interface MemoryVectorCache {
	dataVersion: number;
	memEpoch: number;
	count: number;
	dim: number;
	vectors: Float64Array;
	ids: string[];
	scopes: string[];
	contextIds: (string | null)[];
	pinned: Uint8Array;
}

/** Memories, handoffs and checkpoints. */
export abstract class MemoryStore extends CoordinatorContextStore {
	#memVectorCache: MemoryVectorCache | null = null;

	override close(): void {
		this.#memVectorCache = null;
		super.close();
	}

	// --- Unified Memory (with DLP Guard & Batch Import) ---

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
						? `DLP guard redacted ${dlpRedactedCount} secret(s) on memory write: ${entry.title}`
						: `Saved to unified memory (${entry.scope}/${entry.kind}): ${entry.title}`,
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
			const existingRows = this.stmt('SELECT scope, title, content FROM memories').all() as Array<{
				scope: string;
				title: string;
				content: string;
			}>;
			const sigs = new Set(existingRows.map((m) => `${m.scope}|${m.title}|${m.content}`));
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
				message: `Imported encrypted .ahub bundle: ${imported} new entries (${skippedDuplicates} duplicates skipped).`,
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

	countMemories(): number {
		const row = this.stmt('SELECT COUNT(*) AS cnt FROM memories').get() as
			| { cnt?: number }
			| undefined;
		return Number(row?.cnt ?? 0);
	}

	#ensureMemoryVectorCache(): MemoryVectorCache {
		const { dataVersion, epoch: memEpoch } = this.readCoherency('memories');
		const existing = this.#memVectorCache;
		if (existing && existing.dataVersion === dataVersion && existing.memEpoch === memEpoch) {
			return existing;
		}

		const rows = this.stmt(
			`SELECT id, scope, context_id, pinned, embedding_json,
        CASE WHEN embedding_json IS NULL OR embedding_json = '[]' OR embedding_json = '' THEN title ELSE NULL END AS title,
        CASE WHEN embedding_json IS NULL OR embedding_json = '[]' OR embedding_json = '' THEN content ELSE NULL END AS content,
        CASE WHEN embedding_json IS NULL OR embedding_json = '[]' OR embedding_json = '' THEN tags_json ELSE NULL END AS tags_json
       FROM memories ORDER BY rowid ASC`,
		).all() as Array<Record<string, unknown>>;

		const count = rows.length;
		const dim = computeLocalEmbedding('probe').length;
		const vectors = new Float64Array(count * dim);
		const ids: string[] = [];
		const scopes: string[] = [];
		const contextIds: (string | null)[] = [];
		const pinned = new Uint8Array(count);

		for (let i = 0; i < count; i++) {
			const r = rows[i]!;
			ids.push(String(r.id));
			scopes.push(String(r.scope));
			contextIds.push(r.context_id ? String(r.context_id) : null);
			pinned[i] = Number(r.pinned) === 1 ? 1 : 0;

			let vec = safeJsonParse<number[]>(r.embedding_json, []);
			if (vec.length !== dim) {
				const tags = safeJsonParse<string[]>(r.tags_json, []);
				vec = computeLocalEmbedding(
					`${String(r.title ?? '')} ${String(r.content ?? '')} ${tags.join(' ')}`,
				);
			}
			const base = i * dim;
			for (let d = 0; d < dim; d++) {
				vectors[base + d] = vec[d] ?? 0;
			}
		}

		const cache = { dataVersion, memEpoch, count, dim, vectors, ids, scopes, contextIds, pinned };
		this.#memVectorCache = cache;
		return cache;
	}

	/**
	 * Hybrid FTS5 (BM25) + Local Vector Cosine Similarity search over unified memory.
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
				const ftsRows = this.stmt(
					'SELECT memory_id, bm25(memories_fts, 0.0, 4.0, 2.0, 1.5) AS rank FROM memories_fts WHERE memories_fts MATCH ? LIMIT 100',
				).all(ftsExpr) as Array<{ memory_id: string; rank: number }>;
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

		const cache = this.#ensureMemoryVectorCache();
		const queryVec = computeLocalEmbedding(trimmed);
		const filterScope = opts.scope && opts.scope !== 'all' ? opts.scope : null;
		const filterCtx = opts.contextId ?? null;
		const { count, dim, vectors, ids, scopes, contextIds, pinned } = cache;

		const scored: Array<{
			id: string;
			pinned: number;
			bm25Score: number;
			vectorScore: number;
			hybridScore: number;
		}> = [];

		for (let i = 0; i < count; i++) {
			const scope = scopes[i]!;
			if (filterScope && scope !== filterScope) continue;
			if (filterCtx && contextIds[i] !== filterCtx && scope !== 'global' && scope !== 'project') {
				continue;
			}

			let dot = 0;
			const base = i * dim;
			for (let d = 0; d < dim; d++) {
				dot += queryVec[d]! * vectors[base + d]!;
			}
			const cos = Math.max(0, Math.min(1, Math.round(dot * 10_000) / 10_000));
			const bm25Score = bm25Scores.get(ids[i]!) ?? 0;
			const vectorScore = Math.round(cos * 1000) / 1000;
			const hybridScore = Math.round((bm25Score * 0.6 + vectorScore * 0.4) * 1000) / 1000;
			if (bm25Score > 0 || vectorScore >= 0.08) {
				scored.push({
					id: ids[i]!,
					pinned: pinned[i]!,
					bm25Score,
					vectorScore,
					hybridScore,
				});
			}
		}

		if (scored.length === 0) return [];

		const top = scored
			.toSorted((a, b) => {
				if (b.hybridScore !== a.hybridScore) return b.hybridScore - a.hybridScore;
				return b.pinned - a.pinned;
			})
			.slice(0, limit);

		const placeholders = top.map(() => '?').join(', ');
		const hydratedRows = this.db
			.prepare(`SELECT * FROM memories WHERE id IN (${placeholders})`)
			.all(...top.map((t) => t.id)) as Array<Record<string, unknown>>;
		const byId = new Map<string, MemoryEntry>();
		for (const r of hydratedRows) {
			const entry = this.#hydrateMemory(r);
			byId.set(entry.id, entry);
		}

		const results: HybridMemoryResult[] = [];
		for (const item of top) {
			const entry = byId.get(item.id);
			if (entry) {
				results.push({
					entry,
					bm25Score: item.bm25Score,
					vectorScore: item.vectorScore,
					hybridScore: item.hybridScore,
				});
			}
		}
		return results;
	}

	/**
	 * Explicit memory staleness sweep (TTL expiration + git diff changes on bound files).
	 */
	detectStaleMemories(
		repoDir: string = process.cwd(),
		nowMs: number = Date.now(),
	): { checked: number; newlyStale: number; staleIds: string[] } {
		const rows = this.stmt(
			'SELECT id, title, context_id, version, expires_at, bound_files_json, bound_commit, stale, stale_reason FROM memories ORDER BY pinned DESC, updated_at DESC LIMIT 200',
		).all() as Array<Record<string, unknown>>;

		const staleIds: string[] = [];
		const existsCache = new Map<string, boolean>();
		const commitDiffCache = new Map<string, Set<string>>();
		let resolvedHeadSha: string | null | undefined;
		const getHeadSha = (): string | null => {
			if (resolvedHeadSha === undefined) {
				resolvedHeadSha = resolveGitHeadSha(repoDir);
			}
			return resolvedHeadSha;
		};

		const pendingUpdates: Array<{
			id: string;
			title: string;
			contextId: string | null;
			version: number;
			reason: string;
		}> = [];

		for (const r of rows) {
			const id = String(r.id);
			const expiresAt = r.expires_at ? String(r.expires_at) : null;
			const boundFiles = safeJsonParse<string[]>(r.bound_files_json, []);
			const boundCommit = r.bound_commit ? String(r.bound_commit) : null;
			let reason: string | null = null;

			if (expiresAt && Date.parse(expiresAt) <= nowMs) {
				reason = `TTL expired (${expiresAt.slice(0, 16)}).`;
			} else if (boundFiles.length > 0) {
				const missing: string[] = [];
				for (const f of boundFiles) {
					const abs = resolve(repoDir, f);
					let ok = existsCache.get(abs);
					if (ok === undefined) {
						ok = existsSync(abs);
						existsCache.set(abs, ok);
					}
					if (!ok) missing.push(f);
				}
				if (missing.length > 0) {
					reason = `Bound files no longer exist: ${missing.join(', ')}`;
				} else if (boundCommit) {
					let changedSince = commitDiffCache.get(boundCommit);
					if (!changedSince) {
						changedSince = getChangedFilesSinceCommit(repoDir, boundCommit, getHeadSha());
						commitDiffCache.set(boundCommit, changedSince);
					}
					const hit = boundFiles.filter((f) => changedSince.has(f));
					if (hit.length > 0) {
						reason = `Bound files changed since commit ${boundCommit}: ${hit.join(', ')}`;
					}
				}
			}

			if (reason) {
				staleIds.push(id);
				const wasStale = Number(r.stale ?? 0) === 1;
				const prevReason = r.stale_reason ? String(r.stale_reason) : null;
				if (!wasStale || prevReason !== reason) {
					pendingUpdates.push({
						id,
						title: String(r.title),
						contextId: r.context_id ? String(r.context_id) : null,
						version: Number(r.version ?? 1),
						reason,
					});
				}
			}
		}

		if (pendingUpdates.length > 0) {
			const nowIso = new Date(nowMs).toISOString();
			const upd = this.stmt(
				'UPDATE memories SET stale = 1, stale_reason = ?, updated_at = ? WHERE id = ?',
			);
			this.runInTransaction(() => {
				for (const item of pendingUpdates) {
					upd.run(item.reason, nowIso, item.id);
					this.appendEvent({
						contextId: item.contextId,
						harness: 'ui',
						eventType: 'memory.stale_detected',
						severity: 'warn',
						message: `Memory "${item.title}" marked stale: ${item.reason}`,
						metadata: { memoryId: item.id, version: item.version, reason: item.reason },
					});
				}
			});
		}

		return { checked: rows.length, newlyStale: pendingUpdates.length, staleIds };
	}

	/**
	 * Revalidates a memory entry, bumps its explicit version, refreshes TTL & bound commit.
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
				message: `Memory "${prev.title}" revalidated to v${nextVersion}.`,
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

	// --- Cross-Harness Handoff Capsules (with DLP & Semantic Compaction) ---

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
			memLines.length > 0 ? memLines.join('\n') : '(no memory entries)',
			'',
			'--- Recent Cross-Harness Conversation Turns ---',
			turnLines.length > 0 ? turnLines.join('\n') : '(new thread)',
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
			`Context transfer "${input.contextId}" from harness ${input.fromHarness} -> ${input.toHarness}.`,
			`Reason: ${safeReason}.`,
			safeNote ? `Note: ${safeNote}` : '',
			`Bundled ${memories.length} memory entries and ${turns.length} turns (${compacted ? `compacted -${savedTokensPercent}%, ~${estimatedTokens} tokens` : `~${estimatedTokens} tokens`}).`,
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
			message: `Handoff ${input.fromHarness} -> ${input.toHarness} (${safeReason}${compacted ? ` · compacted -${savedTokensPercent}%` : ''})`,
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

	// --- Immutable Checkpoints & Cross-Harness Replay ---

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
			input.note?.trim() || 'State snapshot for cross-harness transfer',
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
			message: `Created immutable checkpoint ${id} (cursor #${eventCursorId}, ${memories.length} memories${changedFiles.length ? `, ${changedFiles.length} changes` : ''}).`,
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
				throw new Error(`Checkpoint "${id}" not found.`);
			}

			const existingRows = this.stmt('SELECT scope, title, content FROM memories').all() as Array<{
				scope: string;
				title: string;
				content: string;
			}>;
			const sigs = new Set(existingRows.map((m) => `${m.scope}|${m.title}|${m.content}`));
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
				`Event Cursor: #${checkpoint.eventCursorId} (events since snapshot: ${eventsSinceCursor})`,
				checkpoint.gitHead ? `Git HEAD: ${checkpoint.gitHead}` : '',
				`Note: ${checkpoint.note}`,
				'',
				`Restored memories (${checkpoint.memorySnapshot.length}):`,
				...checkpoint.memorySnapshot
					.slice(0, 8)
					.map((m) => `- [${m.scope}/${m.kind}] ${m.title}: ${m.content.slice(0, 180)}`),
				checkpoint.gitPatch
					? `\nAttached git patch (${checkpoint.changedFiles.join(', ')}):\n${checkpoint.gitPatch.slice(0, 1400)}`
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
				message: `Replayed checkpoint ${checkpoint.id} into harness ${targetHarness} (restored ${restoredMemories} memories, cursor #${checkpoint.eventCursorId}).`,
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
}

const GIT_DIFF_CACHE_MAX = 256;

const gitDiffCache = new Map<string, Set<string>>();

/** Where the `.git` file of a worktree points, or null for the `.git` folder of a clone. */
function readGitPointer(dotGit: string): string | null {
	try {
		const text = readFileSync(dotGit, 'utf8').trim();
		return text.startsWith('gitdir:') ? text.slice(7).trim() : null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EISDIR') return null;
		throw error;
	}
}

function resolveGitHeadSha(repoDir: string): string | null {
	try {
		const dotGit = join(repoDir, '.git');
		if (existsSync(dotGit)) {
			const pointer = readGitPointer(dotGit);
			const gitDir = pointer === null ? dotGit : resolve(repoDir, pointer);
			const headFile = join(gitDir, 'HEAD');
			if (existsSync(headFile)) {
				const headContent = readFileSync(headFile, 'utf8').trim();
				if (/^[a-f0-9]{40}$/i.test(headContent)) return headContent;
				if (headContent.startsWith('ref:')) {
					const refName = headContent.slice(4).trim();
					const refPath = join(gitDir, refName);
					if (existsSync(refPath)) {
						const sha = readFileSync(refPath, 'utf8').trim();
						if (/^[a-f0-9]{40}$/i.test(sha)) return sha;
					}
					const packedPath = join(gitDir, 'packed-refs');
					if (existsSync(packedPath)) {
						for (const line of readFileSync(packedPath, 'utf8').split(/\r?\n/)) {
							if (line.startsWith('#') || line.startsWith('^')) continue;
							const [sha, name] = line.trim().split(' ');
							if (name === refName && sha && /^[a-f0-9]{40}$/i.test(sha)) return sha;
						}
					}
				}
			}
		}
	} catch {
		// fall back to git rev-parse
	}
	try {
		const out = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: repoDir,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 3000,
		}).trim();
		return /^[a-f0-9]{40}$/i.test(out) ? out : null;
	} catch {
		return null;
	}
}

function getGitHeadShort(repoDir: string): string | null {
	const full = resolveGitHeadSha(repoDir);
	if (full) return full.slice(0, 7);
	return null;
}

function getChangedFilesSinceCommit(
	repoDir: string,
	commitSha: string,
	headSha: string | null = null,
): Set<string> {
	if (!/^[a-f0-9]{6,40}$/i.test(commitSha)) return new Set();
	if (headSha && headSha.toLowerCase().startsWith(commitSha.toLowerCase())) {
		return new Set();
	}
	const cacheKey = headSha ? `${repoDir}\0${commitSha}\0${headSha}` : null;
	if (cacheKey) {
		const cached = gitDiffCache.get(cacheKey);
		if (cached) {
			gitDiffCache.delete(cacheKey);
			gitDiffCache.set(cacheKey, cached);
			return cached;
		}
	}
	try {
		const out = execFileSync('git', ['diff', '--name-only', `${commitSha}..HEAD`], {
			cwd: repoDir,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 4000,
		});
		const files = new Set(
			out
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter(Boolean),
		);
		if (cacheKey) {
			if (gitDiffCache.size >= GIT_DIFF_CACHE_MAX) {
				const oldestKey = gitDiffCache.keys().next().value;
				if (oldestKey !== undefined) gitDiffCache.delete(oldestKey);
			}
			gitDiffCache.set(cacheKey, files);
		}
		return files;
	} catch {
		return new Set();
	}
}
