import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { agentGitEnv } from './agentGit';
import { RUNTIME_IDS } from './errors';
import {
	DEFAULT_ORCHESTRATION_CONFIG,
	EFFORT_LEVELS,
	type NoValidModelEscalationPayload,
	type OrchestrationConfig,
	resolveFallbackChain,
	resolveModelAndEffort,
} from './orchestrationConfig';
import {
	CliRuntimeCatalogProvider,
	DEFAULT_RUNTIME_CATALOG_TTL_MS,
	DEFAULT_RUNTIME_PROBE_TIMEOUT_MS,
	type RuntimeCatalogProvider,
	type RuntimeCatalogSnapshot,
} from './runtimeCatalog';
import type { HubStore } from './store';
import type {
	EffortLevel,
	ExecutionRequest,
	ExecutorBackendConfig,
	HubConfig,
	ResolvedDispatchCandidate,
	RoleProfileConfig,
	RuntimeId,
} from './types';

export type DispatchInvariantErrorCode =
	| 'invalid_effort'
	| 'invalid_route'
	| 'read_only_write_conflict'
	| 'duplicate_model_flag'
	| 'missing_flag_template'
	| 'inexact_model'
	| 'no_valid_model_available'
	| 'unknown_backend'
	| 'invalid_backend_harness';

export class DispatchInvariantError extends Error {
	readonly code: DispatchInvariantErrorCode;
	readonly escalation?: NoValidModelEscalationPayload;

	constructor(
		code: DispatchInvariantErrorCode,
		message: string,
		escalation?: NoValidModelEscalationPayload,
	) {
		super(message);
		this.name = 'DispatchInvariantError';
		this.code = code;
		this.escalation = escalation;
	}
}

export interface ValidateDispatchInvariantsInput {
	roleName?: string;
	roleCfg?: RoleProfileConfig | null;
	req: Pick<
		ExecutionRequest,
		'effort' | 'route' | 'isolate' | 'isolationMode' | 'requireApproval' | 'readOnly'
	>;
}

/**
 * Validates dispatch invariants before any process spawn or worktree allocation.
 * Fails closed on invalid effort overrides, disallowed routes, and write options on readOnly roles.
 */
export function validateDispatchInvariants(input: ValidateDispatchInvariantsInput): {
	readOnly: boolean;
} {
	const { req, roleCfg, roleName } = input;

	if (req.effort !== undefined && !(EFFORT_LEVELS as readonly string[]).includes(req.effort)) {
		throw new DispatchInvariantError(
			'invalid_effort',
			`Invalid effort override "${String(req.effort)}". Allowed: ${EFFORT_LEVELS.join(', ')}.`,
		);
	}

	const allowedRoutes = roleCfg?.routing?.routes;
	if (req.route !== undefined && allowedRoutes?.length && !allowedRoutes.includes(req.route)) {
		throw new DispatchInvariantError(
			'invalid_route',
			`Route "${req.route}" is not permitted for role "${roleName ?? 'unknown'}" (allowed: ${allowedRoutes.join(', ')}).`,
		);
	}

	const readOnly = Boolean(req.readOnly ?? roleCfg?.readOnly ?? false);
	if (readOnly) {
		if (req.requireApproval === true) {
			throw new DispatchInvariantError(
				'read_only_write_conflict',
				`readOnly role "${roleName ?? 'unknown'}" cannot enable requireApproval.`,
			);
		}
		if (req.isolate === true || req.isolationMode === 'worktree' || req.isolationMode === 'cow') {
			throw new DispatchInvariantError(
				'read_only_write_conflict',
				`readOnly role "${roleName ?? 'unknown'}" cannot request write isolation (${String(req.isolationMode ?? 'isolate')}).`,
			);
		}
	}

	return { readOnly };
}

