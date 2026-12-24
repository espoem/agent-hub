import { resolve } from 'node:path';
import {
	DispatchInvariantError,
	resolveBackendRuntime,
	resolveDirectBackendCandidate,
	snapshotGitWorkingTree,
	verifyWorkingTreeInvariance,
} from '../dispatchPlanner';
import { evaluatePredictiveQuota } from '../finops';
import { DEFAULT_HARNESS_QUEUE_CONFIG, HarnessQueueManager } from '../harnessQueue';
import {
	DEFAULT_MAX_NESTED_RUNS_PER_TASK,
	defaultLeaseRegistry,
	MAX_NESTING_DEPTH,
} from '../nestingLease';
import { DEFAULT_ORCHESTRATION_CONFIG } from '../orchestrationConfig';
import { isWritingRole } from '../roles';
import { debugLog, getRuntimeContext } from '../hubConfig';
import { type HubStore, store as defaultStore } from '../store';
import {
	detectHarnessBillingMode,
	evaluateAgentTosGuard,
	getHarnessTosPolicy,
} from '../tosCompliance';
import { worksInVm } from '../vmAgent';
import { runCliAgent, runCliInVm } from './cli';
import { runLocalLlmAgent } from './localLlm';
import { runOpenRouterChain } from './openRouter';
import { runSimulatorAgent } from './simulator';
import type {
	ExecutionHooks,
	ExecutionOrigin,
	ExecutionRequest,
	ExecutionResult,
	HarnessId,
	HarnessQueueLaneSnapshot,
	HubConfig,
	ResolvedDispatchCandidate,
	WorkingTreeInvarianceResult,
} from '../types';

// Per-vendor-harness FIFO serializing & pacing queue (multi-session & multi-harness safe)
export const harnessQueue = new HarnessQueueManager();

export function getHarnessQueueSnapshot(): HarnessQueueLaneSnapshot[] {
	return harnessQueue.getSnapshot();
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
	const readOnly = req.readOnly ?? !isWritingRole(roleCfg);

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
