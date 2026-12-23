import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { stripProvenanceBanners } from './contextFirewall';
import { toErrorMessage } from './errors';
import { evaluatePredictiveQuota } from './finops';
import { DEFAULT_HARNESS_QUEUE_CONFIG, HarnessQueueManager } from './harnessQueue';
import {
	buildApiReasoningPayload,
	buildBackendCliArgs,
	type CliSession,
	DispatchInvariantError,
	newSessionId,
	probeLiveCatalogsWithFallback,
	resolveBackendRuntime,
	resolveDirectBackendCandidate,
	resolveDispatchPlan,
	snapshotGitWorkingTree,
	validateDispatchInvariants,
	verifyWorkingTreeInvariance,
} from './dispatchPlanner';
import {
	DEFAULT_MAX_NESTED_RUNS_PER_TASK,
	defaultLeaseRegistry,
	MAX_NESTING_DEPTH,
} from './nestingLease';
import { isWritingRole } from './laneCheck';
import { DEFAULT_ORCHESTRATION_CONFIG } from './orchestrationConfig';
import { evaluateRoutingPolicy, rankAgentsAdaptive } from './policies';
import { RUN_MARK, superviseAgent } from './agentProcesses';
import { runBlindEvalPanel, runIndependentReview } from './reviewPanel';
import {
	cleanupWorkspace,
	collectWorkspaceDiff,
	isHubWorkspace,
	prepareWorkspace,
	runVerificationGate,
	wrapWithSandbox,
} from './sandbox';
import { assertSafeLocalLlmUrl } from './security';
import { debugLog, getRuntimeContext, type HubStore, store as defaultStore } from './store';
import { runInVm, worksInVm } from './vmAgent';
import {
	classifyProviderError,
	detectHarnessBillingMode,
	evaluateAgentTosGuard,
	getHarnessTosPolicy,
	parseRetryAfterMs,
} from './tosCompliance';
import type {
	AdaptiveAgentScore,
	ExecutionHooks,
	ExecutionOrigin,
	ExecutionRequest,
	ExecutionResult,
	ExecutorBackendConfig,
	HarnessId,
	HarnessQueueLaneSnapshot,
	HubConfig,
	HubDefaults,
	ProgressEvent,
	QuotaCheck,
	ResolvedDispatchCandidate,
	RoleProfileConfig,
	RuntimeId,
	ShadowBenchmarkResult,
	ShadowRunBranch,
	VerificationGateReport,
	WarmDaemonConfig,
	WorkingTreeInvarianceResult,
	WorkspaceHandle,
} from './types';

const execFileAsync = promisify(execFile);

// Per-vendor-harness FIFO serializing & pacing queue (multi-session & multi-harness safe)
export const harnessQueue = new HarnessQueueManager();

export function getHarnessQueueSnapshot(): HarnessQueueLaneSnapshot[] {
	return harnessQueue.getSnapshot();
}

export function resetTosRuntimeTrackers(): void {
	harnessQueue.reset();
}

// --- Warm Daemon Pool (e.g. opencode serve) ---

interface WarmEntry {
	child: ReturnType<typeof spawn>;
	idleTimer: NodeJS.Timeout | null;
}

export class WarmPool {
	#daemons = new Map<string, WarmEntry>();

	getStatus(): Array<{ agentId: string; active: boolean; pid?: number }> {
		return [...this.#daemons.entries()].map(([agentId, entry]) => ({
			agentId,
			active: !entry.child.killed,
			pid: entry.child.pid,
		}));
	}

	async ensureWarm(
		agentId: string,
		warmCfg: WarmDaemonConfig,
		onProgress?: (evt: ProgressEvent) => void,
	): Promise<boolean> {
		if (!warmCfg?.cmd || !warmCfg?.healthUrl) return false;

		const existing = this.#daemons.get(agentId);
		if (existing) {
			this.#touchIdle(agentId, warmCfg.idleShutdownMs);
			if (await this.#ping(warmCfg.healthUrl)) return true;
		} else if (await this.#ping(warmCfg.healthUrl)) {
			return true;
		}

		onProgress?.({
			phase: 'warm_start',
			agent: agentId,
			message: `Starting warm daemon for "${agentId}" (${warmCfg.cmd})...`,
		});

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(warmCfg.cmd, warmCfg.args ?? [], {
				stdio: 'ignore',
				detached: false,
			});
		} catch {
			return false;
		}

		const entry: WarmEntry = { child, idleTimer: null };
		this.#daemons.set(agentId, entry);
		child.on('error', () => {
			if (entry.idleTimer) clearTimeout(entry.idleTimer);
			this.#daemons.delete(agentId);
		});
		child.on('exit', () => {
			if (entry.idleTimer) clearTimeout(entry.idleTimer);
			this.#daemons.delete(agentId);
		});

		const deadline = Date.now() + 3000;
		while (Date.now() < deadline && this.#daemons.has(agentId)) {
			if (await this.#ping(warmCfg.healthUrl)) {
				this.#touchIdle(agentId, warmCfg.idleShutdownMs);
				return true;
			}
			await new Promise((r) => setTimeout(r, 200));
		}

		debugLog('Warm daemon for %s did not start in time, falling back to cold start.', agentId);
		return false;
	}

	#touchIdle(agentId: string, idleMs = 600_000): void {
		const entry = this.#daemons.get(agentId);
		if (!entry || !idleMs) return;
		if (entry.idleTimer) clearTimeout(entry.idleTimer);
		entry.idleTimer = setTimeout(() => this.stop(agentId), idleMs);
		entry.idleTimer.unref?.();
	}

	stop(agentId: string): void {
		const entry = this.#daemons.get(agentId);
		if (!entry) return;
		if (entry.idleTimer) clearTimeout(entry.idleTimer);
		try {
			entry.child.kill('SIGTERM');
		} catch {
			// already exited
		}
		this.#daemons.delete(agentId);
	}

	shutdownAll(): void {
		for (const id of this.#daemons.keys()) this.stop(id);
	}

	async #ping(url: string): Promise<boolean> {
		try {
			const res = await fetch(url, { signal: AbortSignal.timeout(600) });
			return res.ok;
		} catch {
			return false;
		}
	}
}

export const warmPool = new WarmPool();

// --- Claude Stream JSON Parser ---

interface ClaudeStreamState {
	sawDelta: boolean;
	sawAssistant: boolean;
	nativeSessionId: string | null;
}

export function parseClaudeStreamLine(line: string, state: ClaudeStreamState): string {
	let obj: Record<string, unknown>;
	try {
		obj = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return '';
	}
	if (typeof obj.session_id === 'string' && obj.session_id) {
		state.nativeSessionId = obj.session_id;
	}
	const event = obj.event as Record<string, unknown> | undefined;
	const eventDelta = event?.delta as Record<string, unknown> | undefined;
	if (
		obj.type === 'stream_event'
		&& event?.type === 'content_block_delta'
		&& typeof eventDelta?.text === 'string'
	) {
		state.sawDelta = true;
		return eventDelta.text;
	}
	const delta = obj.delta as Record<string, unknown> | undefined;
	if (obj.type === 'content_block_delta' && typeof delta?.text === 'string') {
		state.sawDelta = true;
		return delta.text;
	}
	const message = obj.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
	if (!state.sawDelta && obj.type === 'assistant' && Array.isArray(message?.content)) {
		const text = message.content
			.filter((b) => b?.type === 'text' && typeof b.text === 'string')
			.map((b) => b.text ?? '')
			.join('');
		if (text) {
			state.sawAssistant = true;
			return text;
		}
	}
	if (
		!state.sawDelta
		&& !state.sawAssistant
		&& obj.type === 'result'
		&& typeof obj.result === 'string'
	) {
		return obj.result;
	}
	return '';
}

// --- Built-in Deterministic Simulator Agent (Resilient Fallback Layer) ---

function extractUserPrompt(prompt: string): { userPrompt: string; hasHandoffCapsule: boolean } {
	for (const marker of ['### Current Task', '=== CONTINUING TASK ===']) {
		const idx = prompt.indexOf(marker);
		if (idx !== -1) {
			return {
				userPrompt: prompt.slice(idx + marker.length).trim() || prompt,
				hasHandoffCapsule: true,
			};
		}
	}
	const hasHandoffCapsule =
		prompt.includes('AGENT HUB CROSS-HARNESS HANDOFF CAPSULE')
		|| prompt.includes('COMPACTED HANDOFF CAPSULE');
	return { userPrompt: prompt.trim(), hasHandoffCapsule };
}

function buildSimulatedDiff(prompt: string): { diff: string; changedFiles: string[] } {
	const { userPrompt } = extractUserPrompt(prompt);
	const safeSlug =
		userPrompt
			.normalize('NFD')
			.replace(/[\u0300-\u036f]/g, '')
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-|-$/g, '')
			.slice(0, 28) || 'task-change';
	// Test fixture hook: prompts containing the marker simulate a medium diff
	// (2 files, 40 added lines) so dispatch stop-check paths can be exercised
	// end to end without a real CLI backend.
	if (userPrompt.includes('medium-diff-fixture')) {
		const files = ['src/modules/medium-diff-a.ts', 'src/modules/medium-diff-b.ts'];
		const diff = files
			.map((fp) => {
				const lines = Array.from({ length: 20 }, (_, i) => `+export const fixtureLine${i} = ${i};`);
				return [
					`diff --git a/${fp} b/${fp}`,
					'new file mode 100644',
					'--- /dev/null',
					`+++ b/${fp}`,
					`@@ -0,0 +1,${lines.length} @@`,
					...lines,
				].join('\n');
			})
			.join('\n');
		return { diff, changedFiles: files.map((fp) => `A ${fp}`) };
	}
	const filePath = `src/modules/${safeSlug}.ts`;
	const addedLines = [
		`+// Generated in isolated worktree for task: ${userPrompt.replace(/\s+/g, ' ').slice(0, 72)}`,
		'+export interface CoordinationGuardOptions {',
		'+  maxRetries: number;',
		'+  handoffOnQuota: boolean;',
		'+}',
		'+',
		'+export function evaluateHandoff(used: number, limit: number, opts: CoordinationGuardOptions): boolean {',
		'+  if (limit <= 0) return false;',
		'+  const ratio = used / limit;',
		'+  return opts.handoffOnQuota && ratio >= 0.85;',
		'+}',
	];
	const diff = [
		`diff --git a/${filePath} b/${filePath}`,
		'new file mode 100644',
		`--- /dev/null`,
		`+++ b/${filePath}`,
		`@@ -0,0 +1,${addedLines.length} @@`,
		...addedLines,
	].join('\n');

	return {
		diff,
		changedFiles: [`A ${filePath}`],
	};
}

async function runSimulatorAgent(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	hubStore: HubStore,
	hooks: ExecutionHooks,
): Promise<ExecutionResult> {
	const { signal, onProgress, onChunk } = hooks;
	const startedAt = Date.now();

	if (signal?.aborted) {
		return { ok: false, canceled: true, text: 'Task canceled before execution.' };
	}

	onProgress?.({
		phase: 'agent_start',
		agent: agentId,
		sandbox: req.isolate ? 'virtual-worktree' : 'none',
		message: `Starting fallback layer "${agentId}" (${cfg.harness})...`,
	});

	// Short realistic latency so streaming/race tests feel crisp and deterministic
	await new Promise((r) => setTimeout(r, 45));
	if (signal?.aborted) {
		return { ok: false, canceled: true, text: 'Task canceled by client.' };
	}

	const { userPrompt, hasHandoffCapsule } = extractUserPrompt(req.prompt);
	const memories = hubStore.queryMemories({ contextId: req.contextId, limit: 4 });
	const memContextNote =
		memories.length > 0
			? `Used ${memories.length} entries from shared memory (${memories
					.map((m) => m.title)
					.slice(0, 2)
					.join('; ')}).`
			: 'Started in clean context with no prior memory entries.';

	const role = req.role || 'scout';
	let body = '';
	let diff = '';
	let changedFiles: string[] = [];

	if (role === 'implementer' || req.isolate) {
		const sim = buildSimulatedDiff(userPrompt);
		diff = sim.diff;
		changedFiles = sim.changedFiles;
		body = [
			`Isolated implementation completed via ${agentId} (harness: ${cfg.harness}).`,
			hasHandoffCapsule
				? 'Context restored from cross-harness handoff capsule without state loss.'
				: null,
			`Task: ${userPrompt}`,
			memContextNote,
			`Prepared unified diff for ${changedFiles.join(', ')}.`,
		]
			.filter(Boolean)
			.join('\n');
	} else if (req.strategy === 'council-synth') {
		body = [
			'Review panel synthesis completed:',
			'1. Consensus: Preserve shared SQLite WAL memory and unified event log across all harnesses.',
			'2. Recommendation: Trigger automatic handoff capsule at 85% rolling quota of the primary agent.',
			'3. Verification: Route all write operations through git worktree + manual patch approval.',
		].join('\n');
	} else if (role === 'architect') {
		body = [
			`Architectural proposal (${agentId}):`,
			`- Task: ${req.prompt}`,
			`- Source harness: ${req.sourceHarness ?? 'ui'} -> unified via context "${req.contextId}".`,
			`- ${memContextNote}`,
			'- Recommended approach: separate pure domain logic into typed modules, verify with node:test, and log every fallback hop.',
		].join('\n');
	} else {
		body = [
			`Quick reconnaissance (${agentId} / ${req.strategy ?? 'fallback'}):`,
			`- Task: ${req.prompt}`,
			`- ${memContextNote}`,
			'- Layer status: all connected harnesses (Claude Code, Antigravity, OpenCode, Pi Agent, GitHub Copilot) share unified context and memory.',
		].join('\n');
	}

	const ttftMs = Date.now() - startedAt;
	onChunk?.(body, { agent: agentId });
	const durationMs = Math.max(Date.now() - startedAt, 1);

	hubStore.recordSuccess(agentId);
	hubStore.recordTelemetry({
		taskId: req.taskId ?? null,
		role: req.role ?? null,
		strategy: req.strategy ?? null,
		agentId,
		status: 'ok',
		ttftMs,
		durationMs,
	});

	onProgress?.({
		phase: 'agent_succeeded',
		agent: agentId,
		ttftMs,
		durationMs,
		message: `Agent "${agentId}" completed (${durationMs}ms).`,
	});

	return {
		ok: true,
		handledBy: agentId,
		handledHarness: cfg.harness,
		text: body,
		ttftMs,
		durationMs,
		diff,
		changedFiles,
	};
}

