import { randomUUID } from 'node:crypto';
import { parseUnifiedDiffHunks } from '../patchReview';
import { redactSecrets } from '../security';
import { safeJsonParse } from './json';
import { TaskStore } from './tasks';
import type {
	ContextMode,
	CreateReviewRoundInput,
	EffortLevel,
	ExecutionRoute,
	HarnessId,
	ModelTier,
	ProvenanceLedgerRecord,
	RecordProvenanceInput,
	RecordWorkerRunInput,
	ReviewRoundJurorScore,
	ReviewRoundPattern,
	ReviewRoundRecord,
	ReviewRoundStatus,
	RuntimeId,
	TaskInspectOptions,
	TaskInspectResult,
	TaskListItem,
	TaskRecord,
	TaskState,
	UpdateReviewRoundInput,
	WorkerRunRecord,
	WorkerRunStatus,
} from '../types';

const MAX_TRANSCRIPT_BYTES = 256 * 1024;

/** What workers did: runs, provenance and review rounds, and the views of a task built from them. */
export abstract class CoordinatorContextStore extends TaskStore {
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
				message: `DLP guard redacted ${totalRedactions} secret(s) in worker_run ${record.id.slice(0, 12)}.`,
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
        WHERE id = ? AND status = 'running'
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
				message: `DLP guard redacted ${newRedactions} secret(s) in worker_run ${id.slice(0, 12)} output.`,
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

	/**
	 * Marks `'running'` worker runs left by an interrupted daemon as `'failed'`. Only for the holder of the
	 * daemon lock: any other process that opens the database would end the runs of a living daemon.
	 */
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

	listActiveBlindReviewTaskIds(): string[] {
		const rows = this.stmt(
			"SELECT DISTINCT task_id FROM review_rounds WHERE status = 'in_progress'",
		).all() as Array<{ task_id: string }>;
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
			where.push('t.state = ?');
			args.push(opts.state);
		}
		if (opts?.contextId) {
			where.push('t.context_id = ?');
			args.push(opts.contextId);
		}
		args.push(limit);

		const rows = this.db
			.prepare(`
        SELECT
          t.id,
          t.context_id,
          t.state,
          t.role,
          t.diff_text,
          t.pending_json,
          t.updated_at,
          (SELECT COUNT(*) FROM worker_runs wr WHERE wr.task_id = t.id) AS runs_count,
          EXISTS(
            SELECT 1 FROM review_rounds rr WHERE rr.task_id = t.id AND rr.status = 'in_progress'
          ) AS blind_active
        FROM tasks t
        ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY t.updated_at DESC
        LIMIT ?
      `)
			.all(...args) as Array<Record<string, unknown>>;

		return rows.map((row) => {
			const state = String(row.state) as TaskState;
			const pending = row.pending_json
				? safeJsonParse<TaskRecord['pending']>(row.pending_json, null)
				: null;
			const diffText = String(row.diff_text ?? '');
			const changedFilesCount =
				pending?.changedFiles.length ?? (diffText ? parseUnifiedDiffHunks(diffText).length : 0);
			const escalationReason =
				state === 'input-required'
					? pending?.gateReport && !pending.gateReport.passed
						? 'high_risk_gate'
						: 'patch_approval'
					: null;
			return {
				taskId: String(row.id),
				contextId: String(row.context_id),
				state,
				role: row.role ? String(row.role) : null,
				escalationReason,
				changedFilesCount,
				runsCount: Number(row.runs_count ?? 0),
				blindReviewActive: Number(row.blind_active ?? 0) === 1,
				updatedAt: String(row.updated_at),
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
}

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