/** An id the CLI accepts for a new session. The hub knows it before the agent starts. */
export async function newSessionId(
	cfg: ExecutorBackendConfig,
	runCli: (args: string[]) => Promise<string>,
): Promise<string> {
	if (cfg.sessionReserveArgs) {
		const id = /"conversation_id":\s*"([\w-]+)"/.exec(await runCli(cfg.sessionReserveArgs))?.[1];
		if (!id) throw new Error(`${cfg.cmd} did not reserve a session.`);
		return id;
	}
	const id = randomUUID();
	return cfg.sessionIdFormat === 'opencode' ? `ses_${id.replaceAll('-', '').slice(0, 26)}` : id;
}

/** An exact model id. `auto` and short aliases let the CLI choose, so they are refused. */
const MODEL_ID = /^(?!auto$)(?=.*[-/])[\w.:/-]+$/;

function places(args: string[] | undefined, placeholder: string): boolean {
	return Boolean(args?.some((a) => a.includes(placeholder)));
}

/** Fails when the backend cannot state something that would otherwise be left to a default of the CLI. */
export function validateBackendFlagTemplates(backendId: string, cfg: ExecutorBackendConfig): void {
	const missing = [
		...(places(cfg.args, '{prompt}') || cfg.stdinPrompt ? [] : ['args with {prompt}']),
		...(places(cfg.modelArgs, '{model}') ? [] : ['modelArgs with {model}']),
		...(places(cfg.effortArgs, '{effort}') || places(cfg.modelArgs, '{effort}')
			? []
			: ['effortArgs with {effort}']),
		...(cfg.readOnlyArgs?.length ? [] : ['readOnlyArgs']),
		...(cfg.writeArgs?.length ? [] : ['writeArgs']),
		...(places(cfg.sessionArgs, '{sessionId}') ? [] : ['sessionArgs with {sessionId}']),
	];
	if (missing.length > 0) {
		throw new DispatchInvariantError(
			'missing_flag_template',
			`Backend "${backendId}" leaves a choice to its CLI, it needs: ${missing.join(', ')}.`,
		);
	}
	if (cfg.args?.some((a) => a === '--model' || a === '-m' || a.startsWith('--model='))) {
		throw new DispatchInvariantError(
			'duplicate_model_flag',
			`Backend "${backendId}" defines --model/-m in both args and modelArgs.`,
		);
	}
}

export interface CliSession {
	id: string;
	/** `move`: it continues in another folder; `previousId` is what it was called there. */
	start: 'new' | 'resume' | 'move';
	previousId?: string;
}

export interface BuildBackendCliArgsInput {
	backendId: string;
	cfg: ExecutorBackendConfig;
	prompt: string;
	candidate: Pick<ResolvedDispatchCandidate, 'model' | 'runtimeEffort'>;
	session: CliSession;
	readOnly: boolean;
	canNest: boolean;
}

/** The whole command line of a run: model, effort, permissions and session are always stated. */
export function buildBackendCliArgs(input: BuildBackendCliArgsInput): string[] {
	const { backendId, cfg, prompt, candidate, session, readOnly, canNest } = input;
	validateBackendFlagTemplates(backendId, cfg);
	if (!MODEL_ID.test(candidate.model)) {
		throw new DispatchInvariantError(
			'inexact_model',
			`Backend "${backendId}" needs an exact model id, got "${candidate.model}".`,
		);
	}
	const prefix = cfg.modelPrefix ?? '';
	const model = candidate.model.startsWith(prefix) ? candidate.model : prefix + candidate.model;

	const flags = [
		...(cfg.modelArgs ?? []),
		...(cfg.effortArgs ?? []),
		...((readOnly ? cfg.readOnlyArgs : cfg.writeArgs) ?? []),
		...(canNest ? [] : (cfg.disableMcpArgs ?? [])),
		...((session.start === 'move' ? cfg.moveSessionArgs : undefined)
			?? (session.start === 'new' ? undefined : cfg.resumeArgs)
			?? cfg.sessionArgs
			?? []),
	].map((a) =>
		a
			.replace('{model}', () => model)
			.replace('{effort}', () => candidate.runtimeEffort)
			.replace('{previousSessionId}', () => session.previousId ?? session.id)
			.replace('{sessionId}', () => session.id),
	);

	const args = cfg.args ?? [];
	const end = args.includes('--') ? args.indexOf('--') : args.length;
	return [
		...args.slice(0, end).map((a) => a.replace('{prompt}', () => prompt)),
		...flags,
		...args.slice(end).map((a) => a.replace('{prompt}', () => prompt)),
	];
}