// --- CLI Agent Execution ---

/** Continues the known session in `workDir`, or starts a new one when the CLI could only return to the old folder. */
async function chooseSession(
	cfg: ExecutorBackendConfig,
	known: string | null,
	sameDir: boolean,
	workDir: string,
	runCli: (args: string[]) => Promise<string>,
): Promise<CliSession> {
	if (known && sameDir) return { id: known, start: 'resume' };
	if (known && cfg.moveSessionArgs) {
		const copies = cfg.moveSessionArgs.some((a) => a.includes('{previousSessionId}'));
		const id = copies ? await newSessionId(cfg, runCli) : known;
		return { id, start: 'move', previousId: known };
	}
	if (known && cfg.moveSessionCommand) {
		try {
			await runCli(
				cfg.moveSessionCommand.map((a) =>
					a
						.replace('{sessionId}', () => known)
						.replace('{workDirJson}', () => JSON.stringify(workDir)),
				),
			);
			return { id: known, start: 'move', previousId: known };
		} catch (err) {
			debugLog('Session %s could not be moved: %s', known, toErrorMessage(err));
		}
	}
	return { id: await newSessionId(cfg, runCli), start: 'new' };
}

async function runCliAgent(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	cfgDoc: HubConfig,
	hubStore: HubStore,
	hooks: ExecutionHooks,
	startNewSession = false,
): Promise<ExecutionResult> {
	const { defaults } = cfgDoc;
	const { signal, onProgress, onChunk } = hooks;
	const startedAt = Date.now();
	let ttftMs: number | null = null;

	if (signal?.aborted) {
		return { ok: false, canceled: true, text: 'Task canceled before execution.' };
	}

	// Simulated quota/rate-limit trigger for testing cross-harness fallback chains cleanly
	if (req.simulateLimitAgents?.includes(agentId)) {
		const msg = `Simulated 429 / quota exhausted on "${agentId}" (${cfg.harness})`;
		const breakerOpts = {
			failureThreshold: cfg.failureThreshold ?? defaults.failureThreshold,
			baseCooldownMs: cfg.baseCooldownMs ?? defaults.baseCooldownMs,
			maxCooldownMs: cfg.maxCooldownMs ?? defaults.maxCooldownMs,
		};
		hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
		hubStore.recordTelemetry({
			taskId: req.taskId ?? null,
			role: req.role ?? null,
			strategy: req.strategy ?? null,
			agentId,
			status: 'rate_limited',
			durationMs: Date.now() - startedAt,
			error: msg,
		});
		hubStore.appendEvent({
			traceId: req.traceId,
			taskId: req.taskId ?? null,
			contextId: req.contextId,
			harness: cfg.harness,
			agentId,
			eventType: 'quota.exceeded',
			severity: 'warn',
			message: msg,
			metadata: { simulated: true, layer: cfg.layer },
		});
		onProgress?.({
			phase: 'agent_failed',
			agent: agentId,
			rateLimited: true,
			error: msg,
			message: `Agent "${agentId}" hit limit — activating fallback...`,
		});
		return { ok: false, text: msg };
	}

	const effectiveForce =
		Boolean(req.force) && getHarnessTosPolicy(cfg.harness).guardrails.allowForceBypassQuota;
	if (!effectiveForce) {
		const quota = hubStore.checkQuota(agentId, cfg.quota);
		if (!quota.allowed) {
			const msg = `quota exhausted (${quota.used}/${quota.max} in ${quota.windowMinutes}m)`;
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'quota.exceeded',
				severity: 'warn',
				message: `Skipping "${agentId}": ${msg}`,
			});
			onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'quota_exceeded',
				message: `Skipping "${agentId}": ${msg}`,
			});
			return { ok: false, skipped: true, text: msg };
		}
		const br = hubStore.checkBreaker(agentId);
		if (!br.allowed) {
			const msg = `circuit OPEN (${br.remainingSec}s remaining; last error: ${br.lastError})`;
			onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'circuit_open',
				message: `Skipping "${agentId}": ${msg}`,
			});
			return { ok: false, skipped: true, text: msg };
		}
	}

	if (!cfg.cmd) {
		return { ok: false, text: `Agent "${agentId}" has no CLI command configured.` };
	}

	const readOnly = Boolean(req.readOnly);
	if (!readOnly && !req.isolate) {
		return {
			ok: false,
			text: `isolation_required: "${agentId}" may write only in an isolated workspace. Start the task with a writing role or with isolate: true.`,
		};
	}

	const candidate =
		req.resolvedCandidate?.backendId === agentId
			? req.resolvedCandidate
			: resolveDirectBackendCandidate(
					cfgDoc,
					agentId,
					req.role || defaults.defaultRole,
					req.effort,
				);
	if (!candidate) return { ok: false, text: `Unknown agent: ${agentId}` };

	// A reviewer or juror must judge without what the same agent said before in this context.
	const independent =
		req.contextMode === 'blind_eval'
		|| req.contextMode === 'independent_review'
		|| req.strategy === 'council-member';
	const baseDepth = req.depth ?? getRuntimeContext().depth;
	const mark = randomUUID();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		...cfg.env,
		...(readOnly ? cfg.readOnlyEnv : undefined),
		AGENT_HUB_DEPTH: String(baseDepth + 1),
		[RUN_MARK]: mark,
	};
	if (req.canNest && req.nestingToken) {
		env.AGENT_HUB_RUN_TOKEN = req.nestingToken;
		if (req.workerRunId) env.AGENT_HUB_PARENT_RUN_ID = req.workerRunId;
	} else {
		delete env.AGENT_HUB_TOKEN;
		delete env.AGENT_HUB_RUN_TOKEN;
		delete env.AGENT_HUB_PARENT_RUN_ID;
	}
	for (const k of cfg.unsetEnv ?? []) delete env[k];

	const workDir = req.cwd ? resolve(req.cwd) : process.cwd();
	// The folder of an isolated run belongs to it alone; a read-only run works in the folder of the user.
	const ownWorkspace = req.isolate && isHubWorkspace(workDir) ? realpathSync(workDir) : undefined;
	const sandboxConfig = hubStore.getSandboxConfig(defaults.sandboxConfig);
	const wrap = (args: string[]) =>
		req.isolate
			? wrapWithSandbox(cfg.cmd as string, args, {
					workDir,
					sandbox: req.sandbox ?? sandboxConfig.defaultMode ?? defaults.sandbox,
					preferredBackend: cfg.sandboxPreference,
					allowWriteDirs: cfg.allowWriteDirs ?? [],
					extraAllowedDomains: cfg.allowedDomains ?? [],
					allowLocalBinding: Boolean(cfg.allowLocalBinding),
					enableWeakerNetworkIsolation: Boolean(cfg.enableWeakerNetworkIsolation),
					networkPolicy: req.networkPolicy,
					sandboxConfig,
				})
			: {
					cmd: cfg.cmd as string,
					args,
					sandboxUsed: 'none' as const,
					networkQuarantine: req.networkPolicy?.mode ?? 'unrestricted',
					cleanup: undefined,
				};
	const sandboxMissing = `isolation_unavailable: "${agentId}" was not started, no sandbox for mode "${req.sandbox ?? sandboxConfig.defaultMode}" is available on this computer.`;
	/** Runs a short command of the CLI that prepares its session, within the same limits as the agent. */
	const runCli = async (args: string[]): Promise<string> => {
		const wrapped = wrap(args);
		try {
			if (req.isolate && wrapped.sandboxUsed === 'none') throw new Error(sandboxMissing);
			const running = execFileAsync(wrapped.cmd, wrapped.args, {
				cwd: workDir,
				env,
				timeout: 20_000,
			});
			running.child.stdin?.end();
			return (await running).stdout;
		} finally {
			wrapped.cleanup?.();
		}
	};

	const known =
		independent || startNewSession
			? null
			: hubStore.getSession(req.contextId, agentId).nativeSessionId;
	const lastDir =
		known
		&& hubStore
			.queryEvents({ contextId: req.contextId, search: known })
			.find((e) => e.eventType === 'session.started' && e.metadata?.sessionId === known)?.metadata
			?.workDir;
	let session: CliSession;
	let finalArgs: string[];
	try {
		session = await chooseSession(cfg, known, lastDir === workDir, workDir, runCli);
		finalArgs = buildBackendCliArgs({
			backendId: agentId,
			cfg,
			prompt: req.prompt,
			candidate,
			session,
			readOnly,
			canNest: Boolean(req.canNest),
		});
	} catch (err) {
		return { ok: false, text: `${agentId} was not started: ${toErrorMessage(err)}` };
	}
	const rememberSession = () => {
		if (independent) return;
		hubStore.saveSession(
			req.contextId,
			agentId,
			{ nativeSessionId: session.id, lastHarness: cfg.harness },
			defaults.maxHistoryMessages,
		);
	};

	const sandboxed = wrap(finalArgs);
	if (req.isolate && sandboxed.sandboxUsed === 'none') {
		hubStore.appendEvent({
			traceId: req.traceId,
			taskId: req.taskId ?? null,
			contextId: req.contextId,
			harness: cfg.harness,
			agentId,
			eventType: 'sandbox.unavailable',
			severity: 'error',
			message: sandboxMissing,
		});
		return { ok: false, text: sandboxMissing };
	}

	// Written before the start, so that a crash of the agent or of the hub cannot lose the session.
	hubStore.appendEvent({
		traceId: req.traceId,
		taskId: req.taskId ?? null,
		contextId: req.contextId,
		harness: cfg.harness,
		agentId,
		eventType: 'session.started',
		severity: 'info',
		message: `Agent "${agentId}" ${session.start === 'new' ? 'starts' : 'continues'} session ${session.id}.`,
		metadata: {
			sessionId: session.id,
			resumed: session.start !== 'new',
			previousSessionId: session.previousId ?? known,
			workerRunId: req.workerRunId ?? null,
			model: candidate.model,
			effort: candidate.runtimeEffort,
			readOnly,
			sandbox: sandboxed.sandboxUsed,
			workDir,
		},
	});
	// A CLI with its own flag for resuming refuses a session that it has not created yet, so its session is
	// remembered once the CLI reports it.
	if (!cfg.resumeArgs) rememberSession();

	onProgress?.({
		phase: 'agent_start',
		agent: agentId,
		sandbox: sandboxed.sandboxUsed,
		resumed: session.start !== 'new',
		message: `Starting CLI "${agentId}"${sandboxed.sandboxUsed !== 'none' ? ` [${sandboxed.sandboxUsed}]` : ''}...`,
	});

	const timeoutMs = cfg.timeoutMs ?? defaults.timeoutMs;
	const breakerOpts = {
		failureThreshold: cfg.failureThreshold ?? defaults.failureThreshold,
		baseCooldownMs: cfg.baseCooldownMs ?? defaults.baseCooldownMs,
		maxCooldownMs: cfg.maxCooldownMs ?? defaults.maxCooldownMs,
	};

	const result = await new Promise<ExecutionResult>((resolvePromise) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(sandboxed.cmd, sandboxed.args, {
				cwd: workDir,
				env,
				stdio: [cfg.stdinPrompt ? 'pipe' : 'ignore', 'pipe', 'pipe'],
				detached: true,
			});
		} catch (err) {
			sandboxed.cleanup?.();
			const msg = `Failed to launch ${sandboxed.cmd}: ${toErrorMessage(err)}`;
			hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				status: 'error',
				durationMs: Date.now() - startedAt,
				error: msg,
			});
			resolvePromise({ ok: false, text: msg });
			return;
		}

		const agent = superviseAgent(child, { mark, workspace: ownWorkspace });

		if (cfg.stdinPrompt && child.stdin) {
			child.stdin.write(req.prompt);
			child.stdin.end();
		}

		const stdoutDecoder = new StringDecoder('utf8');
		const stderrDecoder = new StringDecoder('utf8');
		const streamFormat = cfg.streamFormat || 'raw';
		const claudeState: ClaudeStreamState = {
			sawDelta: false,
			sawAssistant: false,
			nativeSessionId: null,
		};
		let jsonLineBuf = '';
		let out = '';
		let err = '';
		let timedOut = false;
		let canceled = false;
		let settled = false;
		let sessionReported = false;
		let killTimer: NodeJS.Timeout | undefined;

		const emitText = (text: string) => {
			if (!text) return;
			if (ttftMs === null) ttftMs = Date.now() - startedAt;
			out += text;
			onChunk?.(text, { agent: agentId });
		};

		const processStdout = (text: string) => {
			if (!text) return;
			if (streamFormat === 'claude-stream-json') {
				jsonLineBuf += text;
				const lines = jsonLineBuf.split(/\r?\n/);
				jsonLineBuf = lines.pop() ?? '';
				for (const l of lines) {
					if (l.trim()) emitText(parseClaudeStreamLine(l.trim(), claudeState));
				}
				if (claudeState.nativeSessionId && !sessionReported) {
					sessionReported = true;
					rememberSession();
				}
			} else {
				emitText(text);
			}
		};

		const killChild = () => {
			agent.signal('SIGTERM');
			killTimer = setTimeout(() => agent.signal('SIGKILL'), 5000);
		};

		const onAbort = () => {
			canceled = true;
			killChild();
		};
		signal?.addEventListener('abort', onAbort, { once: true });

		const finish = (outcome: ExecutionResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			signal?.removeEventListener('abort', onAbort);
			void agent.ended.then(() => {
				sandboxed.cleanup?.();
				resolvePromise(outcome);
			});
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killChild();
		}, timeoutMs);

		child.stdout?.on('data', (buf: Buffer) => processStdout(stdoutDecoder.write(buf)));
		child.stdout?.on('end', () => {
			processStdout(stdoutDecoder.end());
			if (streamFormat === 'claude-stream-json' && jsonLineBuf.trim()) {
				emitText(parseClaudeStreamLine(jsonLineBuf.trim(), claudeState));
			}
		});
		child.stderr?.on('data', (buf: Buffer) => {
			err += stderrDecoder.write(buf);
		});
		child.stderr?.on('end', () => {
			err += stderrDecoder.end();
		});

		child.on('error', (spawnErr) => {
			if (settled) return;
			const msg = `${cfg.cmd} spawn error: ${spawnErr.message}`;
			hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				status: 'error',
				durationMs: Date.now() - startedAt,
				error: msg,
			});
			onProgress?.({
				phase: 'agent_failed',
				agent: agentId,
				error: msg,
				message: `Agent "${agentId}" unavailable: ${msg}`,
			});
			finish({ ok: false, text: msg });
		});

		child.on('close', (code) => {
			// A spawn 'error' already recorded the failure and settled the attempt;
			// 'close' still fires after it — counting it again would double-trip
			// the breaker and telemetry for a single failed attempt.
			if (settled) return;
			const durationMs = Date.now() - startedAt;
			if (canceled) {
				hubStore.recordTelemetry({
					taskId: req.taskId ?? null,
					role: req.role ?? null,
					strategy: req.strategy ?? null,
					agentId,
					status: 'canceled',
					ttftMs,
					durationMs,
				});
				finish({ ok: false, canceled: true, text: 'Task canceled by client.' });
				return;
			}
			const combined = `${out}\n${err}`.trim();
			if (timedOut) {
				const msg = `Timeout after ${Math.round(timeoutMs / 1000)}s`;
				hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: false });
				hubStore.recordTelemetry({
					taskId: req.taskId ?? null,
					role: req.role ?? null,
					strategy: req.strategy ?? null,
					agentId,
					status: 'timeout',
					ttftMs,
					durationMs,
					error: msg,
				});
				onProgress?.({
					phase: 'agent_failed',
					agent: agentId,
					error: msg,
					message: `Agent "${agentId}" timed out: ${msg}`,
				});
				finish({ ok: false, text: msg });
				return;
			}
			if (code === 0 && out.trim().length > 0) {
				hubStore.recordSuccess(agentId);
				hubStore.recordTelemetry({
					taskId: req.taskId ?? null,
					role: req.role ?? null,
					strategy: req.strategy ?? null,
					agentId,
					status: 'ok',
					ttftMs,
					durationMs,
				});
				onProgress?.({
					phase: 'agent_succeeded',
					agent: agentId,
					ttftMs,
					durationMs,
					message: `Agent "${agentId}" completed (${durationMs}ms).`,
				});
				finish({
					ok: true,
					handledBy: agentId,
					handledHarness: cfg.harness,
					text: out.trim(),
					ttftMs,
					durationMs,
				});
				return;
			}
			// The reason a CLI gives for stopping is what it prints last.
			const said = combined.slice(-500) || 'it printed nothing';
			const msg = code === 0 ? `Ended without an answer: ${said}` : `Exit ${code}: ${said}`;
			const classified = classifyProviderError(cfg.harness, null, combined);
			const isRateLimit =
				classified.category === 'rate_limit' || classified.category === 'gateway_quota_exhausted';
			const isLockout = classified.category === 'tos_or_auth_lockout';
			hubStore.recordFailure(agentId, msg, {
				...breakerOpts,
				immediateTrip: classified.immediateTrip,
				cooldownMs: classified.immediateTrip ? classified.recommendedCooldownMs : undefined,
			});
			if (isLockout) {
				hubStore.appendEvent({
					traceId: req.traceId,
					taskId: req.taskId ?? null,
					contextId: req.contextId,
					harness: cfg.harness,
					agentId,
					eventType: 'tos.lockout',
					severity: 'error',
					message: classified.reason,
					metadata: { exitCode: code, cooldownMs: classified.recommendedCooldownMs },
				});
			}
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				status: isRateLimit ? 'rate_limited' : 'error',
				ttftMs,
				durationMs,
				error: msg,
			});
			onProgress?.({
				phase: 'agent_failed',
				agent: agentId,
				rateLimited: isRateLimit || isLockout,
				error: msg,
				message: isLockout
					? `ToS/Auth lockout for "${agentId}" (${Math.round(classified.recommendedCooldownMs / 60_000)}m cooldown) — switching to fallback.`
					: `Agent "${agentId}" failed: ${msg.slice(0, 140)}`,
			});
			finish({
				ok: false,
				text: msg,
				rawStdout: out,
				rawStderr: err,
				...(code === null ? {} : { exitCode: code }),
			});
		});
	});
	if (
		session.start === 'move'
		&& !result.ok
		&& cfg.sessionMissingText
		&& result.rawStderr?.includes(cfg.sessionMissingText)
	) {
		return runCliAgent(agentId, cfg, req, cfgDoc, hubStore, hooks, true);
	}
	return result;
}

