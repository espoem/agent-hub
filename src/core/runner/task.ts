import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { DispatchInvariantError, validateDispatchInvariants } from '../dispatchPlanner';
import { toErrorMessage } from '../errors';
import { type CheckResult, GATE, readChecks } from '../execution/check';
import { evaluateRoutingPolicy } from '../policies';
import { isWritingRole } from '../roles';
import { debugLog } from '../hubConfig';
import { type HubStore, store as defaultStore } from '../store';
import { collectWorkspaceDiff, prepareWorkspace } from '../workspace';
import { executeAgent } from './execute';
import { runRole } from './strategies';
import type {
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	HarnessId,
	HubConfig,
	ScheduledJobRecord,
	VerificationGateReport,
	WorkspaceHandle,
} from '../types';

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

// --- Full Orchestration with a Worktree per Writing Task, Scout Cache & Unified Event/Session Sync ---

function reportOf(checks: readonly CheckResult[], retried: boolean): VerificationGateReport {
	const SUMMARY = { passed: 'passed', failed: 'failed', not_run: 'did not run' };
	return {
		passed: checks.every((c) => c.outcome === 'passed'),
		retried,
		ranAt: new Date().toISOString(),
		checks: checks.map(({ name, outcome, durationMs, output }) => ({
			name,
			outcome,
			durationMs,
			summary: `${name} ${SUMMARY[outcome]} (${durationMs} ms).`,
			outputTail: output.split('\n').slice(-12).join('\n').slice(-800),
		})),
	};
}

/** Nobody would approve the changes of a scheduled job, so one with a writing role ends with the reason. */
export async function runScheduledJob(
	cfgDoc: HubConfig,
	job: Pick<ScheduledJobRecord, 'id' | 'role' | 'prompt' | 'triggerType'>,
	sourceHarness: HarnessId,
): Promise<{ ok: boolean; text: string }> {
	if (isWritingRole(cfgDoc.roleProfiles[job.role])) {
		return {
			ok: false,
			text: `read_only_job: role "${job.role}" changes files, and nobody would approve the changes of a scheduled job. Use a read-only role.`,
		};
	}
	const { ok, text } = await runTask(cfgDoc, {
		role: job.role,
		prompt: job.prompt,
		contextId: `job-${job.id}`,
		sourceHarness,
		executionOrigin: job.triggerType === 'git-hook' ? 'git-hook' : 'cron',
		readOnly: true,
		requireApproval: false,
	});
	return { ok, text };
}

export async function runTask(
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
		explicitRequireApproval: req.requireApproval,
		explicitRunGate: req.runGate,
	});

	const effectiveRole = req.agent ? req.role : policyDecision.effectiveRole;
	const roleCfg = effectiveRole ? cfgDoc.roleProfiles[effectiveRole] : null;
	const readOnly = req.readOnly ?? !isWritingRole(roleCfg);

	try {
		validateDispatchInvariants({
			roleName: effectiveRole,
			roleCfg,
			req: {
				effort: req.effort,
				route: req.route,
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
		&& readOnly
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
		message: `Task started (${effectiveRole || req.agent || cfgDoc.defaults.defaultRole}${readOnly ? ' · read-only' : ''}${policyDecision.matchedRuleName ? ` · policy: ${policyDecision.matchedRuleName}` : ''}): ${req.prompt.slice(0, 100)}`,
		metadata: {
			role: effectiveRole,
			agent: req.agent,
			readOnly,
			policyRule: policyDecision.matchedRuleId,
		},
	});

	hubStore.appendUnifiedTurn(
		req.contextId,
		{ role: 'user', content: req.prompt, harness: sourceHarness },
		cfgDoc.defaults.maxHistoryMessages,
	);

	let workspace: WorkspaceHandle | null = req.existingWorkspace ?? null;
	if (!readOnly && !workspace) {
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
					message: 'Preparing a worktree for the changes...',
				});
				workspace = prepareWorkspace(req.cwd ?? process.cwd());
			} catch (err) {
				const msg = `workspace_unavailable: the task was not started, its worktree could not be prepared: ${toErrorMessage(err)}`;
				hubStore.appendEvent({
					traceId,
					taskId,
					contextId: req.contextId ?? null,
					harness: sourceHarness,
					eventType: 'workspace.unavailable',
					severity: 'error',
					message: msg,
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
		readOnly,
		checks: !readOnly && policyDecision.runGate ? GATE : [],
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

	// The checks ran in the VM of the agent. One repair, but only of what they found wrong: checks that could not
	// run say nothing about the work, and every run costs quota.
	let gateReport = res.checks ? reportOf(res.checks, false) : undefined;
	if (res.ok && diff && workspace && execReq.checks?.length) {
		const failed = (res.checks ?? []).filter((c) => c.outcome === 'failed');
		if (failed.length > 0) {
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
			const failures = failed.map((c) => `[${c.name}]\n${c.output.slice(-2000)}`).join('\n\n');
			const repairReq: ExecutionRequest = {
				...execReq,
				prompt: `${req.prompt}\n\n### REPAIR AFTER FAILED VERIFICATION GATE\nFix the following errors from lint/test verification:\n${failures}`,
			};
			const repaired = req.agent
				? await executeAgent(cfgDoc, req.agent, repairReq, hooks, hubStore)
				: await runRole(cfgDoc, repairReq, hooks, hubStore);
			if (repaired.ok && workspace.mode !== 'virtual') {
				try {
					({ diff, changedFiles } = collectWorkspaceDiff(workspace));
					// Without new changes the VM checks nothing, and the first result still holds.
					gateReport = reportOf(repaired.checks ?? res.checks ?? [], true);
					res = repaired;
				} catch (err) {
					debugLog('The repaired changes could not be read, the first ones stay: %s', err);
				}
			}
		}
		// An agent without a VM, such as the simulator, checks nothing.
		const report = gateReport ?? reportOf(readChecks(execReq.checks, ''), false);
		gateReport = report;

		hubStore.appendEvent({
			traceId,
			taskId,
			contextId: req.contextId,
			harness: res.handledHarness ?? sourceHarness,
			agentId: res.handledBy ?? null,
			eventType: report.passed ? 'gate.passed' : 'gate.failed',
			severity: report.passed ? 'success' : 'warn',
			message: report.passed
				? `Verification gate (lint + test) passed${report.retried ? ' after automatic repair' : ''}.`
				: `Verification gate did not pass (${report.checks
						.filter((c) => c.outcome !== 'passed')
						.map((c) => c.summary)
						.join(' ')}).`,
			metadata: {
				passed: report.passed,
				retried: report.retried,
				checks: report.checks,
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