/**
 * Emits reasoning payload parameters for OpenRouter / local-LLM API adapters ONLY when
 * the catalog model explicitly supports the `thinking` capability and effort is not `none`.
 */
export function buildApiReasoningPayload(
	orchCfg: OrchestrationConfig,
	modelId: string,
	effort: EffortLevel,
	runtimeEffort: string,
): Record<string, unknown> {
	const meta = orchCfg.catalog.models[modelId];
	if (!meta || !meta.capabilities.includes('thinking') || effort === 'none') {
		return {};
	}
	return {
		reasoning: { effort },
		reasoning_effort: runtimeEffort,
	};
}

export function isSimulatorExplicitlyEnabled(
	cfgDoc: HubConfig,
	roleCfg?: RoleProfileConfig | null,
	req?: Pick<ExecutionRequest, 'agent' | 'allowSimulator'>,
): boolean {
	if (req?.allowSimulator === true || cfgDoc.defaults.allowSimulator === true) {
		return true;
	}
	if (process.env.AGENT_HUB_ALLOW_SIMULATOR === '1') {
		return true;
	}
	if (req?.agent && cfgDoc.backends[req.agent]?.type === 'simulator') {
		return true;
	}
	const declaredIds = [
		...(roleCfg?.backends ?? []),
		...(roleCfg?.members ?? []),
		...(roleCfg?.synthesizer ?? []),
	];
	return declaredIds.some((id) => cfgDoc.backends[id]?.type === 'simulator');
}

/**
 * Resolves the runtime a backend dispatches through from its declared harness.
 * Fails loudly instead of fabricating a `hub-simulator` label for non-runtime harnesses.
 */
export function resolveBackendRuntime(backend: Pick<ExecutorBackendConfig, 'harness'>): RuntimeId {
	const runtime = RUNTIME_IDS.find((rt) => rt === backend.harness);
	if (!runtime) {
		throw new DispatchInvariantError(
			'invalid_backend_harness',
			`Backend harness "${backend.harness}" is not a dispatchable runtime; refusing to mislabel it as hub-simulator.`,
		);
	}
	return runtime;
}

function findMatchingBackendIdsForRuntime(
	cfgDoc: HubConfig,
	runtimeId: RuntimeId,
	roleCfg?: RoleProfileConfig | null,
	preferredBackends?: string[],
): string[] {
	const hasExplicitScope =
		Boolean(roleCfg) && (Array.isArray(roleCfg?.backends) || Array.isArray(roleCfg?.members));
	const prioritized = hasExplicitScope
		? [
				...(preferredBackends ?? []),
				...(roleCfg?.backends ?? []),
				...(roleCfg?.members ?? []),
				...(roleCfg?.synthesizer ?? []),
			]
		: [...(preferredBackends ?? []), ...Object.keys(cfgDoc.backends)];
	const seen = new Set<string>();
	const matches: string[] = [];
	for (const backendId of prioritized) {
		if (seen.has(backendId)) continue;
		seen.add(backendId);
		const backend = cfgDoc.backends[backendId];
		if (!backend) continue;
		if (backend.harness === runtimeId) {
			matches.push(backendId);
		}
	}
	return matches;
}