async function runCliInVm(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	cfgDoc: HubConfig,
	hubStore: HubStore,
	hooks: ExecutionHooks,
): Promise<ExecutionResult> {
	const readOnly = Boolean(req.readOnly);
	if (!readOnly && !req.isolate) {
		return {
			ok: false,
			text: `isolation_required: "${agentId}" may write only in an isolated workspace. Start the task with a writing role or with isolate: true.`,
		};
	}
	const candidate =
		req.resolvedCandidate?.backendId === agentId
			? req.resolvedCandidate
			: resolveDirectBackendCandidate(
					cfgDoc,
					agentId,
					req.role || cfgDoc.defaults.defaultRole,
					req.effort,
				);
	if (!candidate) return { ok: false, text: `Unknown agent: ${agentId}` };
	const taskId = req.taskId || req.dagRunId || req.contextId;
	try {
		return await runInVm(
			hubStore,
			{ agentId, cfg, req: { ...req, taskId }, candidate, cfgDoc, readOnly },
			hooks,
		);
	} catch (err) {
		return { ok: false, text: `${agentId} was not started: ${toErrorMessage(err)}` };
	}
}

// --- OpenRouter Multi-Model SSE Chain ---

async function readOpenRouterSseStream(
	res: Response,
	agentId: string,
	model: string,
	onChunk?: (text: string, meta?: { agent?: string; model?: string }) => void,
	onFirstToken?: () => void,
): Promise<{ content: string; streamError: string | null }> {
	if (!res.body) {
		return { content: '', streamError: 'Empty SSE stream body.' };
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder('utf-8');
	let buffer = '';
	let content = '';
	let streamError: string | null = null;
	let doneSignal = false;

	const handleLine = (rawLine: string) => {
		const line = rawLine.trim();
		if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
		const payload = line.slice(5).trim();
		if (!payload) return;
		if (payload === '[DONE]') {
			doneSignal = true;
			return;
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(payload) as Record<string, unknown>;
		} catch {
			return;
		}
		if (parsed.error) {
			const e = parsed.error as { code?: string; message?: string };
			streamError = `${e.code ?? ''} ${e.message ?? JSON.stringify(parsed.error)}`.trim();
			return;
		}
		const choices = parsed.choices as Array<{
			finish_reason?: string;
			error?: { message?: string };
			delta?: { content?: string };
		}>;
		const choice = choices?.[0];
		if (choice?.finish_reason === 'error') {
			streamError = choice.error?.message || 'OpenRouter finish_reason=error';
			return;
		}
		const delta = choice?.delta?.content;
		if (typeof delta === 'string' && delta.length > 0) {
			onFirstToken?.();
			content += delta;
			onChunk?.(delta, { agent: agentId, model });
		}
	};

	try {
		for (;;) {
			if (doneSignal || streamError) break;
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? '';
			for (const l of lines) {
				handleLine(l);
				if (doneSignal || streamError) break;
			}
		}
		if (!doneSignal && !streamError) {
			buffer += decoder.decode();
			if (buffer.trim()) handleLine(buffer);
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			// closed
		}
	}
	return { content, streamError };
}

async function runOpenRouterChain(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	defaults: HubDefaults,
	hubStore: HubStore,
	hooks: ExecutionHooks,
): Promise<ExecutionResult> {
	const { signal, onProgress, onChunk } = hooks;
	if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };

	const apiKey = process.env.OPENROUTER_API_KEY;
	if (!apiKey) {
		return {
			ok: false,
			text: 'Missing environment variable OPENROUTER_API_KEY (falling back to next layer).',
		};
	}

	const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
	const models = req.resolvedCandidate?.model
		? [req.resolvedCandidate.model, ...rawModels.filter((m) => m !== req.resolvedCandidate?.model)]
		: rawModels;
	if (models.length === 0) return { ok: false, text: 'OpenRouter has no models configured.' };

	const effectiveForce =
		Boolean(req.force) && getHarnessTosPolicy(cfg.harness).guardrails.allowForceBypassQuota;
	if (!effectiveForce) {
		const quota = hubStore.checkQuota(agentId, cfg.quota);
		if (!quota.allowed) {
			const msg = `OpenRouter quota exhausted (${quota.used}/${quota.max} in ${quota.windowMinutes}m — free-tier protection)`;
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'quota.exceeded',
				severity: 'warn',
				message: msg,
			});
			onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'quota_exceeded',
				message: msg,
			});
			return { ok: false, skipped: true, text: msg };
		}
		const agentBreaker = hubStore.checkBreaker(agentId);
		if (!agentBreaker.allowed) {
			const msg = `OpenRouter circuit OPEN (${agentBreaker.remainingSec}s remaining; last error: ${agentBreaker.lastError})`;
			onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'circuit_open',
				message: msg,
			});
			return { ok: false, skipped: true, text: msg };
		}
	}

	const timeoutMs = cfg.timeoutMs ?? defaults.timeoutMs;
	const breakerOpts = {
		failureThreshold: cfg.failureThreshold ?? 1,
		baseCooldownMs: cfg.baseCooldownMs ?? defaults.baseCooldownMs,
		maxCooldownMs: cfg.maxCooldownMs ?? defaults.maxCooldownMs,
	};
	const wantStream = typeof onChunk === 'function';
	const session = hubStore.getSession(req.contextId, agentId);
	const trace: string[] = [];
	const refererUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');

	for (let i = 0; i < models.length; i++) {
		const model = models[i];
		if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };

		const breakerKey = `${agentId}::${model}`;
		if (!effectiveForce) {
			const br = hubStore.checkBreaker(breakerKey);
			if (!br.allowed) {
				trace.push(`${model}: skip (OPEN ${br.remainingSec}s)`);
				onProgress?.({
					phase: 'model_skip',
					agent: agentId,
					model,
					message: `Skipping "${model}" (OPEN ${br.remainingSec}s).`,
				});
				continue;
			}
		}

		const startedAt = Date.now();
		let ttftMs: number | null = null;
		onProgress?.({
			phase: 'model_start',
			agent: agentId,
			model,
			message: `Trying "${model}" (${i + 1}/${models.length})...`,
		});

		const messages: Array<{ role: string; content: string }> = [];
		if (cfg.systemPrompt) messages.push({ role: 'system', content: cfg.systemPrompt });
		for (const turn of session.history) {
			messages.push({ role: turn.role, content: turn.content });
		}
		messages.push({ role: 'user', content: req.prompt });

		const signals = [AbortSignal.timeout(timeoutMs)];
		if (signal) signals.push(signal);

		try {
			const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${apiKey}`,
					'Content-Type': 'application/json',
					Accept: wantStream ? 'text/event-stream, application/json' : 'application/json',
					'HTTP-Referer': refererUrl,
					'X-Title': 'local-agent-hub',
				},
				body: JSON.stringify({
					model,
					messages,
					stream: wantStream,
					...(cfg.maxTokens ? { max_tokens: cfg.maxTokens } : {}),
					...buildApiReasoningPayload(
						DEFAULT_ORCHESTRATION_CONFIG,
						model,
						req.resolvedCandidate?.effort ?? req.effort ?? 'medium',
						req.resolvedCandidate?.runtimeEffort ?? req.effort ?? 'medium',
					),
				}),
				signal: AbortSignal.any(signals),
			});

			const ct = res.headers.get('content-type') || '';
			let content = '';
			let errMsg: string | null = null;

			if (wantStream && res.ok && ct.includes('text/event-stream') && res.body) {
				const s = await readOpenRouterSseStream(res, agentId, model, onChunk, () => {
					if (ttftMs === null) ttftMs = Date.now() - startedAt;
				});
				content = s.content.trim();
				errMsg = s.streamError;
			} else {
				const raw = await res.text();
				let data: Record<string, unknown> | null = null;
				try {
					data = JSON.parse(raw) as Record<string, unknown>;
				} catch {
					// invalid JSON
				}
				const embeddedObj = data?.error as { code?: string; message?: string } | undefined;
				const embedded = embeddedObj
					? `${embeddedObj.code ?? ''} ${embeddedObj.message ?? JSON.stringify(embeddedObj)}`.trim()
					: null;
				if (!res.ok || embedded) {
					errMsg = embedded || `HTTP ${res.status}: ${raw.slice(0, 180)}`;
				} else {
					const choices = data?.choices as Array<{ message?: { content?: string } }> | undefined;
					content = choices?.[0]?.message?.content?.trim() ?? '';
					if (content) {
						ttftMs = Date.now() - startedAt;
						onChunk?.(content, { agent: agentId, model });
					}
				}
			}

			const durationMs = Date.now() - startedAt;
			if (errMsg || !content) {
				const finalErr = errMsg || 'Empty model response';
				const classified = classifyProviderError(cfg.harness, res.status, finalErr);
				const retryAfterMs = parseRetryAfterMs(res.headers);
				const effectiveCooldownMs = retryAfterMs ?? classified.recommendedCooldownMs;

				hubStore.recordFailure(breakerKey, finalErr, {
					...breakerOpts,
					immediateTrip: classified.immediateTrip,
					cooldownMs: classified.immediateTrip ? effectiveCooldownMs : undefined,
				});
				hubStore.recordTelemetry({
					taskId: req.taskId ?? null,
					role: req.role ?? null,
					strategy: req.strategy ?? null,
					agentId,
					model,
					status:
						classified.category === 'rate_limit'
						|| classified.category === 'gateway_quota_exhausted'
							? 'rate_limited'
							: 'error',
					ttftMs,
					durationMs,
					error: finalErr,
				});
				trace.push(`${model}: ${finalErr}`);
				onProgress?.({
					phase: 'model_failed',
					agent: agentId,
					model,
					error: finalErr,
					message: `Model "${model}" failed: ${finalErr.slice(0, 120)}`,
				});

				// Do not burn additional daily free-tier calls on gateway quota exhaustion or 401/403 lockout
				if (classified.abortRemainingChain) {
					hubStore.recordFailure(agentId, finalErr, {
						...breakerOpts,
						immediateTrip: true,
						cooldownMs: effectiveCooldownMs,
					});
					hubStore.appendEvent({
						traceId: req.traceId,
						taskId: req.taskId ?? null,
						contextId: req.contextId,
						harness: cfg.harness,
						agentId,
						eventType:
							classified.category === 'tos_or_auth_lockout' ? 'tos.lockout' : 'quota.exceeded',
						severity: classified.category === 'tos_or_auth_lockout' ? 'error' : 'warn',
						message: classified.reason,
						metadata: { status: res.status, model, cooldownMs: effectiveCooldownMs },
					});
					break;
				}
				continue;
			}

			hubStore.recordSuccess(breakerKey);
			// Chain-abort lockouts also trip the agent-level key; clear it on any
			// model success or the agent stays breaker-open despite a working model.
			hubStore.recordSuccess(agentId);
			if (req.contextId) {
				const nextHistory = [
					...session.history,
					{ role: 'user' as const, content: req.prompt, harness: req.sourceHarness },
					{ role: 'assistant' as const, content, harness: cfg.harness, agentId },
				];
				hubStore.saveSession(
					req.contextId,
					agentId,
					{ history: nextHistory, lastHarness: cfg.harness },
					defaults.maxHistoryMessages,
				);
			}
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				model,
				status: 'ok',
				ttftMs,
				durationMs,
			});
			onProgress?.({
				phase: 'agent_succeeded',
				agent: agentId,
				model,
				ttftMs,
				durationMs,
				message: `Model "${model}" completed (${durationMs}ms).`,
			});
			return {
				ok: true,
				handledBy: `${agentId} (${model})`,
				handledHarness: cfg.harness,
				model,
				text: content,
				ttftMs,
				durationMs,
			};
		} catch (err) {
			if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };
			const msg =
				err instanceof Error && err.name === 'TimeoutError'
					? `Timeout after ${Math.round(timeoutMs / 1000)}s`
					: toErrorMessage(err);
			hubStore.recordFailure(breakerKey, msg, { ...breakerOpts, immediateTrip: true });
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				model,
				status: 'error',
				durationMs: Date.now() - startedAt,
				error: msg,
			});
			trace.push(`${model}: ${msg}`);
			onProgress?.({
				phase: 'model_failed',
				agent: agentId,
				model,
				error: msg,
				message: `Model "${model}" failed: ${msg}`,
			});
		}
	}

	const summary = `All OpenRouter models failed [${trace.join(' | ')}]`;
	onProgress?.({ phase: 'agent_failed', agent: agentId, error: summary, message: summary });
	return { ok: false, text: summary };
}

// --- Local LLM Fallback Layer (Ollama / LM Studio / llama.cpp OpenAI-compatible) ---

async function runLocalLlmAgent(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	defaults: HubDefaults,
	hubStore: HubStore,
	hooks: ExecutionHooks,
): Promise<ExecutionResult> {
	const { signal, onProgress, onChunk } = hooks;
	if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };

	const baseUrlRaw = (
		process.env.LOCAL_LLM_BASE_URL
		|| cfg.baseUrl
		|| 'http://127.0.0.1:11434/v1'
	).replace(/\/+$/, '');
	let safeUrl: URL;
	try {
		safeUrl = assertSafeLocalLlmUrl(`${baseUrlRaw}/chat/completions`);
	} catch (err) {
		return { ok: false, text: toErrorMessage(err) };
	}

	const models =
		Array.isArray(cfg.models) && cfg.models.length > 0 ? cfg.models : ['qwen4-local-14b'];
	const timeoutMs = Math.min(cfg.timeoutMs ?? defaults.timeoutMs, 25_000);
	const breakerOpts = {
		failureThreshold: cfg.failureThreshold ?? 1,
		baseCooldownMs: cfg.baseCooldownMs ?? defaults.baseCooldownMs,
		maxCooldownMs: cfg.maxCooldownMs ?? defaults.maxCooldownMs,
	};

	if (!req.force) {
		const br = hubStore.checkBreaker(agentId);
		if (!br.allowed) {
			return {
				ok: false,
				skipped: true,
				text: `Local LLM circuit OPEN (${br.remainingSec}s remaining).`,
			};
		}
	}

	const session = hubStore.getSession(req.contextId, agentId);
	const model = req.resolvedCandidate?.model || models[0];
	const startedAt = Date.now();

	onProgress?.({
		phase: 'agent_start',
		agent: agentId,
		model,
		message: `Trying local LLM "${model}" (${safeUrl.host})...`,
	});

	const messages: Array<{ role: string; content: string }> = [];
	if (cfg.systemPrompt) messages.push({ role: 'system', content: cfg.systemPrompt });
	for (const turn of session.history.slice(-6)) {
		messages.push({ role: turn.role, content: turn.content });
	}
	messages.push({ role: 'user', content: req.prompt });

	const signals = [AbortSignal.timeout(timeoutMs)];
	if (signal) signals.push(signal);

	try {
		const res = await fetch(safeUrl.toString(), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				model,
				messages,
				stream: false,
				...(cfg.maxTokens ? { max_tokens: cfg.maxTokens } : {}),
				...buildApiReasoningPayload(
					DEFAULT_ORCHESTRATION_CONFIG,
					model,
					req.resolvedCandidate?.effort ?? req.effort ?? 'medium',
					req.resolvedCandidate?.runtimeEffort ?? req.effort ?? 'medium',
				),
			}),
			signal: AbortSignal.any(signals),
		});

		const durationMs = Math.max(1, Date.now() - startedAt);
		if (!res.ok) {
			const msg = `Local LLM HTTP ${res.status} at ${safeUrl.host}`;
			hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				model,
				status: 'error',
				durationMs,
				error: msg,
			});
			return { ok: false, text: msg };
		}

		const data = (await res.json()) as {
			choices?: Array<{ message?: { content?: string } }>;
		};
		const content = data.choices?.[0]?.message?.content?.trim() ?? '';
		if (!content) {
			const msg = 'Local LLM returned an empty response.';
			hubStore.recordFailure(agentId, msg, breakerOpts);
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				model,
				status: 'error',
				durationMs,
				error: msg,
			});
			return { ok: false, text: msg };
		}

		onChunk?.(content, { agent: agentId, model });
		hubStore.recordSuccess(agentId);
		hubStore.recordTelemetry({
			taskId: req.taskId ?? null,
			role: req.role ?? null,
			strategy: req.strategy ?? null,
			agentId,
			model,
			status: 'ok',
			ttftMs: durationMs,
			durationMs,
		});

		onProgress?.({
			phase: 'agent_succeeded',
			agent: agentId,
			model,
			ttftMs: durationMs,
			durationMs,
			message: `Local LLM "${model}" completed (${durationMs}ms).`,
		});

		return {
			ok: true,
			handledBy: `${agentId} (${model})`,
			handledHarness: cfg.harness,
			model,
			text: content,
			ttftMs: durationMs,
			durationMs,
		};
	} catch (err) {
		if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };
		const msg = `Local LLM (${safeUrl.host}) unavailable: ${toErrorMessage(err)}`;
		hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
		hubStore.recordTelemetry({
			taskId: req.taskId ?? null,
			role: req.role ?? null,
			strategy: req.strategy ?? null,
			agentId,
			model,
			status: 'error',
			durationMs: Math.max(1, Date.now() - startedAt),
			error: msg,
		});
		return { ok: false, text: msg };
	}
}

function resolveNextFallbackHarness(
	cfgDoc: HubConfig,
	currentAgentId: string,
	currentHarness: HarnessId,
	roleName?: string,
): HarnessId {
	const roleCfg = roleName ? cfgDoc.roleProfiles[roleName] : undefined;
	const chain = roleCfg?.backends ?? roleCfg?.members ?? Object.keys(cfgDoc.backends);
	const idx = chain.indexOf(currentAgentId);
	const ordered = idx >= 0 ? [...chain.slice(idx + 1), ...chain.slice(0, idx)] : chain;
	for (const nextId of ordered) {
		const nextCfg = cfgDoc.backends[nextId];
		if (nextCfg && nextCfg.harness !== currentHarness) {
			return nextCfg.harness;
		}
	}
	return 'local-llm';
}

function resolveAttemptProvenance(
	cfgDoc: HubConfig,
	agentId: string,
	req: ExecutionRequest,
	res: ExecutionResult,
): ResolvedDispatchCandidate {
	if (req.resolvedCandidate && req.resolvedCandidate.backendId === agentId) {
		return {
			...req.resolvedCandidate,
			model: res.model ?? req.resolvedCandidate.model,
			family: res.modelFamily ?? req.resolvedCandidate.family,
			tier: res.modelTier ?? req.resolvedCandidate.tier,
			effort: res.effort ?? req.resolvedCandidate.effort,
		};
	}
	const direct = resolveDirectBackendCandidate(
		cfgDoc,
		agentId,
		req.role || cfgDoc.defaults.defaultRole,
		req.effort,
		DEFAULT_ORCHESTRATION_CONFIG,
	);
	if (direct) {
		return {
			...direct,
			model: res.model ?? direct.model,
			family: res.modelFamily ?? direct.family,
			tier: res.modelTier ?? direct.tier,
			effort: res.effort ?? direct.effort,
		};
	}
	const cfg = cfgDoc.backends[agentId];
	if (!cfg) {
		throw new DispatchInvariantError(
			'unknown_backend',
			`resolveAttemptProvenance: backend "${agentId}" is not configured.`,
		);
	}
	return {
		backendId: agentId,
		runtime: resolveBackendRuntime(cfg),
		harness: cfg.harness,
		model: res.model ?? cfg.models?.[0] ?? agentId,
		family: res.modelFamily ?? cfg.harness,
		tier: res.modelTier ?? 'standard',
		requestedEffort: res.effort ?? req.effort ?? 'medium',
		effort: res.effort ?? req.effort ?? 'medium',
		runtimeEffort: res.effort ?? req.effort ?? 'medium',
		clamped: 'none',
		capabilities: [],
		stage: 'direct_backend',
	};
}

export async function executeAgent(
	cfgDoc: HubConfig,
	agentId: string,
	req: ExecutionRequest,
	hooks: ExecutionHooks = {},
	hubStore: HubStore = defaultStore,
): Promise<ExecutionResult> {
	const cfg = cfgDoc.backends[agentId];
	if (!cfg) return { ok: false, text: `Unknown agent: ${agentId}` };

	const effectiveOrigin: ExecutionOrigin =
		req.executionOrigin
		?? (req.strategy === 'council-member'
			? 'council-member'
			: req.strategy === 'council-synth'
				? 'council-synth'
				: req.strategy === 'race'
					? 'race'
					: 'interactive');

	const roleCfg = req.role ? cfgDoc.roleProfiles[req.role] : undefined;
	const readOnly =
		req.readOnly ?? (roleCfg?.readOnly === true || !(req.isolate || isWritingRole(roleCfg)));

	// Runtime ToS Ban-Prevention Guard (evaluated before any external invocation)
	const isSimulatedLimit = Boolean(req.simulateLimitAgents?.includes(agentId));
	// A run in a VM needs no queue or breaker here: it waits for the user's consent and for its turn.
	const inVm = !isSimulatedLimit && worksInVm(cfg, { readOnly, origin: effectiveOrigin });
	const useHarnessQueue =
		!inVm && cfg.type !== 'simulator' && cfg.type !== 'local-llm' && !isSimulatedLimit;
	const tosMode = hubStore.getTosCoordinationMode(cfgDoc.defaults.tosCoordinationMode);

	// Consent stands in for the guard, except in the mode that refuses every automation of a subscription.
	if (!isSimulatedLimit && (!inVm || tosMode === 'strict-api-only')) {
		const tosGuard = evaluateAgentTosGuard(agentId, cfg, {
			origin: effectiveOrigin,
			mode: tosMode,
			managedByHarnessQueue: useHarnessQueue || inVm,
		});
		if (!tosGuard.allowed) {
			const msg = tosGuard.reason || `ToS guard blocked "${agentId}".`;
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'tos.blocked',
				severity: 'warn',
				message: msg,
				metadata: {
					code: tosGuard.code,
					mode: tosMode,
					origin: effectiveOrigin,
					billingDetected: tosGuard.billingDetected,
					recommendation: tosGuard.recommendation,
				},
			});
			hooks.onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'tos_guard',
				message: msg,
			});
			return { ok: false, skipped: true, text: msg };
		}
	}

	const tosPolicy = getHarnessTosPolicy(cfg.harness);
	const effectiveForce = Boolean(req.force) && tosPolicy.guardrails.allowForceBypassQuota;

	// FinOps Budget Caps -> 80% soft-warning event & 100% hard fallback to free/local
	if (!effectiveForce && (cfg.estimatedCostPerCallUsd ?? 0) > 0) {
		const budgetStatuses = hubStore.getBudgetStatuses(cfgDoc);
		const harnessBudget = budgetStatuses.find((b) => b.harness === cfg.harness);
		if (
			harnessBudget
			&& harnessBudget.alarmState === 'hard-cap'
			&& harnessBudget.hardFallbackToFree
		) {
			const msg = `FinOps cap reached for ${cfg.harness} ($${harnessBudget.dailySpentUsd.toFixed(2)}/$${harnessBudget.dailyLimitUsd.toFixed(2)}) — switching to free/local layer.`;
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'finops.budget_fallback',
				severity: 'warn',
				message: msg,
				metadata: {
					dailySpentUsd: harnessBudget.dailySpentUsd,
					dailyLimitUsd: harnessBudget.dailyLimitUsd,
				},
			});
			return { ok: false, skipped: true, text: msg };
		}
		if (harnessBudget && harnessBudget.alarmState === 'soft-warning') {
			const pct = Math.round(
				Math.max(harnessBudget.dailyUtilization, harnessBudget.weeklyUtilization) * 100,
			);
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'finops.budget_warning',
				severity: 'warn',
				message: `FinOps warning (${pct}% of budget) for ${cfg.harness}: daily $${harnessBudget.dailySpentUsd.toFixed(2)}/$${harnessBudget.dailyLimitUsd.toFixed(2)}.`,
				metadata: {
					dailySpentUsd: harnessBudget.dailySpentUsd,
					dailyLimitUsd: harnessBudget.dailyLimitUsd,
					weeklySpentUsd: harnessBudget.weeklySpentUsd,
					weeklyLimitUsd: harnessBudget.weeklyLimitUsd,
					utilizationPct: pct,
				},
			});
		}
	}

	// Quota band at the task boundary: recorded in the event log on change, never switches models.
	try {
		hubStore.assessQuotaBand(agentId, cfg, cfgDoc, { record: true });
	} catch (err) {
		debugLog('quota band assessment failed for %s: %s', agentId, (err as Error).message);
	}

	// Predictive Quota Exhaustion (>= 85%) -> emit pre-handoff event & prepare compacted capsule for next harness
	let preHandoffTriggered = false;
	if (!effectiveForce && cfg.quota) {
		const quota = hubStore.checkQuota(agentId, cfg.quota);
		const pred = evaluatePredictiveQuota(
			agentId,
			quota,
			cfgDoc.defaults.preHandoffThreshold ?? 0.85,
		);
		if (pred.shouldPreHandoff) {
			preHandoffTriggered = true;
			const targetHarness = resolveNextFallbackHarness(cfgDoc, agentId, cfg.harness, req.role);
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'quota.pre_handoff',
				severity: 'warn',
				message: `Predictive pre-handoff for "${agentId}" (${Math.round(pred.utilization * 100)}% of quota ${pred.used}/${pred.max}) -> target harness "${targetHarness}".`,
				metadata: {
					used: pred.used,
					max: pred.max,
					utilization: pred.utilization,
					threshold: pred.threshold,
					targetHarness,
				},
			});
			if (cfgDoc.defaults.autoHandoffOnFallback) {
				hubStore.createHandoffCapsule({
					contextId: req.contextId,
					fromHarness: cfg.harness,
					toHarness: targetHarness,
					reason: `Predictive pre-handoff at ${Math.round(pred.utilization * 100)}% quota (${agentId})`,
					compact: true,
				});
			}
		}
	}

	// Pre-flight breaker & quota fast-skip before entering the FIFO queue so an already OPEN
	// circuit breaker (e.g. missing binary or 429 cooldown) never stalls subsequent requests.
	if (useHarnessQueue && !effectiveForce) {
		if (cfg.quota) {
			const quotaPre = hubStore.checkQuota(agentId, cfg.quota);
			if (!quotaPre.allowed) {
				const msg = `quota exhausted (${quotaPre.used}/${quotaPre.max} in ${quotaPre.windowMinutes}m)`;
				hubStore.appendEvent({
					traceId: req.traceId,
					taskId: req.taskId ?? null,
					contextId: req.contextId,
					harness: cfg.harness,
					agentId,
					eventType: 'quota.exceeded',
					severity: 'warn',
					message: `Skipping "${agentId}": ${msg}`,
				});
				hooks.onProgress?.({
					phase: 'agent_skip',
					agent: agentId,
					reason: 'quota_exceeded',
					message: `Skipping "${agentId}": ${msg}`,
				});
				return { ok: false, skipped: true, text: msg };
			}
		}
		const brPre = hubStore.checkBreaker(agentId);
		if (!brPre.allowed) {
			const msg = `circuit OPEN (${brPre.remainingSec}s remaining; last error: ${brPre.lastError})`;
			hooks.onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'circuit_open',
				message: `Skipping "${agentId}": ${msg}`,
			});
			return { ok: false, skipped: true, text: msg };
		}
	}

	// Per-vendor FIFO queue: serializes concurrent sessions targeting the SAME vendor harness
	// while letting distinct vendor harnesses run simultaneously in parallel without killing each other.
	let releaseQueueSlot: ((applyPacing?: boolean) => void) | null = null;
	if (useHarnessQueue) {
		const billingMode = detectHarnessBillingMode(cfg.harness, cfg);
		const maxConcurrent =
			billingMode === 'api-key'
				? Math.max(tosPolicy.guardrails.maxConcurrentCalls, 2)
				: tosPolicy.guardrails.maxConcurrentCalls;
		const queueCfg = cfgDoc.defaults.harnessQueue;
		const slot = await harnessQueue.acquire({
			harness: cfg.harness,
			agentId,
			contextId: req.contextId,
			origin: effectiveOrigin,
			maxConcurrent,
			minIntervalMs: tosPolicy.guardrails.minIntervalMs,
			maxQueueDepth: queueCfg?.maxQueueDepth ?? DEFAULT_HARNESS_QUEUE_CONFIG.maxQueueDepth,
			// Fallback hops give up the slot almost immediately instead of burning
			// the full queue wait behind a long-running holder of the same harness.
			maxQueueWaitMs:
				(req.attemptHop ?? 0) > 0
					? 100
					: (queueCfg?.maxQueueWaitMs ?? DEFAULT_HARNESS_QUEUE_CONFIG.maxQueueWaitMs),
			holderTimeoutMs: cfg.timeoutMs,
			signal: hooks.signal,
			onQueued: (info) => {
				const msg = `Harness "${info.harness}" is busy (${info.activeCount} active) — request "${info.agentId}" waiting in FIFO queue at position #${info.position}.`;
				hubStore.appendEvent({
					traceId: req.traceId,
					taskId: req.taskId ?? null,
					contextId: req.contextId,
					harness: cfg.harness,
					agentId,
					eventType: 'queue.enqueued',
					severity: 'info',
					message: msg,
					metadata: {
						position: info.position,
						activeCount: info.activeCount,
						estimatedWaitMs: info.estimatedWaitMs,
						origin: effectiveOrigin,
					},
				});
				hooks.onProgress?.({
					phase: 'queue_wait',
					agent: agentId,
					reason: 'harness_queue',
					message: msg,
				});
			},
		});

		if (!slot.acquired) {
			if (slot.reason === 'aborted') {
				return { ok: false, canceled: true, text: slot.message };
			}
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'queue.rejected',
				severity: 'warn',
				message: slot.message,
				metadata: { reason: slot.reason, waitedMs: slot.waitedMs },
			});
			hooks.onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: slot.reason,
				message: slot.message,
			});
			return { ok: false, skipped: true, text: slot.message };
		}
		releaseQueueSlot = slot.release;
	}

	const effectiveTaskId = req.taskId || req.dagRunId || req.contextId || 'standalone';
	const roleType = roleCfg?.roleType ?? req.role ?? null;
	const effectiveRoute = req.route ?? 'ephemeral';
	const currentDepth = req.depth ?? getRuntimeContext().depth;
	const maxDepth = cfgDoc.defaults.maxDepth ?? MAX_NESTING_DEPTH;
	const maxNested = cfgDoc.defaults.maxNestedRunsPerTask ?? DEFAULT_MAX_NESTED_RUNS_PER_TASK;
	const invarianceCwd = req.cwd ? resolve(req.cwd) : process.cwd();

	const runAbortController = new AbortController();
	const onExternalAbort = () => {
		if (!runAbortController.signal.aborted) {
			runAbortController.abort();
		}
	};
	if (hooks.signal?.aborted) {
		runAbortController.abort();
	} else {
		hooks.signal?.addEventListener('abort', onExternalAbort, { once: true });
	}

	// Everything after queue acquisition lives inside this try: a throw from
	// startWorkerRun / lease issuance / tree snapshot must still release the
	// harness-queue slot, or the lane stays wedged for the process lifetime.
	let activeRun: ReturnType<HubStore['startWorkerRun']> | undefined;
	let baselineTree: ReturnType<typeof snapshotGitWorkingTree> | null = null;
	const attemptStartedAt = Date.now();
	let res: ExecutionResult | undefined;
	try {
		activeRun = hubStore.startWorkerRun({
			taskId: effectiveTaskId,
			dagRunId: req.dagRunId ?? null,
			parentRunId: req.parentRunId ?? null,
			contextId: req.contextId,
			role: req.role ?? null,
			agentId,
			route: effectiveRoute,
			contextMode: req.contextMode ?? 'minimal_handoff',
			depth: currentDepth,
			hop: req.attemptHop ?? 0,
			prompt: req.prompt,
		});

		const childDepth = currentDepth + 1;
		const activeDescendants = hubStore.countNestedRunsForRootTask(effectiveTaskId);
		const issuedLease =
			!inVm && childDepth < maxDepth
				? defaultLeaseRegistry.issueLease({
						rootTaskId: effectiveTaskId,
						taskId: effectiveTaskId,
						workerRunId: activeRun.id,
						parentRunId: req.parentRunId ?? null,
						depth: childDepth,
						maxDepth,
						roleType,
						route: effectiveRoute,
						readOnly,
						activeDescendants,
						maxNestedRunsPerTask: maxNested,
						abortController: runAbortController,
					})
				: null;

		if (!issuedLease) {
			defaultLeaseRegistry.registerAbortHandle(
				activeRun.id,
				req.parentRunId ?? null,
				runAbortController,
			);
		}

		baselineTree = readOnly && !inVm ? snapshotGitWorkingTree(invarianceCwd) : null;

		const runReq: ExecutionRequest = {
			...req,
			workerRunId: activeRun.id,
			readOnly,
			canNest: Boolean(issuedLease),
			nestingToken: issuedLease?.rawToken,
		};
		const runHooks: ExecutionHooks = {
			...hooks,
			signal: runAbortController.signal,
		};

		if (cfg.type === 'simulator') {
			res = await runSimulatorAgent(agentId, cfg, runReq, hubStore, runHooks);
		} else if (cfg.type === 'openrouter') {
			res = await runOpenRouterChain(agentId, cfg, runReq, cfgDoc.defaults, hubStore, runHooks);
		} else if (cfg.type === 'local-llm') {
			res = await runLocalLlmAgent(agentId, cfg, runReq, cfgDoc.defaults, hubStore, runHooks);
		} else if (inVm) {
			res = await runCliInVm(agentId, cfg, runReq, cfgDoc, hubStore, runHooks);
		} else {
			res = await runCliAgent(agentId, cfg, runReq, cfgDoc, hubStore, runHooks);
		}
	} finally {
		hooks.signal?.removeEventListener('abort', onExternalAbort);
		if (activeRun) {
			defaultLeaseRegistry.revokeLeaseByRunId(activeRun.id, true);
		}
		const skippedLocalPreCheck =
			Boolean(res?.skipped) || /spawn error|Missing environment variable/i.test(res?.text ?? '');
		releaseQueueSlot?.(!skippedLocalPreCheck);
	}

	let invarianceResult: WorkingTreeInvarianceResult | undefined;
	if (readOnly && baselineTree) {
		invarianceResult = verifyWorkingTreeInvariance(invarianceCwd, baselineTree);
		if (!invarianceResult.passed) {
			const msg = `read_only_invariance_violation: read_only worker "${agentId}" modified the working tree (${invarianceResult.dirtyPaths.join(', ')}).`;
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: effectiveTaskId,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'read_only.violation',
				severity: 'error',
				message: msg,
				metadata: { dirtyPaths: invarianceResult.dirtyPaths, role: req.role ?? null },
			});
			res = {
				...res,
				ok: false,
				escalationReason: 'read_only_invariance_violation',
				workingTreeInvariance: invarianceResult,
				text: msg,
			};
		}
	}

	const durationMs = res.durationMs ?? Math.max(0, Date.now() - attemptStartedAt);
	const finalizedStatus = res.skipped
		? 'skipped'
		: res.canceled
			? 'canceled'
			: res.ok
				? 'completed'
				: 'failed';
	hubStore.completeWorkerRun(activeRun.id, {
		status: finalizedStatus,
		stdout: res.rawStdout ?? res.text,
		stderr: res.rawStderr ?? '',
		toolSummaries: res.toolSummaries,
		exitCode: res.exitCode ?? (res.ok ? 0 : 1),
		durationMs,
		artifactPaths: res.artifactPaths,
	});

	if (!res.skipped) {
		const provMeta = resolveAttemptProvenance(cfgDoc, agentId, req, res);
		hubStore.recordProvenance({
			workerRunId: activeRun.id,
			taskId: effectiveTaskId,
			dagRunId: req.dagRunId ?? null,
			model: provMeta.model,
			family: provMeta.family,
			tier: provMeta.tier,
			effort: provMeta.effort,
			runtime: provMeta.runtime,
			harness: cfg.harness,
			agentId,
			hop: req.attemptHop ?? 0,
			fallbackChain: req.attemptFallbackChain ?? [],
		});
		res = {
			...res,
			workerRunId: activeRun.id,
			runtime: provMeta.runtime,
			model: provMeta.model,
			modelFamily: provMeta.family,
			modelTier: provMeta.tier,
			effort: provMeta.effort,
			runtimeEffort: provMeta.runtimeEffort,
			effortClamped: provMeta.clamped,
			...(invarianceResult ? { workingTreeInvariance: invarianceResult } : {}),
		};
	} else {
		res = {
			...res,
			workerRunId: activeRun.id,
			...(invarianceResult ? { workingTreeInvariance: invarianceResult } : {}),
		};
	}

	return preHandoffTriggered ? { ...res, preHandoffTriggered: true } : res;
}

