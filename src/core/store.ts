import { getRuntimeContext } from './hubConfig';
import { isWritingRole } from './roles';
import { SettingsStore } from './store/settings';
import type { HubConfig } from './types';

export { getConfigVersionStamp, getRuntimeContext, loadConfig } from './hubConfig';
export { getDefaultDbPath } from './store/database';

/** The database of the hub. Each layer in `store/` may use only the layers below it. */
export class HubStore extends SettingsStore {
	protected override onOpen(): void {
		this.pruneWorkerRuns();
		this.seedDefaultBudgetsIfEmpty();
		this.seedDefaultPoliciesIfEmpty();
		this.seedDefaultScheduledJobsIfEmpty();
	}

	formatStatus(cfgDoc: HubConfig): string {
		const now = Date.now();
		const runtime = getRuntimeContext();
		const lines: string[] = [
			`SQLite DB: ${this.dbPath}`,
			`Node.js: ${process.version} | Self agent: ${runtime.selfAgent || '(not set)'} | Depth: ${runtime.depth}/${cfgDoc.defaults.maxDepth}`,
			'',
			'Roles and strategies:',
			...Object.entries(cfgDoc.roleProfiles).map(([r, c]) => {
				const strat = c.strategy ?? 'fallback';
				const targets =
					strat === 'council'
						? `members=[${(c.members ?? []).join(', ')}] -> synth=[${(c.synthesizer ?? []).join(' -> ')}]`
						: (c.backends ?? []).join(' -> ');
				const flags = [isWritingRole(c) ? 'writes' : '', c.requireApproval ? 'approval' : '']
					.filter(Boolean)
					.join(',');
				return `- ${r} [${strat}${flags ? `/${flags}` : ''}]: ${targets}`;
			}),
			'',
			'Quotas (rolling window):',
		];

		for (const [id, cfg] of Object.entries(cfgDoc.backends)) {
			if (!cfg.quota) continue;
			const q = this.checkQuota(id, cfg.quota);
			lines.push(
				`- ${id} (${cfg.harness}): ${q.used}/${q.max} in ${q.windowMinutes}m${q.allowed ? '' : ' [EXHAUSTED]'}`,
			);
		}

		lines.push('', 'Quota bands (GREEN < YELLOW < ORANGE < RED; UNKNOWN = no usable quota data):');
		for (const [id, cfg] of Object.entries(cfgDoc.backends)) {
			const a = this.assessQuotaBand(id, cfg, cfgDoc);
			const pct = a.utilization === null ? '' : ` ${Math.round(a.utilization * 100)}%`;
			lines.push(`- ${id}: ${a.band}${pct}${a.reason === 'utilization' ? '' : ` (${a.reason})`}`);
		}

		lines.push('', 'Circuit breakers:');
		const breakers = this.listBreakers();
		if (breakers.length === 0) {
			lines.push('- All agents and models are healthy (CLOSED).');
		} else {
			for (const b of breakers) {
				const st =
					b.open_until > now
						? `OPEN (${Math.ceil((b.open_until - now) / 1000)}s)`
						: b.open_until > 0
							? 'HALF-OPEN'
							: 'CLOSED (with error)';
				lines.push(`- ${b.key}: ${st} | trips=${b.trips} | last="${b.last_error}"`);
			}
		}

		lines.push('', 'Telemetry (last 24h):');
		const stats = this.getTelemetrySummary(24);
		if (stats.length === 0) {
			lines.push('- No calls recorded yet.');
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
		lines.push('', `Unified memory: ${memCount} entries | Unified event log: ${evtCount} events`);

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
			title: 'Unified MCP + A2A + ACP protocol over a single SQLite WAL core',
			content:
				'All transports (MCP Streamable HTTP/stdio, A2A HTTP+SSE, ACP stdio) share one SQLite database in WAL mode so quotas, breakers, and contexts stay immediately consistent across processes.',
			tags: ['architecture', 'sqlite', 'wal'],
			pinned: true,
			confidence: 0.98,
		});

		this.addMemory({
			scope: 'project',
			kind: 'constraint',
			contextId: ctxAuth,
			sourceHarness: 'antigravity',
			sourceAgent: 'antigravity',
			title: 'No React — frontend exclusively in SolidJS 2.x + TypeScript',
			content:
				'All UI and MCP App control panels use solid-js 2.x, @solidjs/web, and @solidjs/vite-plugin with fine-grained reactivity and no Virtual DOM.',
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
			title: 'OAuth middleware migration state on handoff from Claude Code to OpenCode',
			content:
				'Claude Code completed the TokenVerifier interface design and reached its 5h quota. OpenCode resumed implementation in an isolated git worktree and prepared a diff with unit tests.',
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
			title: 'Mandatory INPUT_REQUIRED gate for all implementer write operations',
			content:
				'Every code write must go through a git worktree and a virtual machine and return a unified diff for approval before applying via git apply.',
			tags: ['sandbox', 'security', 'diff'],
			pinned: false,
			confidence: 0.95,
		});

		// Seed unified conversation history
		this.appendUnifiedTurn(ctxAuth, {
			role: 'user',
			content:
				'Design a transition to shared memory and automatic fallback across claude-code, antigravity, and opencode.',
			harness: 'claude-code',
		});
		this.appendUnifiedTurn(ctxAuth, {
			role: 'assistant',
			content:
				'Designed a layered router with a WAL SQLite store, rolling quotas, and portable handoff capsules.',
			harness: 'claude-code',
			agentId: 'claude-sub',
		});
		this.appendUnifiedTurn(ctxAuth, {
			role: 'user',
			content:
				'Continue implementation in an isolated worktree even if the primary agent hits a limit.',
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
			reason: 'Rolling limit on claude-sub (25/25 in 300m) — automatic layer fallback',
			note: 'Keep git worktree isolation and require diff approval.',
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
				'Implemented 85% predictive pre-handoff threshold before agent quota exhaustion. Change created in isolated worktree and awaiting approval.',
			diffText: sampleDiff,
			statusText: 'Awaiting manual patch approval (1 changed file).',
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
					prompt: 'Add 85% predictive pre-handoff threshold to rateGuard.ts',
					contextId: ctxAuth,
					sourceHarness: 'opencode',
					requireApproval: true,
				},
			},
			history: [
				{
					messageId: 'm-seed-1',
					role: 'user',
					text: 'Add 85% predictive pre-handoff threshold to rateGuard.ts',
				},
				{
					messageId: 'm-seed-2',
					role: 'agent',
					text: 'Diff prepared in isolated worktree and awaiting approval.',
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
				'Isolated patch ready for approval (TASK_STATE_INPUT_REQUIRED): M src/middleware/rateGuard.ts',
			durationMs: 2640,
			metadata: { changedFiles: ['M src/middleware/rateGuard.ts'], mode: 'worktree' },
		});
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
				writes: isWritingRole(c),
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

		const quotaBands = Object.entries(cfgDoc.backends).map(([agentId, cfg]) => {
			const a = this.assessQuotaBand(agentId, cfg, cfgDoc);
			return {
				agentId,
				harness: cfg.harness,
				band: a.band,
				utilization: a.utilization,
				reason: a.reason,
			};
		});

		const breakers = this.listBreakers().map((b) => ({
			key: b.key,
			status:
				b.open_until > now
					? `OPEN (${Math.ceil((b.open_until - now) / 1000)}s)`
					: b.open_until > 0
						? 'HALF-OPEN'
						: 'CLOSED (with error)',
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
			quotaBands,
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
}

export const store = new HubStore();