export async function probeLiveCatalogsWithFallback(params: {
	cfgDoc: HubConfig;
	runtimes: RuntimeId[];
	store?: HubStore;
	catalogProvider?: RuntimeCatalogProvider;
	forceRefresh?: boolean;
}): Promise<Partial<Record<RuntimeId, RuntimeCatalogSnapshot>>> {
	const timeoutMs =
		params.cfgDoc.defaults.runtimeProbeTimeoutMs ?? DEFAULT_RUNTIME_PROBE_TIMEOUT_MS;
	const ttlMs = params.cfgDoc.defaults.runtimeProbeTtlMs ?? DEFAULT_RUNTIME_CATALOG_TTL_MS;
	const provider =
		params.catalogProvider
		?? new CliRuntimeCatalogProvider({
			store: params.store,
			timeoutMs,
			ttlMs,
			onProbeError: ({ runtimeId, error }) => {
				params.store?.appendEvent({
					contextId: 'catalog-probe',
					harness: 'mcp',
					eventType: 'catalog.probe_fallback',
					severity: 'warn',
					message: `Runtime probe fallback for "${runtimeId}": ${error}`,
					metadata: { runtimeId, error },
				});
			},
		});

	const uniqueRuntimes = [...new Set(params.runtimes)].filter(
		(rt) => rt !== 'hub-simulator' && rt !== 'openrouter' && rt !== 'local-llm',
	);
	const catalogs: Partial<Record<RuntimeId, RuntimeCatalogSnapshot>> = {};

	await Promise.allSettled(
		uniqueRuntimes.map(async (runtimeId) => {
			let timer: NodeJS.Timeout | undefined;
			try {
				const snap = await Promise.race([
					provider.getCatalog(runtimeId, {
						ttlMs,
						forceRefresh: params.forceRefresh,
					}),
					new Promise<null>((resolvePromise) => {
						timer = setTimeout(() => {
							params.store?.appendEvent({
								contextId: 'catalog-probe',
								harness: 'mcp',
								eventType: 'catalog.probe_fallback',
								severity: 'warn',
								message: `Runtime probe timed out (${timeoutMs}ms) for "${runtimeId}" — falling back to cache/static catalog.`,
								metadata: { runtimeId, timeoutMs },
							});
							resolvePromise(null);
						}, timeoutMs);
					}),
				]);
				if (snap && snap.models.length > 0) {
					catalogs[runtimeId] = snap;
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				params.store?.appendEvent({
					contextId: 'catalog-probe',
					harness: 'mcp',
					eventType: 'catalog.probe_fallback',
					severity: 'warn',
					message: `Runtime probe failed for "${runtimeId}": ${message}`,
					metadata: { runtimeId, error: message },
				});
			} finally {
				if (timer) clearTimeout(timer);
			}
		}),
	);

	return catalogs;
}

export interface ResolveDispatchPlanInput {
	cfgDoc: HubConfig;
	orchCfg?: OrchestrationConfig;
	roleProfileId: string;
	req?: Pick<
		ExecutionRequest,
		'agent' | 'effort' | 'tier' | 'exclude_agents' | 'allowSimulator' | 'simulateLimitAgents'
	>;
	preferredRuntime?: RuntimeId;
	requiredCapabilities?: string[];
	excludeModels?: string[];
	excludeFamilies?: string[];
	unhealthyRuntimes?: RuntimeId[];
	liveCatalogs?: Partial<Record<RuntimeId, RuntimeCatalogSnapshot | string[]>>;
	strictRuntime?: boolean;
}

export type DispatchPlanResult =
	| {
			ok: true;
			candidates: ResolvedDispatchCandidate[];
			allowSimulator: boolean;
	  }
	| {
			ok: false;
			candidates: [];
			allowSimulator: boolean;
			escalation: NoValidModelEscalationPayload;
			error: DispatchInvariantError;
	  };

/**
 * Resolves the pre-dispatch ordered list of backend + model + clamped effort candidates before execution.
 * Fails closed with `no_valid_model_available` when no non-simulator candidate exists and simulator is disabled.
 */
export function resolveDispatchPlan(input: ResolveDispatchPlanInput): DispatchPlanResult {
	const orchCfg = input.orchCfg ?? DEFAULT_ORCHESTRATION_CONFIG;
	const roleCfg = input.cfgDoc.roleProfiles[input.roleProfileId];
	const allowSimulator = isSimulatorExplicitlyEnabled(input.cfgDoc, roleCfg, input.req);
	const excludedBackends = new Set(input.req?.exclude_agents ?? []);
	const candidates: ResolvedDispatchCandidate[] = [];

	const orchProfile = orchCfg.roleProfiles[input.roleProfileId];
	if (orchProfile) {
		const chainResult = resolveFallbackChain(orchCfg, {
			roleProfileId: input.roleProfileId,
			preferredRuntime: input.preferredRuntime,
			tierOverride: input.req?.tier,
			taskEffortOverride: input.req?.effort,
			requiredCapabilities: input.requiredCapabilities,
			liveCatalogs: input.liveCatalogs,
			excludeModels: input.excludeModels,
			excludeFamilies: input.excludeFamilies,
			unhealthyRuntimes: input.unhealthyRuntimes,
			allowSimulator,
			strictRuntime: input.strictRuntime,
		});

		if (chainResult.ok) {
			for (const entry of chainResult.chain) {
				const modelMeta = orchCfg.catalog.models[entry.modelId];
				if (!modelMeta) continue;
				const backendIds = findMatchingBackendIdsForRuntime(
					input.cfgDoc,
					entry.runtimeId,
					roleCfg,
					input.req?.agent ? [input.req.agent] : undefined,
				);
				for (const backendId of backendIds) {
					if (excludedBackends.has(backendId)) continue;
					const backend = input.cfgDoc.backends[backendId];
					if (!backend) continue;
					if (backend.type === 'simulator' && !allowSimulator) continue;
					candidates.push({
						backendId,
						runtime: entry.runtimeId,
						harness: backend.harness,
						model: entry.modelId,
						family: entry.family,
						tier: modelMeta.tier ?? orchProfile.model_tier,
						requestedEffort: entry.requestedEffort,
						effort: entry.effort,
						runtimeEffort: entry.runtimeEffort,
						clamped: entry.clamped,
						capabilities: [...entry.capabilities],
						stage: entry.stage,
					});
				}
			}
		}
	}

	// Explicit simulator tail when simulator is permitted via role profile / flag / test harness
	if (allowSimulator) {
		const simBackends = [
			...(input.req?.agent ? [input.req.agent] : []),
			...(roleCfg?.backends ?? []),
			...(roleCfg?.members ?? []),
			...(roleCfg?.synthesizer ?? []),
		].filter((id, idx, arr) => {
			if (arr.indexOf(id) !== idx) return false;
			if (excludedBackends.has(id)) return false;
			return input.cfgDoc.backends[id]?.type === 'simulator';
		});

		for (const simId of simBackends) {
			if (candidates.some((c) => c.backendId === simId)) continue;
			const simBackend = input.cfgDoc.backends[simId];
			if (!simBackend) continue;
			if (simBackend.harness !== 'hub-simulator') {
				throw new DispatchInvariantError(
					'invalid_backend_harness',
					`Simulator backend "${simId}" must declare harness "hub-simulator" (got "${simBackend.harness}").`,
				);
			}
			const simModel = simBackend.models?.[0] ?? 'hub-sim-v1';
			candidates.push({
				backendId: simId,
				runtime: 'hub-simulator',
				harness: simBackend.harness,
				model: simModel,
				family: 'simulator',
				tier: roleCfg?.modelTier ?? 'cheap',
				requestedEffort: input.req?.effort ?? roleCfg?.effort ?? 'low',
				effort: input.req?.effort ?? roleCfg?.effort ?? 'low',
				runtimeEffort: input.req?.effort ?? roleCfg?.effort ?? 'low',
				clamped: 'none',
				capabilities: [],
				stage: 'role_profile',
			});
		}
	}

	if (candidates.length === 0) {
		const escalation: NoValidModelEscalationPayload = {
			reason: 'no_valid_model_available',
			roleProfileId: input.roleProfileId,
			preferredRuntime: input.preferredRuntime ?? null,
			requiredCapabilities: input.requiredCapabilities ?? [],
			message: `no_valid_model_available: no valid model or backend available for role "${input.roleProfileId}".`,
			options: ['enable_healthy_runtime', 'inspect_config', 'retry_with_override'],
			recommendation:
				'Check available models, quotas, or fallback configuration in config/agents.json.',
			rollbackNote: 'No process was spawned and no working-tree changes were made before dispatch.',
		};
		return {
			ok: false,
			candidates: [],
			allowSimulator,
			escalation,
			error: new DispatchInvariantError('no_valid_model_available', escalation.message, escalation),
		};
	}

	return {
		ok: true,
		candidates,
		allowSimulator,
	};
}

/**
 * Resolves a single explicit direct-backend candidate (when caller selects `req.agent` directly).
 */
export function resolveDirectBackendCandidate(
	cfgDoc: HubConfig,
	backendId: string,
	roleProfileId: string,
	effortOverride?: EffortLevel,
	orchCfg: OrchestrationConfig = DEFAULT_ORCHESTRATION_CONFIG,
): ResolvedDispatchCandidate | null {
	const cfg = cfgDoc.backends[backendId];
	if (!cfg) return null;
	const runtime = resolveBackendRuntime(cfg);
	const modelId = cfg.models?.[0];
	const roleCfg = cfgDoc.roleProfiles[roleProfileId];

	if (modelId && orchCfg.catalog.models[modelId] && orchCfg.roleProfiles[roleProfileId]) {
		const resolved = resolveModelAndEffort(orchCfg, runtime, roleProfileId, modelId, {
			taskOverride: effortOverride,
		});
		const meta = orchCfg.catalog.models[modelId];
		return {
			backendId,
			runtime,
			harness: cfg.harness,
			model: modelId,
			family: meta.family,
			tier: meta.tier ?? roleCfg?.modelTier ?? 'standard',
			requestedEffort: resolved.requestedEffort,
			effort: resolved.effort,
			runtimeEffort: resolved.runtimeEffort,
			clamped: resolved.clamped,
			capabilities: [...meta.capabilities],
			stage: 'direct_backend',
		};
	}

	const fallbackEffort = effortOverride ?? roleCfg?.effort ?? 'medium';
	return {
		backendId,
		runtime,
		harness: cfg.harness,
		model: modelId ?? backendId,
		family: cfg.harness,
		tier: roleCfg?.modelTier ?? 'standard',
		requestedEffort: fallbackEffort,
		effort: fallbackEffort,
		runtimeEffort: fallbackEffort,
		clamped: 'none',
		capabilities: [],
		stage: 'direct_backend',
	};
}

export interface GitStatusSnapshot {
	isGitRepo: boolean;
	entries: Set<string>;
}

/** Snapshots `git status --porcelain --untracked-files=all` before running a read_only worker. */
export function snapshotGitWorkingTree(cwd: string): GitStatusSnapshot {
	try {
		const out = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all', '-z'], {
			cwd,
			env: agentGitEnv(cwd),
			encoding: 'utf8',
			timeout: 5000,
			stdio: ['ignore', 'pipe', 'ignore'],
		});
		const entries = new Set(out.split('\0').filter((line) => line.length > 0));
		return { isGitRepo: true, entries };
	} catch {
		return { isGitRepo: false, entries: new Set() };
	}
}

/**
 * Verifies post-run working-tree invariance for `read_only` roles without modifying or resetting files.
 * Any newly introduced or newly dirtied entry fails closed with `read_only_invariance_violation`.
 */
export function verifyWorkingTreeInvariance(
	cwd: string,
	baseline: GitStatusSnapshot,
): {
	checked: boolean;
	passed: boolean;
	dirtyPaths: string[];
	errorCode?: 'read_only_invariance_violation';
} {
	if (!baseline.isGitRepo) {
		return { checked: false, passed: true, dirtyPaths: [] };
	}
	const after = snapshotGitWorkingTree(cwd);
	if (!after.isGitRepo) {
		return { checked: false, passed: true, dirtyPaths: [] };
	}

	const dirtyPaths: string[] = [];
	for (const entry of after.entries) {
		if (!baseline.entries.has(entry)) {
			const filePath = entry.length > 3 ? entry.slice(3).trim() : entry;
			dirtyPaths.push(filePath);
		}
	}

	if (dirtyPaths.length > 0) {
		return {
			checked: true,
			passed: false,
			dirtyPaths,
			errorCode: 'read_only_invariance_violation',
		};
	}

	return { checked: true, passed: true, dirtyPaths: [] };
}