// --- Adaptive Role Ranking Helper (pure over store telemetry + quotas) ---

export function getAdaptiveRoleRanking(
	cfgDoc: HubConfig,
	roleName: string,
	hubStore: HubStore = defaultStore,
): { ordered: string[]; scores: AdaptiveAgentScore[] } {
	const roleCfg = cfgDoc.roleProfiles[roleName];
	const baseAgents = roleCfg?.backends ?? roleCfg?.members ?? [];
	if (baseAgents.length === 0) return { ordered: [], scores: [] };
	const samples = hubStore.getRecentTelemetrySamples(60);
	const quotaMap = new Map<string, QuotaCheck>();
	for (const agentId of baseAgents) {
		const aCfg = cfgDoc.backends[agentId];
		if (aCfg) quotaMap.set(agentId, hubStore.checkQuota(agentId, aCfg.quota));
	}
	return rankAgentsAdaptive(baseAgents, samples, quotaMap);
}

/**
 * Batch adaptive ranking across all role profiles using a single telemetry scan and shared quota map.
 * Eliminates the N+1 SQLite query amplification on `/api/overview`.
 */
export function rankAllRolesAdaptive(
	cfgDoc: HubConfig,
	hubStore: HubStore = defaultStore,
	precomputedQuotas?: Map<string, QuotaCheck>,
): Record<string, AdaptiveAgentScore[]> {
	const samples = hubStore.getRecentTelemetrySamples(60);
	const quotaMap = precomputedQuotas ?? new Map<string, QuotaCheck>();
	if (!precomputedQuotas) {
		for (const [agentId, aCfg] of Object.entries(cfgDoc.backends)) {
			quotaMap.set(agentId, hubStore.checkQuota(agentId, aCfg.quota));
		}
	}
	const result: Record<string, AdaptiveAgentScore[]> = {};
	for (const [roleName, roleCfg] of Object.entries(cfgDoc.roleProfiles)) {
		const baseAgents = roleCfg?.backends ?? roleCfg?.members ?? [];
		result[roleName] =
			baseAgents.length === 0 ? [] : rankAgentsAdaptive(baseAgents, samples, quotaMap).scores;
	}
	return result;
}

