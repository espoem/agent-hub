import { randomUUID } from 'node:crypto';
import {
	buildContextEnvelope,
	buildRootTaskEnvelope,
	stripProvenanceBanners,
} from './contextFirewall';
import { DispatchInvariantError, validateDispatchInvariants } from './dispatchPlanner';
import { HttpError, toErrorMessage } from './errors';
import { auditLaneWorktree, evaluateStopCheck } from './laneCheck';
import { assertCanNest, type VerifiedLease } from './nestingLease';
import { buildSelectivePatch, detectWorktreeConflicts } from './patchReview';
import { evaluateHighRiskTriggers } from './policies';
import { runRole, runTaskWithIsolation } from './runner';
import { applyWorkspacePatch, cleanupWorkspace } from './sandbox';
import type { HubStore } from './store';
import type {
	ContextMode,
	EffortLevel,
	EscalationReason,
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	ExecutionRoute,
	HarnessId,
	HighRiskEvaluation,
	HubConfig,
	PendingPatch,
	RootTaskEnvelope,
	TaskRecord,
	WorktreeConflict,
} from './types';

export interface DispatchTaskInput {
	taskId?: string;
	dagRunId?: string;
	parentRunId?: string;
	role?: string;
	agent?: string;
	prompt: string;
	cwd?: string;
	contextId?: string;
	sourceHarness: HarnessId;
	route?: ExecutionRoute;
	contextMode?: ContextMode;
	effort?: EffortLevel;
	reviewTargetTaskId?: string;
	allowSimulator?: boolean;
	highRiskTriggers?: string[];
	allowedOwns?: string[];
	depth?: number;
	activeLease?: VerifiedLease | null;
	constraints?: string[];
	deliverable?: string;
	decisionIds?: string[];
	isolate?: boolean;
	requireApproval?: boolean;
	runGate?: boolean;
	targetFiles?: string[];
	force?: boolean;
	bypassCache?: boolean;
	excludeAgents?: string[];
	simulateLimitPrimary?: boolean;
}

export interface DispatchTaskOutput {
	ok: boolean;
	task: TaskRecord;
	result: ExecutionResult;
	conflicts: WorktreeConflict[];
	envelope: RootTaskEnvelope;
}

/**
 * Single authoritative task dispatch & persistence workflow shared across HTTP API and MCP.
 */
