import { stripProvenanceBanners } from '../contextFirewall';
import {
	DispatchInvariantError,
	probeLiveCatalogsWithFallback,
	resolveDispatchPlan,
	validateDispatchInvariants,
} from '../dispatchPlanner';
import { toErrorMessage } from '../errors';
import { rankAgentsAdaptive } from '../policies';
import { runBlindEvalPanel, runIndependentReview } from '../reviewPanel';
import { getRuntimeContext } from '../hubConfig';
import { type HubStore, store as defaultStore } from '../store';
import { worksInVm } from '../vmAgent';
import { executeAgent } from './execute';
import type {
	AdaptiveAgentScore,
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	HarnessId,
	HubConfig,
	QuotaCheck,
	ResolvedDispatchCandidate,
	RoleProfileConfig,
	RuntimeId,
} from '../types';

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