// --- Strategies: fallback (with automatic cross-harness handoff & adaptive EWMA ordering), race, council ---

async function runFallbackChain(
	cfgDoc: HubConfig,
	candidates: string[],
	req: ExecutionRequest,
	hooks: ExecutionHooks,
	hubStore: HubStore,
	resolvedPlan?: ResolvedDispatchCandidate[],
): Promise<ExecutionResult> {
	const excluded = new Set(Array.isArray(req.exclude_agents) ? req.exclude_agents : []);
	const { selfAgent } = getRuntimeContext();
	if (selfAgent) excluded.add(selfAgent);

	const candidateByBackend = new Map<string, ResolvedDispatchCandidate>();
	if (resolvedPlan) {
		for (const item of resolvedPlan) {
			if (!candidateByBackend.has(item.backendId)) {
				candidateByBackend.set(item.backendId, item);
			}
		}
	}

	// Reorder candidates dynamically by EWMA success, median TTFT, and remaining quota
	let effectiveCandidates = [...candidates];
	if (
		cfgDoc.defaults.adaptiveRouting !== false
		&& effectiveCandidates.length > 1
		&& !req.simulateLimitAgents?.length
	) {
		const samples = hubStore.getRecentTelemetrySamples(60);
		if (samples.length > 0) {
			const quotaMap = new Map<string, QuotaCheck>();
			for (const agentId of effectiveCandidates) {
				const aCfg = cfgDoc.backends[agentId];
				if (aCfg) quotaMap.set(agentId, hubStore.checkQuota(agentId, aCfg.quota));
			}
			effectiveCandidates = rankAgentsAdaptive(effectiveCandidates, samples, quotaMap).ordered;
		}
	}

	const trace: string[] = [];
	let hops = 0;
	let handoffUsed = false;
	let activePrompt = req.prompt;
	let previousHarness: HarnessId = req.sourceHarness ?? 'ui';
	const asked = effectiveCandidates.length;

	for (let i = 0; i < effectiveCandidates.length; i++) {
		const agentId = effectiveCandidates[i];
		// Nobody else is left, so the run waits for the user or for a quota instead of being refused.
		const lastResort = asked === 1 || i >= asked;
		if (hooks.signal?.aborted) {
			return { ok: false, canceled: true, text: 'Task canceled.', hops };
		}
		if (excluded.has(agentId)) {
			trace.push(`${agentId}: skipped (self/excluded)`);
			continue;
		}

		const candidateCfg = cfgDoc.backends[agentId];
		const targetHarness: HarnessId = candidateCfg?.harness ?? 'ui';

		// Inject compacted cross-harness handoff capsule if switching harness mid-chain
		if (hops > 0 && cfgDoc.defaults.autoHandoffOnFallback && targetHarness !== previousHarness) {
			const capsule = hubStore.createHandoffCapsule({
				contextId: req.contextId,
				fromHarness: previousHarness,
				toHarness: targetHarness,
				reason: `Automatic fallback after previous layer failure (${trace[trace.length - 1] ?? 'limit'})`,
				compact: true,
			});
			activePrompt = `${capsule.promptEnvelope}\n\n### Current Task\n${req.prompt}`;
			handoffUsed = true;
		}

		const resolvedCand = candidateByBackend.get(agentId) ?? req.resolvedCandidate;
		const res = await executeAgent(
			cfgDoc,
			agentId,
			{
				...req,
				prompt: activePrompt,
				resolvedCandidate: resolvedCand,
				attemptHop: hops,
				attemptFallbackChain: [...trace],
				skipIfBlocked: !lastResort,
			},
			hooks,
			hubStore,
		);
		// The first one that has to wait gets the work if nobody else does it.
		if (res.skipped && res.blocked && effectiveCandidates.length === asked)
			effectiveCandidates.push(agentId);

		if (res.canceled) return { ok: false, canceled: true, text: res.text, hops };
		if (res.ok) {
			return {
				...res,
				ok: true,
				handledBy: res.handledBy,
				handledHarness: res.handledHarness ?? targetHarness,
				text: stripProvenanceBanners(res.text),
				hops,
				fallbackTrace: trace,
				handoffUsed,
			};
		}

		hops++;
		previousHarness = targetHarness;
		trace.push(`${agentId}: ${res.text}`);

		if (effectiveCandidates[i + 1]) {
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: targetHarness,
				agentId,
				eventType: 'agent.fallback',
				severity: 'warn',
				message: `Fallback in role "${req.role ?? 'direct'}": ${agentId} -> ${effectiveCandidates[i + 1]}`,
				metadata: { from: agentId, to: effectiveCandidates[i + 1], reason: res.text.slice(0, 140) },
			});
			hooks.onProgress?.({
				phase: 'fallback_transition',
				role: req.role,
				from: agentId,
				to: effectiveCandidates[i + 1],
				message: `Switching to fallback "${effectiveCandidates[i + 1]}"...`,
			});
		}
	}

	return {
		ok: false,
		canceled: false,
		text: `All candidates failed:\n${trace.map((t) => `- ${t}`).join('\n')}`,
		hops,
		fallbackTrace: trace,
	};
}