export async function dispatchAndPersistTask(
	hubStore: HubStore,
	cfg: HubConfig,
	input: DispatchTaskInput,
	hooks: ExecutionHooks = {},
): Promise<DispatchTaskOutput> {
	const roleName = input.agent ? undefined : input.role || cfg.defaults.defaultRole;
	const roleCfg = roleName ? cfg.roleProfiles[roleName] : undefined;
	const taskId = input.taskId || randomUUID();
	const contextId = input.contextId || `ctx-${taskId.slice(0, 8)}`;

	const simulateLimitAgents: string[] = [];
	if (input.simulateLimitPrimary && roleCfg) {
		const firstCandidate = roleCfg.backends?.[0] ?? roleCfg.members?.[0];
		if (firstCandidate && firstCandidate !== 'local-simulator') {
			simulateLimitAgents.push(firstCandidate);
		}
	}

	const route: ExecutionRoute = input.route ?? 'ephemeral';
	const contextMode: ContextMode = input.contextMode ?? 'minimal_handoff';
	const buildRejectedDispatch = (
		message: string,
		escalationReason?: EscalationReason,
	): DispatchTaskOutput => {
		const failedAt = new Date().toISOString();
		const failedResult: ExecutionResult = {
			ok: false,
			canceled: false,
			escalationReason,
			text: message,
		};
		const failedTask: TaskRecord = {
			id: taskId,
			contextId,
			state: 'failed',
			role: roleName ?? input.agent ?? null,
			sourceHarness: input.sourceHarness,
			handledBy: null,
			outputText: message,
			diffText: '',
			statusText: message.slice(0, 180),
			pending: null,
			history: [
				{ messageId: randomUUID(), role: 'user', text: input.prompt },
				{ messageId: randomUUID(), role: 'agent', text: message },
			],
			updatedAt: failedAt,
		};
		hubStore.saveTask(failedTask);
		const envelope = buildRootTaskEnvelope({
			task: failedTask,
			result: failedResult,
			route,
			roleType: roleCfg?.roleType ?? roleName ?? input.agent ?? null,
			dagRunId: input.dagRunId ?? null,
		});
		return {
			ok: false,
			task: failedTask,
			result: failedResult,
			conflicts: [],
			envelope,
		};
	};

	try {
		validateDispatchInvariants({
			roleName,
			roleCfg,
			req: {
				effort: input.effort,
				route,
				isolate: input.isolate,
				requireApproval: input.requireApproval,
				readOnly: roleCfg?.readOnly,
			},
		});
	} catch (err) {
		if (err instanceof DispatchInvariantError) {
			const escReason: EscalationReason | undefined =
				err.code === 'no_valid_model_available'
					? 'no_valid_model_available'
					: err.code === 'read_only_write_conflict'
						? 'read_only_invariance_violation'
						: undefined;
			return buildRejectedDispatch(err.message, escReason);
		}
		throw err;
	}

	const authoritativeDepth = input.activeLease ? input.activeLease.depth : (input.depth ?? 0);
	const authoritativeParentRunId = input.activeLease
		? input.activeLease.workerRunId
		: input.parentRunId;

	if (input.activeLease || authoritativeDepth > 0 || authoritativeParentRunId) {
		const rootTaskForTree = input.activeLease?.rootTaskId ?? taskId;
		const activeDescendants = hubStore.countNestedRunsForRootTask(rootTaskForTree);
		const callerRoleType = input.activeLease?.roleType ?? roleCfg?.roleType ?? null;
		const callerRoute = input.activeLease?.route ?? route;
		const decision = assertCanNest({
			depth: authoritativeDepth,
			maxDepth: cfg.defaults.maxDepth,
			roleType: callerRoleType,
			route: callerRoute,
			readOnly: Boolean(roleCfg?.readOnly && !input.activeLease),
			activeDescendants,
			maxNestedRunsPerTask: cfg.defaults.maxNestedRunsPerTask,
		});
		if (!decision.allowed) {
			return buildRejectedDispatch(decision.message, 'nesting_denied');
		}
	}
	let effectivePrompt = input.prompt;
	if (
		input.contextMode
		|| input.constraints?.length
		|| input.deliverable
		|| input.decisionIds?.length
	) {
		if (contextMode === 'decision_context') {
			const allMemories = hubStore.queryMemories({ contextId, limit: 40 });
			const selectedIds = new Set(input.decisionIds ?? []);
			const settledDecisions = allMemories
				.filter(
					(m) =>
						(m.kind === 'decision' || m.kind === 'constraint')
						&& (selectedIds.size === 0 || selectedIds.has(m.id)),
				)
				.map((m) => ({
					id: m.id,
					title: m.title,
					content: m.content,
					scope: m.scope,
					kind: m.kind === 'constraint' ? ('constraint' as const) : ('decision' as const),
				}));
			effectivePrompt = buildContextEnvelope({
				contextMode: 'decision_context',
				goal: input.prompt,
				constraints: input.constraints ?? [],
				targetFiles: input.targetFiles ?? [],
				expectedDeliverable: input.deliverable,
				cwd: input.cwd,
				settledDecisions,
				boundaries: [],
			}).renderedPrompt;
		} else {
			effectivePrompt = buildContextEnvelope({
				contextMode: 'minimal_handoff',
				goal: input.prompt,
				constraints: input.constraints ?? [],
				targetFiles: input.targetFiles ?? [],
				expectedDeliverable: input.deliverable,
				cwd: input.cwd,
			}).renderedPrompt;
		}
	}

	const reqObj: ExecutionRequest = {
		taskId,
		dagRunId: input.dagRunId,
		parentRunId: authoritativeParentRunId,
		role: roleName,
		agent: input.agent,
		route,
		contextMode,
		effort: input.effort,
		reviewTargetTaskId: input.reviewTargetTaskId,
		allowSimulator: input.allowSimulator,
		highRiskTriggers: input.highRiskTriggers,
		allowedOwns: input.allowedOwns,
		depth: authoritativeDepth,
		prompt: effectivePrompt,
		cwd: input.cwd,
		contextId,
		sourceHarness: input.sourceHarness,
		isolate: input.isolate,
		requireApproval: input.requireApproval,
		runGate: input.runGate,
		targetFiles: input.targetFiles,
		force: Boolean(input.force),
		bypassCache: Boolean(input.bypassCache),
		exclude_agents: input.excludeAgents,
		simulateLimitAgents,
	};

	let result = await runTaskWithIsolation(cfg, reqObj, hooks, hubStore);
	let cleanOutputText = stripProvenanceBanners(result.text);
	const nowIso = new Date().toISOString();
	const effectiveRequireApproval = roleCfg?.readOnly
		? false
		: Boolean(
				input.requireApproval
				?? result.policyDecision?.requireApproval
				?? roleCfg?.requireApproval
				?? false,
			);
	const effectiveRole = result.policyDecision?.effectiveRole ?? roleName ?? input.agent ?? null;
	const roleType = roleCfg?.roleType ?? effectiveRole;
	const isReviewOnlyRole =
		Boolean(roleCfg?.readOnly)
		|| effectiveRole === 'reviewer'
		|| effectiveRole === 'challenger'
		|| effectiveRole === 'juror'
		|| effectiveRole === 'verifier';

	if (result.ok && result.diff && !isReviewOnlyRole) {
		if (input.allowedOwns?.length) {
			const audit = auditLaneWorktree({
				laneId: taskId,
				owns: input.allowedOwns,
				workDir: result.workspace?.workDir,
				baseCommit: result.workspace?.baseCommit,
				virtualChangedFiles:
					!result.workspace || result.workspace.mode === 'virtual'
						? (result.changedFiles ?? [])
						: undefined,
			});
			if (!audit.ok) {
				const violationMsg = `lane_ownership_violation: changes outside allowed owns (${audit.violations.join(', ')})`;
				hubStore.appendEvent({
					taskId,
					contextId,
					harness: input.sourceHarness,
					agentId: result.handledBy ?? null,
					eventType: 'lane.audit_violation',
					severity: 'error',
					message: violationMsg,
					metadata: { owns: input.allowedOwns, violations: audit.violations },
				});
				if (result.workspace) cleanupWorkspace(result.workspace);
				return buildRejectedDispatch(violationMsg, 'lane_ownership_violation');
			}
		}

		const highRiskEval: HighRiskEvaluation = evaluateHighRiskTriggers({
			phase: 'post_diff',
			explicitTriggers: input.highRiskTriggers,
			changedFiles: result.changedFiles ?? [],
			diffText: result.diff,
		});
		const stopCheck = evaluateStopCheck({
			store: hubStore,
			taskId,
			contextId,
			diffText: result.diff,
			changedFiles: result.changedFiles ?? [],
			roleReadOnly: roleCfg?.readOnly,
			gatePassed: result.gateReport?.passed,
		});
		if (!stopCheck.ok) {
			hubStore.appendEvent({
				taskId,
				contextId,
				harness: input.sourceHarness,
				agentId: result.handledBy ?? null,
				eventType: 'policy.verifier_required',
				severity: 'warn',
				message: stopCheck.reason ?? 'verifier_required',
				metadata: { fileCount: stopCheck.fileCount, lineCount: stopCheck.lineCount },
			});
		}
		result = {
			...result,
			highRiskEvaluation: highRiskEval,
			stopCheck,
		};

		if (highRiskEval.triggered && !input.reviewTargetTaskId) {
			const triggerList = highRiskEval.triggers.map((t) => t.id).join(', ');
			let pattern5Verdict = '';
			let pattern5Blocked = false;

			if (cfg.roleProfiles.reviewer) {
				const reviewRes = await runRole(
					cfg,
					{
						role: 'reviewer',
						taskId: `${taskId}-p5`,
						reviewTargetTaskId: taskId,
						contextMode: 'independent_review',
						prompt: `Pattern 5 High-Risk Review (triggers: ${triggerList}). Check security, contracts, migrations, and invariants for task "${taskId}".\n\nTarget files: ${(result.changedFiles ?? []).join(', ')}`,
						contextId,
						sourceHarness: input.sourceHarness,
						readOnly: true,
						targetFiles: result.changedFiles,
						allowSimulator: input.allowSimulator,
					},
					{ signal: hooks.signal },
					hubStore,
				);
				pattern5Verdict = stripProvenanceBanners(reviewRes.text).slice(0, 500);
				pattern5Blocked =
					!reviewRes.ok || /\b(blocker|critical|reject|unsafe)\b/i.test(reviewRes.text);
				hubStore.appendEvent({
					taskId,
					contextId,
					harness: input.sourceHarness,
					agentId: reviewRes.handledBy ?? 'reviewer',
					eventType: 'policy.high_risk_review',
					severity: pattern5Blocked ? 'warn' : 'info',
					message: `Pattern 5 review (${triggerList}): ${pattern5Blocked ? 'BLOCKED/ESCALATED' : 'COMPLETED'}`,
					metadata: { triggers: highRiskEval.triggers, blocked: pattern5Blocked },
				});
			} else {
				pattern5Blocked = true;
				pattern5Verdict = 'reviewer role profile missing for Pattern 5 escalation';
			}

			if (pattern5Blocked || effectiveRequireApproval) {
				cleanOutputText =
					`${cleanOutputText}\n\n### Pattern 5 High-Risk Gate (${triggerList})\n${pattern5Verdict}`.trim();
				const conflicts = detectWorktreeConflicts(
					hubStore.listTasksByStates(['working', 'input-required'], 40),
					result.changedFiles ?? [],
					taskId,
				);
				const pending: PendingPatch = {
					...(result.workspace ?? {
						workDir: input.cwd ?? process.cwd(),
						repoDir: input.cwd ?? process.cwd(),
						mode: 'virtual' as const,
						isGit: false,
					}),
					allowedOwns: input.allowedOwns,
					diff: result.diff ?? '',
					changedFiles: result.changedFiles ?? [],
					req: reqObj,
					gateReport: result.gateReport,
					highRiskEvaluation: highRiskEval,
					conflicts,
					networkPolicy: result.policyDecision?.networkPolicy,
				};
				const gatedResult: ExecutionResult = {
					...result,
					text: cleanOutputText,
					escalationReason: 'high_risk_gate',
				};
				const task: TaskRecord = {
					id: taskId,
					contextId,
					state: 'input-required',
					role: effectiveRole,
					sourceHarness: input.sourceHarness,
					handledBy: result.handledBy ?? null,
					outputText: cleanOutputText,
					diffText: result.diff ?? '',
					statusText: `High-risk gate (${triggerList}) — requires manual confirmation after independent review.`,
					pending,
					history: [
						{ messageId: randomUUID(), role: 'user', text: input.prompt },
						{ messageId: randomUUID(), role: 'agent', text: cleanOutputText },
					],
					updatedAt: nowIso,
				};
				hubStore.saveTask(task);
				const envelope = buildRootTaskEnvelope({
					task,
					result: gatedResult,
					route,
					roleType,
					dagRunId: input.dagRunId ?? null,
					conflictsCount: conflicts.length,
				});
				return {
					ok: !pattern5Blocked,
					task,
					result: gatedResult,
					conflicts,
					envelope,
				};
			}
		}
	}

	if (result.ok && result.workspace && result.diff && effectiveRequireApproval) {
		const conflicts = detectWorktreeConflicts(
			hubStore.listTasksByStates(['working', 'input-required'], 40),
			result.changedFiles ?? [],
			taskId,
		);
		const pending: PendingPatch = {
			...result.workspace,
			allowedOwns: input.allowedOwns,
			diff: result.diff,
			changedFiles: result.changedFiles ?? [],
			req: reqObj,
			gateReport: result.gateReport,
			highRiskEvaluation: result.highRiskEvaluation,
			conflicts,
			networkPolicy: result.policyDecision?.networkPolicy,
		};
		const task: TaskRecord = {
			id: taskId,
			contextId,
			state: 'input-required',
			role: effectiveRole,
			sourceHarness: input.sourceHarness,
			handledBy: result.handledBy ?? null,
			outputText: cleanOutputText,
			diffText: result.diff,
			statusText: `Awaiting manual patch approval (${pending.changedFiles.length} changed files${conflicts.length ? `, ${conflicts.length} conflicts` : ''}).`,
			pending,
			history: [
				{ messageId: randomUUID(), role: 'user', text: input.prompt },
				{ messageId: randomUUID(), role: 'agent', text: cleanOutputText },
			],
			updatedAt: nowIso,
		};
		hubStore.saveTask(task);
		const envelope = buildRootTaskEnvelope({
			task,
			result: { ...result, text: cleanOutputText },
			route,
			roleType,
			dagRunId: input.dagRunId ?? null,
			conflictsCount: conflicts.length,
		});
		return { ok: true, task, result: { ...result, text: cleanOutputText }, conflicts, envelope };
	}

	if (result.workspace) cleanupWorkspace(result.workspace);
	const task: TaskRecord = {
		id: taskId,
		contextId,
		state: result.canceled ? 'canceled' : result.ok ? 'completed' : 'failed',
		role: effectiveRole,
		sourceHarness: input.sourceHarness,
		handledBy: result.handledBy ?? null,
		outputText: cleanOutputText,
		diffText: result.diff ?? '',
		statusText: result.ok ? 'Completed' : cleanOutputText.slice(0, 180),
		pending: null,
		history: [
			{ messageId: randomUUID(), role: 'user', text: input.prompt },
			{ messageId: randomUUID(), role: 'agent', text: cleanOutputText },
		],
		updatedAt: nowIso,
	};
	hubStore.saveTask(task);
	const envelope = buildRootTaskEnvelope({
		task,
		result: { ...result, text: cleanOutputText },
		route,
		roleType,
		dagRunId: input.dagRunId ?? null,
	});
	return {
		ok: result.ok,
		task,
		result: { ...result, text: cleanOutputText },
		conflicts: [],
		envelope,
	};
}

