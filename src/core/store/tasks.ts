import { TERMINAL_STATES } from '../execution/run';
import { redactSecrets } from '../security';
import { EventStore } from './events';
import { safeJsonParse } from './json';
import type {
	ChatTurn,
	DagRunRecord,
	HarnessId,
	PendingPatch,
	SessionState,
	TaskRecord,
	TaskState,
} from '../types';

/** Sessions, tasks and DAG runs. */
export abstract class TaskStore extends EventStore {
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
		this.#saveSessionInternal(
			contextId,
			'__unified__',
			{ history: next, lastHarness: turn.harness ?? null },
			maxHistory,
			true,
		);
		if (dlp.totalRedacted > 0) {
			this.appendEvent({
				contextId,
				harness: turn.harness ?? 'ui',
				agentId: turn.agentId ?? null,
				eventType: 'dlp.session_redacted',
				severity: 'warn',
				message: `DLP guard redacted ${dlp.totalRedacted} secret(s) in conversation history (${contextId}).`,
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
		this.#saveSessionInternal(contextId, agentId, data, maxHistory, false);
	}

	#saveSessionInternal(
		contextId: string,
		agentId: string,
		data: { nativeSessionId?: string | null; history?: ChatTurn[]; lastHarness?: HarnessId | null },
		maxHistory: number,
		alreadyRedacted: boolean,
	): void {
		if (!contextId) return;
		const trimmed = Array.isArray(data.history)
			? alreadyRedacted
				? data.history.slice(-maxHistory)
				: data.history.slice(-maxHistory).map((t) => ({
						...t,
						content: redactSecrets(t.content).redacted,
					}))
			: [];
		this.stmt(`
        INSERT INTO sessions (context_id, agent_id, native_session_id, last_harness, history_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(context_id, agent_id) DO UPDATE SET
          native_session_id = COALESCE(excluded.native_session_id, sessions.native_session_id),
          last_harness = COALESCE(excluded.last_harness, sessions.last_harness),
          history_json = excluded.history_json,
          updated_at = excluded.updated_at
      `).run(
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

	/** Writes the task, unless that would change the state of a finished one. Returns whether it was written. */
	saveTask(record: TaskRecord): boolean {
		const outDlp = redactSecrets(record.outputText ?? '');
		const statusDlp = redactSecrets(record.statusText ?? '');
		let historyRedactions = 0;
		const safeHistory = (record.history ?? []).map((item) => {
			const hDlp = redactSecrets(item.text ?? '');
			historyRedactions += hDlp.totalRedacted;
			return { ...item, text: hDlp.redacted };
		});
		const totalRedacted = outDlp.totalRedacted + statusDlp.totalRedacted + historyRedactions;

		const { changes } = this.db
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
        WHERE tasks.state NOT IN (${TERMINAL_STATES.map((state) => `'${state}'`).join(', ')})
          OR tasks.state = excluded.state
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
		if (changes === 0) return false;

		if (totalRedacted > 0) {
			this.appendEvent({
				taskId: record.id,
				contextId: record.contextId,
				harness: record.sourceHarness ?? 'ui',
				agentId: record.handledBy ?? null,
				eventType: 'dlp.task_redacted',
				severity: 'warn',
				message: `DLP guard redacted ${totalRedacted} secret(s) while saving task ${record.id.slice(0, 12)}.`,
				extraDlpRedactions: totalRedacted,
			});
		}
		return true;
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
		const rows = this.stmt('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(
			limit,
		) as Array<Record<string, unknown>>;
		return rows.map((r) => this.#hydrateTask(r));
	}

	listTasksByStates(states: TaskState[], limit = 30): TaskRecord[] {
		if (states.length === 0) return [];
		const placeholders = states.map(() => '?').join(', ');
		const rows = this.db
			.prepare(
				`SELECT * FROM tasks WHERE state IN (${placeholders}) ORDER BY updated_at DESC LIMIT ?`,
			)
			.all(...states, limit) as Array<Record<string, unknown>>;
		return rows.map((r) => this.#hydrateTask(r));
	}

	#hydrateTask(row: Record<string, unknown>): TaskRecord {
		const rawState = String(row.state) as TaskState;
		const parsedPending: PendingPatch | null = row.pending_json
			? safeJsonParse(row.pending_json, null)
			: null;
		const base = {
			id: String(row.id),
			contextId: String(row.context_id),
			role: row.role ? String(row.role) : null,
			sourceHarness: (row.source_harness ? String(row.source_harness) : 'ui') as HarnessId,
			handledBy: row.handled_by ? String(row.handled_by) : null,
			outputText: String(row.output_text ?? ''),
			diffText: String(row.diff_text ?? ''),
			statusText: String(row.status_text ?? ''),
			history: safeJsonParse(row.history_json, []),
			updatedAt: String(row.updated_at),
		};
		if (rawState === 'input-required') {
			if (parsedPending) {
				return { ...base, state: 'input-required', pending: parsedPending };
			}
			// Normalize corrupt legacy row: input-required without pending patch downgrades to failed
			return { ...base, state: 'failed', pending: null };
		}
		if (rawState === 'submitted' || rawState === 'working') {
			return { ...base, state: rawState, pending: null };
		}
		return { ...base, state: rawState, pending: null };
	}

	// --- Hierarchical DAG Orchestrator Runs ---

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
}