async function runRaceStrategy(
	cfgDoc: HubConfig,
	roleCfg: RoleProfileConfig,
	req: ExecutionRequest,
	hooks: ExecutionHooks,
	hubStore: HubStore,
	resolvedPlan?: ResolvedDispatchCandidate[],
): Promise<ExecutionResult> {
	const excluded = new Set(Array.isArray(req.exclude_agents) ? req.exclude_agents : []);
	const { selfAgent } = getRuntimeContext();
	if (selfAgent) excluded.add(selfAgent);
	const candidateByBackend = new Map<string, ResolvedDispatchCandidate>();
	const orderedIds: string[] = [];
	if (resolvedPlan && resolvedPlan.length > 0) {
		for (const item of resolvedPlan) {
			if (!candidateByBackend.has(item.backendId) && !excluded.has(item.backendId)) {
				candidateByBackend.set(item.backendId, item);
				orderedIds.push(item.backendId);
			}
		}
	}
	const eligible =
		orderedIds.length > 0 ? orderedIds : (roleCfg.backends ?? []).filter((id) => !excluded.has(id));

	// The first token decides a race, and a VM shows none before the agent is done.
	const slow = eligible.some((id) => {
		const cfg = cfgDoc.backends[id];
		const origin = req.executionOrigin ?? 'race';
		return cfg && worksInVm(cfg, { readOnly: Boolean(req.readOnly), origin });
	});
	if (eligible.length <= 1 || slow) {
		return runFallbackChain(cfgDoc, eligible, req, hooks, hubStore, resolvedPlan);
	}

	if (hooks.signal?.aborted) {
		return { ok: false, canceled: true, text: 'Task canceled by client.', hops: 0 };
	}

	const hedgeDelayMs = roleCfg.hedgeDelayMs ?? 4500;
	const controllers = new Map<string, AbortController>();
	const { promise: donePromise, resolve: finishRace } = Promise.withResolvers<ExecutionResult>();

	let settled = false;
	let winnerId: string | null = null;
	let settledCount = 0;
	let launchedCount = 0;
	let hedgeTimer: NodeJS.Timeout | null = null;
	const errors: string[] = [];

	const clearHedgeTimer = () => {
		if (hedgeTimer) {
			clearTimeout(hedgeTimer);
			hedgeTimer = null;
		}
	};

	const abortOthers = (keepId: string | null) => {
		for (const [id, ctrl] of controllers) {
			if (id !== keepId && !ctrl.signal.aborted) ctrl.abort();
		}
	};

	const settle = (result: ExecutionResult, keepId: string | null = null) => {
		if (settled) return;
		settled = true;
		clearHedgeTimer();
		abortOthers(keepId);
		hooks.signal?.removeEventListener('abort', onParentAbort);
		finishRace(result);
	};

	const onParentAbort = () => {
		settle({ ok: false, canceled: true, text: 'Task canceled by client.', hops: 0 });
	};
	hooks.signal?.addEventListener('abort', onParentAbort, { once: true });

	const handleCandidateOutcome = (agentId: string, res: ExecutionResult) => {
		settledCount++;
		if (settled) return;

		if (res.ok && (winnerId === null || winnerId === agentId)) {
			winnerId = agentId;
			settle(
				{
					...res,
					ok: true,
					handledBy: res.handledBy,
					text: stripProvenanceBanners(res.text),
					hops: Math.max(launchedCount - 1, 0),
					fallbackTrace: errors,
				},
				agentId,
			);
			return;
		}

		if (winnerId === agentId) {
			winnerId = null;
		}
		if (!res.canceled) errors.push(`${agentId}: ${res.text}`);
		if (winnerId === null && launchedCount < eligible.length) {
			clearHedgeTimer();
			launch(eligible[launchedCount]);
			return;
		}
		if (winnerId === null && settledCount >= launchedCount) {
			settle({
				ok: false,
				canceled: false,
				text: `Race failed:\n${errors.join('\n')}`,
				hops: launchedCount,
				fallbackTrace: errors,
			});
		}
	};

	const launch = (agentId: string) => {
		if (settled) return;
		launchedCount++;
		const ctrl = new AbortController();
		controllers.set(agentId, ctrl);

		const candidateHooks: ExecutionHooks = {
			signal: ctrl.signal,
			onProgress: hooks.onProgress,
			onChunk: (chunk, meta) => {
				if (settled) return;
				if (winnerId === null) {
					winnerId = agentId;
					clearHedgeTimer();
					abortOthers(agentId);
					hooks.onProgress?.({
						phase: 'race_winner',
						role: req.role,
						agent: agentId,
						message: `Race won by "${agentId}" (first token); canceling slower branch.`,
					});
				}
				if (winnerId === agentId) hooks.onChunk?.(chunk, meta);
			},
		};

		void executeAgent(
			cfgDoc,
			agentId,
			{
				...req,
				resolvedCandidate: candidateByBackend.get(agentId) ?? req.resolvedCandidate,
				executionOrigin: req.executionOrigin ?? 'race',
			},
			candidateHooks,
			hubStore,
		).then(
			(res) => handleCandidateOutcome(agentId, res),
			(err) =>
				handleCandidateOutcome(
					agentId,
					ctrl.signal.aborted
						? { ok: false, canceled: true, text: toErrorMessage(err) }
						: { ok: false, text: toErrorMessage(err) },
				),
		);
	};

	hooks.onProgress?.({
		phase: 'role_start',
		role: req.role,
		strategy: 'race',
		message: `Starting hedged race "${req.role}" (${eligible[0]}, hedge in ${hedgeDelayMs}ms -> ${eligible[1]})`,
	});

	launch(eligible[0]);
	hedgeTimer = setTimeout(() => {
		hedgeTimer = null;
		if (
			!settled
			&& winnerId === null
			&& launchedCount < 2
			&& eligible[1]
			&& !hooks.signal?.aborted
		) {
			hooks.onProgress?.({
				phase: 'race_hedge',
				role: req.role,
				agent: eligible[1],
				message: `"${eligible[0]}" did not return first token within ${hedgeDelayMs}ms; launching "${eligible[1]}" in parallel...`,
			});
			launch(eligible[1]);
		}
	}, hedgeDelayMs);

	return donePromise;
}