export interface ReviewPatchInput {
	action: 'approve' | 'reject' | 'revise';
	actorHarness: HarnessId;
	feedback?: string;
	selectedHunks?: string[];
}

export interface ReviewPatchOutput {
	ok: boolean;
	canceled?: boolean;
	message: string;
	task: TaskRecord;
	envelope: RootTaskEnvelope;
}

/**
 * Single authoritative human-in-the-loop patch review service (approve / reject / revise)
 * shared across HTTP UI, MCP review_patch, and A2A INPUT_REQUIRED resume.
 */
export async function reviewPendingTaskPatch(
	hubStore: HubStore,
	cfg: HubConfig,
	taskId: string,
	input: ReviewPatchInput,
	hooks: ExecutionHooks = {},
): Promise<ReviewPatchOutput> {
	const task = hubStore.getTask(taskId);
	if (!task?.pending) {
		throw new HttpError(404, 'Task is not awaiting patch approval.');
	}

	const { action, actorHarness, feedback, selectedHunks } = input;

	if (action === 'approve') {
		let patchToApply = task.pending.diff;
		let selectiveNote = '';
		if (selectedHunks && selectedHunks.length > 0) {
			try {
				const built = buildSelectivePatch(task.pending.diff, selectedHunks);
				patchToApply = built.patchText;
				selectiveNote = ` (selectively ${built.selectedCount}/${built.totalCount} hunks)`;
			} catch (err) {
				throw new HttpError(400, toErrorMessage(err));
			}
		}

		const applied = applyWorkspacePatch(task.pending.repoDir, patchToApply, task.pending.mode, {
			allowedOwns: task.pending.allowedOwns,
		});
		cleanupWorkspace(task.pending);
		const finalMsg = `${applied.message}${selectiveNote}`;
		const updated: TaskRecord = {
			...task,
			state: applied.ok ? 'completed' : 'failed',
			statusText: finalMsg,
			pending: null,
			updatedAt: new Date().toISOString(),
		};

		hubStore.runInTransaction(() => {
			hubStore.saveTask(updated);
			hubStore.appendEvent({
				taskId: task.id,
				contextId: task.contextId,
				harness: actorHarness,
				agentId: task.handledBy,
				eventType: 'patch.approved',
				severity: applied.ok ? 'success' : 'error',
				message: `Patch approved for task ${task.id.slice(0, 12)}: ${finalMsg}`,
				metadata: {
					changedFiles: task.pending?.changedFiles ?? [],
					selectedHunks: selectedHunks ?? null,
				},
			});
			if (applied.ok) {
				hubStore.addMemory({
					scope: 'session',
					kind: 'decision',
					contextId: task.contextId,
					sourceHarness: actorHarness,
					sourceAgent: task.handledBy,
					title: `Approved patch (${(task.pending?.changedFiles ?? []).join(', ')})`,
					content: `User approved and applied isolated diff from task "${task.id}"${selectiveNote}.`,
					tags: ['patch', 'approved', task.role ?? 'implementer'],
				});
			}
		});

		return {
			ok: applied.ok,
			message: finalMsg,
			task: updated,
			envelope: buildRootTaskEnvelope({
				task: updated,
				result: {
					ok: applied.ok,
					text: finalMsg,
					changedFiles: task.pending?.changedFiles ?? [],
					gateReport: task.pending?.gateReport,
				},
				route: task.pending?.req.route ?? 'ephemeral',
				roleType: task.role,
			}),
		};
	}

	if (action === 'reject') {
		const rejectedFiles = task.pending.changedFiles;
		cleanupWorkspace(task.pending);
		const message = 'Patch discarded and worktree cleaned up.';
		const updated: TaskRecord = {
			...task,
			state: 'canceled',
			statusText: 'Patch was rejected and worktree cleaned up.',
			pending: null,
			updatedAt: new Date().toISOString(),
		};

		hubStore.runInTransaction(() => {
			hubStore.saveTask(updated);
			hubStore.appendEvent({
				taskId: task.id,
				contextId: task.contextId,
				harness: actorHarness,
				agentId: task.handledBy,
				eventType: 'patch.rejected',
				severity: 'warn',
				message: `Patch rejected for task ${task.id.slice(0, 12)} and isolated workspace cleaned up.`,
			});
		});

		return {
			ok: true,
			message,
			task: updated,
			envelope: buildRootTaskEnvelope({
				task: updated,
				result: { ok: true, canceled: true, text: message, changedFiles: rejectedFiles },
				route: 'ephemeral',
				roleType: task.role,
			}),
		};
	}

	// Revise inside preserved isolated workspace
	const revised = await runTaskWithIsolation(
		cfg,
		{
			...task.pending.req,
			prompt: feedback?.trim() || 'Revise the solution based on the review feedback.',
			existingWorkspace: task.pending,
		},
		hooks,
		hubStore,
	);
	const cleanRevisedText = stripProvenanceBanners(revised.text);

	if (revised.canceled) {
		const updated: TaskRecord = {
			...task,
			state: 'canceled',
			statusText: cleanRevisedText,
			updatedAt: new Date().toISOString(),
		};
		hubStore.saveTask(updated);
		return {
			ok: false,
			canceled: true,
			message: cleanRevisedText,
			task: updated,
			envelope: buildRootTaskEnvelope({
				task: updated,
				result: { ...revised, text: cleanRevisedText },
				route: task.pending.req.route ?? 'ephemeral',
				roleType: task.role,
			}),
		};
	}

	if (!revised.ok) {
		const updated: TaskRecord = {
			...task,
			state: 'failed',
			outputText: cleanRevisedText,
			statusText: cleanRevisedText,
			updatedAt: new Date().toISOString(),
		};
		hubStore.saveTask(updated);
		return {
			ok: false,
			message: cleanRevisedText,
			task: updated,
			envelope: buildRootTaskEnvelope({
				task: updated,
				result: { ...revised, text: cleanRevisedText },
				route: task.pending.req.route ?? 'ephemeral',
				roleType: task.role,
			}),
		};
	}

	const nextFiles = revised.changedFiles?.length ? revised.changedFiles : task.pending.changedFiles;
	const conflicts = detectWorktreeConflicts(
		hubStore.listTasksByStates(['working', 'input-required'], 40),
		nextFiles,
		task.id,
	);
	const nextPending: PendingPatch = {
		...task.pending,
		diff: revised.diff || task.pending.diff,
		changedFiles: nextFiles,
		gateReport: revised.gateReport ?? task.pending.gateReport,
		conflicts,
	};

	const statusText = 'Revision completed — review the updated diff.';
	const updated: TaskRecord = {
		...task,
		state: 'input-required',
		outputText: cleanRevisedText,
		diffText: nextPending.diff,
		handledBy: revised.handledBy ?? task.handledBy,
		statusText,
		pending: nextPending,
		updatedAt: new Date().toISOString(),
	};

	hubStore.runInTransaction(() => {
		hubStore.saveTask(updated);
		hubStore.appendEvent({
			taskId: task.id,
			contextId: task.contextId,
			harness: actorHarness,
			agentId: updated.handledBy,
			eventType: 'patch.revised',
			severity: 'info',
			message: `Patch revision completed for task ${task.id.slice(0, 12)}.`,
			metadata: { changedFiles: nextPending.changedFiles, conflicts: conflicts.length },
		});
	});

	return {
		ok: true,
		message: statusText,
		task: updated,
		envelope: buildRootTaskEnvelope({
			task: updated,
			result: { ...revised, text: cleanRevisedText },
			route: task.pending.req.route ?? 'ephemeral',
			roleType: task.role,
			conflictsCount: conflicts.length,
		}),
	};
}