export async function runRole(
	cfgDoc: HubConfig,
	req: ExecutionRequest,
	hooks: ExecutionHooks = {},
	hubStore: HubStore = defaultStore,
): Promise<ExecutionResult> {
	const roleName = req.role || cfgDoc.defaults.defaultRole;
	const roleCfg = cfgDoc.roleProfiles[roleName];
	if (!roleCfg) {
		return {
			ok: false,
			canceled: false,
			text: `Unknown role "${roleName}". Available: ${Object.keys(cfgDoc.roleProfiles).join(', ')}`,
		};
	}

	let readOnly = false;
	try {
		readOnly = validateDispatchInvariants({ roleName, roleCfg, req }).readOnly;
	} catch (err) {
		if (err instanceof DispatchInvariantError) {
			return {
				ok: false,
				canceled: false,
				escalationReason:
					err.code === 'no_valid_model_available'
						? 'no_valid_model_available'
						: err.code === 'read_only_write_conflict'
							? 'read_only_invariance_violation'
							: undefined,
				text: err.message,
			};
		}
		throw err;
	}

	const strategy = roleCfg.strategy ?? 'fallback';
	const effectiveContextMode = req.contextMode ?? roleCfg.routing?.context_mode;
	const enrichedReq: ExecutionRequest = { ...req, role: roleName, strategy, readOnly };

	if (effectiveContextMode === 'blind_eval') {
		return runBlindEvalPanel({
			cfgDoc,
			roleCfg,
			req: enrichedReq,
			hooks,
			hubStore,
			executeCandidate: executeAgent,
		});
	}
	if (strategy === 'council') {
		return runIndependentReview({
			cfgDoc,
			roleCfg,
			req: enrichedReq,
			hooks,
			hubStore,
			executeCandidate: executeAgent,
		});
	}

	const candidateIds = roleCfg.backends ?? roleCfg.members ?? [];
	const liveRuntimes = candidateIds
		.map((id) => cfgDoc.backends[id]?.harness)
		.filter((h): h is RuntimeId => Boolean(h));

	const liveCatalogs =
		!req.simulateLimitAgents?.length && (cfgDoc.defaults.runtimeProbeTimeoutMs ?? 3000) > 0
			? await probeLiveCatalogsWithFallback({
					cfgDoc,
					runtimes: liveRuntimes,
					store: hubStore,
				})
			: undefined;

	const plan = resolveDispatchPlan({
		cfgDoc,
		roleProfileId: roleName,
		req: enrichedReq,
		liveCatalogs,
	});
	if (!plan.ok) {
		hubStore.appendEvent({
			traceId: req.traceId,
			taskId: req.taskId ?? null,
			contextId: req.contextId,
			harness: req.sourceHarness ?? 'mcp',
			eventType: 'agent.no_valid_model',
			severity: 'error',
			message: plan.escalation.message,
			metadata: { role: roleName },
		});
		return {
			ok: false,
			canceled: false,
			escalationReason: 'no_valid_model_available',
			text: plan.escalation.message,
			hops: 0,
		};
	}

	const uniqueBackends: string[] = [];
	for (const item of plan.candidates) {
		if (!uniqueBackends.includes(item.backendId)) {
			uniqueBackends.push(item.backendId);
		}
	}

	if (strategy === 'race') {
		return runRaceStrategy(cfgDoc, roleCfg, enrichedReq, hooks, hubStore, plan.candidates);
	}
	return runFallbackChain(cfgDoc, uniqueBackends, enrichedReq, hooks, hubStore, plan.candidates);
}

// --- Git Tree Hash & Semantic Cache Key Helpers for Read-Only Scout Queries ---

export function getRepoTreeHash(cwd?: string): string {
	const dir = cwd ? resolve(cwd) : process.cwd();
	try {
		const head = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: dir,
			encoding: 'utf8',
			timeout: 1000,
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		const status = execFileSync('git', ['status', '--porcelain'], {
			cwd: dir,
			encoding: 'utf8',
			timeout: 1000,
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		return createHash('sha256').update(`${head}|${status}`).digest('hex').slice(0, 16);
	} catch {
		return createHash('sha256').update(dir).digest('hex').slice(0, 16);
	}
}

// --- Full Orchestration with Optional Isolation, Scout Cache & Unified Event/Session Sync ---

export async function runTaskWithIsolation(
	cfgDoc: HubConfig,
	req: ExecutionRequest,
	hooks: ExecutionHooks = {},
	hubStore: HubStore = defaultStore,
): Promise<ExecutionResult> {
	const traceId = req.traceId || randomUUID().slice(0, 12);
	const taskId = req.taskId || randomUUID();
	const sourceHarness: HarnessId = req.sourceHarness ?? 'ui';

	// Evaluate declarative Routing Policy DSL before workspace/agent execution
	const policyDecision = evaluateRoutingPolicy(hubStore.listRoutingPolicies(), cfgDoc, {
		requestedRole: req.role,
		prompt: req.prompt,
		targetFiles: req.targetFiles,
		explicitIsolate: req.isolate,
		explicitRequireApproval: req.requireApproval,
		explicitRunGate: req.runGate,
		explicitSandbox: req.sandbox,
		explicitNetworkPolicy: req.networkPolicy,
	});

	const effectiveRole = req.agent ? req.role : policyDecision.effectiveRole;
	const roleCfg = effectiveRole ? cfgDoc.roleProfiles[effectiveRole] : null;
	const wantIsolate = policyDecision.isolate;
	const isolationMode = req.isolationMode ?? roleCfg?.isolationMode ?? 'worktree';
	if (req.isolate === false && isWritingRole(roleCfg)) {
		return {
			ok: false,
			text: `isolation_required: role "${effectiveRole}" changes files and runs only in an isolated workspace. Leave isolate out, or use a read-only role.`,
			policyDecision,
		};
	}

	try {
		validateDispatchInvariants({
			roleName: effectiveRole,
			roleCfg,
			req: {
				effort: req.effort,
				route: req.route,
				isolate: wantIsolate,
				isolationMode: req.isolationMode,
				requireApproval:
					req.requireApproval ?? policyDecision.requireApproval ?? roleCfg?.requireApproval,
				readOnly: req.readOnly ?? roleCfg?.readOnly,
			},
		});
	} catch (err) {
		if (err instanceof DispatchInvariantError) {
			return {
				ok: false,
				canceled: false,
				escalationReason:
					err.code === 'no_valid_model_available'
						? 'no_valid_model_available'
						: err.code === 'read_only_write_conflict'
							? 'read_only_invariance_violation'
							: undefined,
				text: err.message,
				policyDecision,
			};
		}
		throw err;
	}

	// Semantic Cache lookup for read-only scout queries (< 10 ms HIT)
	const isCacheableScout =
		effectiveRole === 'scout'
		&& !req.agent
		&& !wantIsolate
		&& !req.bypassCache
		&& !req.simulateLimitAgents?.length;

	const repoHash = isCacheableScout ? getRepoTreeHash(req.cwd) : '';
	const promptNorm = isCacheableScout ? req.prompt.toLowerCase().replace(/\s+/g, ' ').trim() : '';
	const scoutCacheKey = isCacheableScout
		? createHash('sha256').update(`${repoHash}::${promptNorm}`).digest('hex')
		: '';

	if (isCacheableScout) {
		const t0 = Date.now();
		const cached = hubStore.getScoutCache(scoutCacheKey, repoHash);
		if (cached) {
			const durationMs = Math.max(1, Date.now() - t0);
			hubStore.appendEvent({
				traceId,
				taskId,
				contextId: req.contextId,
				harness: sourceHarness,
				agentId: 'scout-cache',
				eventType: 'cache.scout_hit',
				severity: 'success',
				message: `Scout Semantic Cache HIT (${durationMs}ms, repo ${repoHash}, hit #${cached.hits}) — zero quota consumed.`,
				durationMs,
				metadata: { repoHash, hits: cached.hits, originalHandledBy: cached.handledBy },
			});
			hooks.onChunk?.(cached.responseText, { agent: `cache:${cached.handledBy}` });
			return {
				ok: true,
				handledBy: `${cached.handledBy} (Scout Cache HIT)`,
				handledHarness: sourceHarness,
				text: cached.responseText,
				ttftMs: durationMs,
				durationMs,
				hops: 0,
				cacheHit: true,
				workspace: null,
				diff: '',
				changedFiles: [],
				policyDecision,
			};
		}
	}

	hubStore.appendEvent({
		traceId,
		taskId,
		contextId: req.contextId,
		harness: sourceHarness,
		eventType: 'task.started',
		severity: 'info',
		message: `Task started (${effectiveRole || req.agent || cfgDoc.defaults.defaultRole}${wantIsolate ? ' · isolated worktree' : ''}${policyDecision.matchedRuleName ? ` · policy: ${policyDecision.matchedRuleName}` : ''}): ${req.prompt.slice(0, 100)}`,
		metadata: {
			role: effectiveRole,
			agent: req.agent,
			isolate: wantIsolate,
			policyRule: policyDecision.matchedRuleId,
			networkPolicy: policyDecision.networkPolicy.mode,
		},
	});

	hubStore.appendUnifiedTurn(
		req.contextId,
		{ role: 'user', content: req.prompt, harness: sourceHarness },
		cfgDoc.defaults.maxHistoryMessages,
	);

	let workspace: WorkspaceHandle | null = req.existingWorkspace ?? null;
	if (wantIsolate && !workspace) {
		const candidates = req.agent ? [req.agent] : (roleCfg?.backends ?? []);
		const onlySimulator =
			candidates.length > 0 && candidates.every((id) => cfgDoc.backends[id]?.type === 'simulator');

		if (onlySimulator) {
			workspace = {
				workDir: `/tmp/agent-hub-ws/${taskId.slice(0, 8)}`,
				repoDir: req.cwd || process.cwd(),
				mode: 'virtual',
				isGit: false,
			};
		} else {
			try {
				hooks.onProgress?.({
					phase: 'workspace_prepare',
					mode: isolationMode,
					message: `Preparing isolated workspace (${isolationMode})...`,
				});
				workspace = prepareWorkspace(req.cwd, isolationMode);
			} catch (err) {
				const msg = `isolation_unavailable: the task was not started, its workspace (${isolationMode}) could not be prepared: ${toErrorMessage(err)}`;
				hubStore.appendEvent({
					traceId,
					taskId,
					contextId: req.contextId ?? null,
					harness: sourceHarness,
					eventType: 'workspace.unavailable',
					severity: 'error',
					message: msg,
					metadata: { requestedMode: isolationMode },
				});
				return { ok: false, text: msg, policyDecision };
			}
		}
	}

	const execReq: ExecutionRequest = {
		...req,
		role: effectiveRole,
		taskId,
		traceId,
		sourceHarness,
		cwd: workspace && workspace.mode !== 'virtual' ? workspace.workDir : req.cwd,
		isolate: Boolean(workspace),
		sandbox: policyDecision.sandbox,
		networkPolicy: policyDecision.networkPolicy,
	};

	const startedAt = Date.now();
	let res = req.agent
		? await executeAgent(cfgDoc, req.agent, execReq, hooks, hubStore)
		: await runRole(cfgDoc, execReq, hooks, hubStore);

	let diff = res.diff ?? '';
	let changedFiles = res.changedFiles ?? [];

	// Also after a failure: what the agent managed to change is part of the result.
	if (workspace && workspace.mode !== 'virtual' && !diff) {
		try {
			const collected = collectWorkspaceDiff(workspace);
			diff = collected.diff;
			changedFiles = collected.changedFiles;
		} catch (err) {
			res = { ...res, ok: false, text: `${toErrorMessage(err)}\n${res.text}` };
			// Without the handle nobody deletes the folder, which now holds the only copy.
			workspace = null;
		}
	}

	if (diff && res.handledBy === 'local-simulator' && workspace) {
		workspace = {
			workDir: workspace.workDir,
			repoDir: workspace.repoDir,
			mode: 'virtual',
			isGit: false,
			baseCommit: null,
		};
	}

	// Automatic Test & Lint Verification Gate before INPUT_REQUIRED (with 1 auto-repair turn)
	let gateReport: VerificationGateReport | undefined;
	if (res.ok && diff && workspace && policyDecision.runGate) {
		const gateOpts = {
			virtualMode: workspace.mode === 'virtual',
			sandbox: policyDecision.sandbox,
			sandboxConfig: hubStore.getSandboxConfig(cfgDoc.defaults.sandboxConfig),
		};
		gateReport = runVerificationGate(workspace.workDir, gateOpts);

		if (!gateReport.passed && cfgDoc.defaults.autoRetryOnGateFail !== false) {
			const failureSummary = gateReport.checks
				.filter((c) => !c.ok)
				.map((c) => `[${c.name}] ${c.summary}\n${c.outputTail}`)
				.join('\n\n');
			hubStore.appendEvent({
				traceId,
				taskId,
				contextId: req.contextId,
				harness: res.handledHarness ?? sourceHarness,
				agentId: res.handledBy ?? null,
				eventType: 'gate.retry',
				severity: 'warn',
				message: 'Test & Lint Gate failed — running 1 automatic repair attempt before user review.',
			});
			const repairReq: ExecutionRequest = {
				...execReq,
				prompt: `${req.prompt}\n\n### REPAIR AFTER FAILED VERIFICATION GATE\nFix the following errors from lint/test verification:\n${failureSummary}`,
			};
			const repaired = req.agent
				? await executeAgent(cfgDoc, req.agent, repairReq, hooks, hubStore)
				: await runRole(cfgDoc, repairReq, hooks, hubStore);
			if (repaired.ok) {
				res = repaired;
				if (workspace.mode !== 'virtual') {
					try {
						const collected = collectWorkspaceDiff(workspace);
						diff = collected.diff || diff;
						changedFiles = collected.changedFiles.length ? collected.changedFiles : changedFiles;
					} catch (err) {
						debugLog('The repaired changes could not be read, the first ones stay: %s', err);
					}
				}
			}
			gateReport = runVerificationGate(workspace.workDir, { ...gateOpts, retried: true });
		}

		hubStore.appendEvent({
			traceId,
			taskId,
			contextId: req.contextId,
			harness: res.handledHarness ?? sourceHarness,
			agentId: res.handledBy ?? null,
			eventType: gateReport.passed ? 'gate.passed' : 'gate.failed',
			severity: gateReport.passed ? 'success' : 'warn',
			message: gateReport.passed
				? `Verification gate (lint + test) passed${gateReport.retried ? ' after automatic repair' : ''}.`
				: `Verification gate reported failures (${gateReport.checks
						.filter((c) => !c.ok)
						.map((c) => c.name)
						.join(', ')}).`,
			metadata: {
				passed: gateReport.passed,
				retried: gateReport.retried,
				checks: gateReport.checks,
			},
		});
	}

	const totalDuration = Date.now() - startedAt;

	if (res.ok) {
		if (isCacheableScout && res.text) {
			hubStore.setScoutCache({
				cacheKey: scoutCacheKey,
				repoHash,
				promptNorm,
				responseText: res.text,
				handledBy: res.handledBy ?? 'scout',
				ttlSec: cfgDoc.defaults.scoutCacheTtlSec ?? 1800,
			});
		}

		hubStore.appendUnifiedTurn(
			req.contextId,
			{
				role: 'assistant',
				content: res.text.slice(0, 600),
				harness: res.handledHarness ?? sourceHarness,
				agentId: res.handledBy,
			},
			cfgDoc.defaults.maxHistoryMessages,
		);

		hubStore.appendEvent({
			traceId,
			taskId,
			contextId: req.contextId,
			harness: res.handledHarness ?? sourceHarness,
			agentId: res.handledBy ?? null,
			eventType: diff ? 'sandbox.diff_ready' : 'task.completed',
			severity: diff ? 'warn' : 'success',
			message: diff
				? `Agent "${res.handledBy}" generated diff (${changedFiles.length} files) — ready for review.`
				: `Task completed via "${res.handledBy}" (${totalDuration}ms${res.hops ? `, ${res.hops} fallback hops` : ''}).`,
			durationMs: totalDuration,
			metadata: {
				hops: res.hops ?? 0,
				handoffUsed: Boolean(res.handoffUsed),
				preHandoffTriggered: Boolean(res.preHandoffTriggered),
				changedFiles,
				gatePassed: gateReport?.passed,
				networkPolicy: policyDecision.networkPolicy.mode,
			},
		});
	} else {
		hubStore.appendEvent({
			traceId,
			taskId,
			contextId: req.contextId,
			harness: sourceHarness,
			eventType: res.canceled ? 'task.canceled' : 'task.failed',
			severity: res.canceled ? 'warn' : 'error',
			message: res.text.slice(0, 200),
			durationMs: totalDuration,
		});
	}

	return {
		...res,
		workspace,
		diff,
		changedFiles,
		gateReport,
		policyDecision,
	};
}

// --- Shadow A/B Benchmark Runner Across Two Agents / Harnesses ---

function scoreShadowBranch(b: ShadowRunBranch): number {
	if (!b.ok) return -1000;
	let s = 100;
	if (b.gatePassed === true) s += 35;
	if (b.gatePassed === false) s -= 25;
	s -= Math.min(40, b.durationMs / 250);
	s -= Math.min(25, b.estimatedCostUsd * 150);
	return s;
}

export async function runShadowBenchmark(
	cfgDoc: HubConfig,
	hubStore: HubStore,
	opts: {
		prompt: string;
		agentA: string;
		agentB: string;
		isolate?: boolean;
		contextId?: string;
	},
): Promise<ShadowBenchmarkResult> {
	const id = `bench-${randomUUID().slice(0, 8)}`;
	const contextId = opts.contextId || `bench-${id}`;

	const runBranch = async (agentId: string): Promise<ShadowRunBranch> => {
		const aCfg = cfgDoc.backends[agentId];
		const started = Date.now();
		const res = await runTaskWithIsolation(
			cfgDoc,
			{
				agent: agentId,
				prompt: opts.prompt,
				contextId: `${contextId}-${agentId}`,
				sourceHarness: 'ui',
				executionOrigin: 'shadow-benchmark',
				isolate: Boolean(opts.isolate),
				runGate: Boolean(opts.isolate),
				force: false,
				bypassCache: true,
			},
			{},
			hubStore,
		);
		if (res.workspace) cleanupWorkspace(res.workspace);
		const durationMs = res.durationMs ?? Math.max(1, Date.now() - started);
		const diffLines = res.diff ? res.diff.split(/\r?\n/).length : 0;
		return {
			agentId,
			harness: aCfg?.harness ?? res.handledHarness ?? 'ui',
			ok: res.ok,
			ttftMs: res.ttftMs ?? null,
			durationMs,
			estimatedCostUsd: aCfg?.estimatedCostPerCallUsd ?? 0,
			diffLines,
			changedFiles: res.changedFiles ?? [],
			gatePassed: res.gateReport ? res.gateReport.passed : null,
			outputPreview: res.text.slice(0, 500),
		};
	};

	const [branchA, branchB] = await Promise.all([runBranch(opts.agentA), runBranch(opts.agentB)]);

	const scoreA = scoreShadowBranch(branchA);
	const scoreB = scoreShadowBranch(branchB);
	let winner: 'A' | 'B' | 'tie' = 'tie';
	let verdict = 'Even outcome between both branches.';

	if (Math.abs(scoreA - scoreB) > 2) {
		winner = scoreA > scoreB ? 'A' : 'B';
		const winB = winner === 'A' ? branchA : branchB;
		const loseB = winner === 'A' ? branchB : branchA;
		verdict = !loseB.ok
			? `${winB.agentId} succeeded while ${loseB.agentId} failed.`
			: `${winB.agentId} won on speed (${winB.durationMs}ms vs ${loseB.durationMs}ms) and cost ($${winB.estimatedCostUsd.toFixed(3)} vs $${loseB.estimatedCostUsd.toFixed(3)}).`;
	}

	const record: ShadowBenchmarkResult = {
		id,
		prompt: opts.prompt,
		contextId,
		isolate: Boolean(opts.isolate),
		createdAt: new Date().toISOString(),
		branchA,
		branchB,
		winner,
		verdict,
	};

	hubStore.saveBenchmark(record);
	return record;
}
