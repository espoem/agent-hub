import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { buildDagRootEnvelope, stripProvenanceBanners } from './contextFirewall';
import { auditLaneWorktree, evaluateStopCheck, isWriteDagNode, planDagLanes } from './laneCheck';
import { evaluateHighRiskTriggers } from './policies';
import { resolveRoutingDecision } from './routingDecision';
import { toErrorMessage } from './errors';
import { keep } from './execution/snapshot';
import { cleanupWorkspace, SandboxModeSchema } from './sandbox';
import type { HubStore } from './store';
import type {
	DagNodeResult,
	DagNodeSpec,
	DagPlan,
	DagRunRecord,
	EscalationReason,
	ExecutionRequest,
	ExecutionResult,
	ExecutionRoute,
	HighRiskEvaluation,
	HubConfig,
	LaneTaskType,
	RoleProfileConfig,
	WorkspaceHandle,
} from './types';

export function resolveDagNodeRoute(roleCfg?: RoleProfileConfig): ExecutionRoute {
	const allowed = roleCfg?.routing?.routes;
	if (!allowed?.length || allowed.includes('durable')) return 'durable';
	const preferred = roleCfg?.routing?.default_route;
	if (preferred && allowed.includes(preferred)) return preferred;
	return allowed[0];
}

const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

export const DagNodeSpecSchema = z.object({
	id: z
		.string()
		.trim()
		.regex(NODE_ID_RE, 'Node ID may only contain letters, digits, hyphens, and underscores.'),
	title: z.string().trim().min(2).max(120),
	role: z.string().trim().min(1).max(64),
	prompt: z.string().trim().min(3).max(4000),
	dependsOn: z.array(z.string().trim()).max(16).default([]),
	owns: z.array(z.string().trim().min(1).max(200)).max(32).optional(),
	tier: z.enum(['cheap', 'standard', 'capable']).optional(),
	domain: z
		.enum(['security', 'ui', 'data-migration', 'backend-api', 'research-docs', 'testing'])
		.optional(),
	isolate: z.boolean().optional(),
	requireApproval: z.boolean().optional(),
	sandbox: SandboxModeSchema.optional(),
	isIntegrator: z.boolean().optional(),
});

export const DagExecuteInputSchema = z.object({
	objective: z.string().trim().min(3).max(2000),
	contextId: z.string().trim().min(1).max(120).optional(),
	taskType: z.enum(['feature', 'refactor', 'bugfix', 'sequential_plan']).default('feature'),
	abortOnFailure: z.boolean().default(true),
	nodes: z.array(DagNodeSpecSchema).min(1).max(16).optional(),
});

/**
 * Generates a realistic 4-node hierarchical DAG template:
 * Wave 1: Planner (architect)
 * Wave 2 (parallel): Scout audit + Implementation worker (implementer)
 * Wave 3: Integrator synthesizer merging all wave outputs
 */
export function buildDefaultDagTemplate(objective: string): DagNodeSpec[] {
	const cleanObjective = objective.trim();
	return [
		{
			id: 'plan',
			title: 'Architecture planner',
			role: 'architect',
			prompt: `Decompose the objective into concrete independent subtasks, identify risks, and define acceptance criteria for: ${cleanObjective}`,
			dependsOn: [],
			isolate: false,
		},
		{
			id: 'scout-audit',
			title: 'Code & dependency audit',
			role: 'scout',
			prompt: `Map relevant files, interfaces, and potential edge cases for: ${cleanObjective}`,
			dependsOn: ['plan'],
			isolate: false,
		},
		{
			id: 'impl-worker',
			title: 'Implementation subtask',
			role: 'implementer',
			prompt: `Design and prepare a safe change (including tests and without implicit state) for: ${cleanObjective}`,
			dependsOn: ['plan'],
			isolate: true,
			requireApproval: false,
		},
		{
			id: 'verify',
			title: 'Independent verification',
			role: 'verifier',
			prompt: `Verify the implementation worker's changes against the objective and report pass or fail with evidence for: ${cleanObjective}`,
			dependsOn: ['impl-worker'],
			isolate: false,
		},
		{
			id: 'integrator',
			title: 'Integrator & final synthesis',
			role: 'architect',
			prompt: `Merge outputs from previous waves (plan, audit, implementation, verification), verify consistency, and write the final integration verdict for: ${cleanObjective}`,
			dependsOn: ['scout-audit', 'impl-worker', 'verify'],
			isolate: false,
			isIntegrator: true,
		},
	];
}

/**
 * Validates DAG invariants and computes deterministic parallel execution waves via Kahn's algorithm.
 * Rejects duplicate IDs, missing dependencies, self-loops, and cycles.
 */
export function validateAndPlanDag(
	nodes: DagNodeSpec[],
	opts?: { taskType?: LaneTaskType; cfg?: Pick<HubConfig, 'defaults' | 'roleProfiles'> },
): DagPlan {
	if (nodes.length === 0) {
		throw new Error('DAG must contain at least one node.');
	}
	if (nodes.length > 16) {
		throw new Error('DAG may contain at most 16 nodes.');
	}

	const byId = new Map<string, DagNodeSpec>();
	for (const node of nodes) {
		if (byId.has(node.id)) {
			throw new Error(`Duplicate node ID in DAG: "${node.id}".`);
		}
		byId.set(node.id, node);
	}

	const inDegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	for (const node of nodes) {
		inDegree.set(node.id, 0);
		dependents.set(node.id, []);
	}

	for (const node of nodes) {
		const uniqueDeps = [...new Set(node.dependsOn)];
		for (const depId of uniqueDeps) {
			if (depId === node.id) {
				throw new Error(`Node "${node.id}" cannot depend on itself.`);
			}
			if (!byId.has(depId)) {
				throw new Error(`Node "${node.id}" references unknown dependency "${depId}".`);
			}
			dependents.get(depId)?.push(node.id);
			inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
		}
	}

	const waves: string[][] = [];
	let processedCount = 0;
	let currentWave = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0).map((n) => n.id);

	while (currentWave.length > 0) {
		waves.push(currentWave);
		processedCount += currentWave.length;
		const nextWave: string[] = [];

		for (const nodeId of currentWave) {
			for (const childId of dependents.get(nodeId) ?? []) {
				const nextDeg = (inDegree.get(childId) ?? 1) - 1;
				inDegree.set(childId, nextDeg);
				if (nextDeg === 0) {
					nextWave.push(childId);
				}
			}
		}
		currentWave = nextWave;
	}

	if (processedCount !== nodes.length) {
		throw new Error('DAG contains a dependency cycle — topological sorting is impossible.');
	}

	const explicitIntegrator = nodes.find((n) => n.isIntegrator)?.id ?? null;
	const lastWave = waves[waves.length - 1] ?? [];
	const integratorNodeId = explicitIntegrator ?? (lastWave.length === 1 ? lastWave[0] : null);

	if (opts?.cfg || opts?.taskType || nodes.some((n) => Boolean(n.owns?.length))) {
		const fallbackCfg: Pick<HubConfig, 'defaults' | 'roleProfiles'> = opts?.cfg ?? {
			defaults: { defaultRole: 'implementer' } as HubConfig['defaults'],
			roleProfiles: {},
		};
		const lanePlan = planDagLanes({
			taskType: opts?.taskType ?? 'feature',
			nodes,
			waves,
			cfg: fallbackCfg,
		});
		if (!lanePlan.ok) {
			throw new Error(`DAG lane-check failed:\n${lanePlan.errors.join('\n')}`);
		}
	}

	return {
		nodes,
		waves,
		integratorNodeId,
	};
}

export type DagNodeRunner = (req: ExecutionRequest) => Promise<ExecutionResult>;

type NodeOutcome = {
	spec: DagNodeSpec;
	ok: boolean;
	result: DagNodeResult;
	fullText: string;
	diff: string;
};

const folderOf = ({ workspace }: ExecutionResult): Pick<DagNodeResult, 'workDir'> =>
	workspace && workspace.mode !== 'virtual' ? { workDir: workspace.workDir } : {};

/** Moves the changes of the nodes to refs and removes their folders. A folder whose changes cannot be saved stays. */
async function storeWork(
	runId: string,
	results: DagNodeResult[],
	workspaces: WorkspaceHandle[],
): Promise<void> {
	for (const ws of workspaces) {
		const node = results.find((r) => r.workDir === ws.workDir);
		if (node && node.changedFiles.length > 0) {
			const ref = `refs/agent-hub/dag/${runId}/${node.nodeId}`;
			try {
				await keep(ws, ref);
			} catch (err) {
				node.error = `The changes stay in ${ws.workDir}, they could not be saved: ${toErrorMessage(err)}`;
				continue;
			}
			node.ref = ref;
		}
		if (node) delete node.workDir;
		cleanupWorkspace(ws);
	}
}

/**
 * Executes a validated DAG in parallel waves with shared contextId,
 * unified memory handoff between waves, ToS-aware execution origins, and
 * explicit rollback cleanup of created worktrees on failure when abortOnFailure is true.
 */
export async function executeDagPlan(
	store: HubStore,
	cfg: HubConfig,
	opts: {
		objective: string;
		contextId?: string;
		taskType?: LaneTaskType;
		abortOnFailure?: boolean;
		nodes?: DagNodeSpec[];
	},
	runNode: DagNodeRunner,
): Promise<DagRunRecord> {
	const startedAt = Date.now();
	const runId = `dag-${randomUUID().slice(0, 8)}`;
	const contextId = opts.contextId?.trim() || `dag-${runId}`;
	const taskType: LaneTaskType = opts.taskType ?? 'feature';
	const abortOnFailure = opts.abortOnFailure ?? true;
	const rawNodes =
		opts.nodes && opts.nodes.length > 0 ? opts.nodes : buildDefaultDagTemplate(opts.objective);
	const plan = validateAndPlanDag(rawNodes, { taskType, cfg });
	const nodeMap = new Map(plan.nodes.map((n) => [n.id, n]));

	store.appendEvent({
		traceId: runId,
		contextId,
		harness: 'ui',
		eventType: 'dag.started',
		severity: 'info',
		message: `Started hierarchical DAG "${opts.objective.slice(0, 80)}" (${plan.nodes.length} nodes across ${plan.waves.length} waves).`,
		metadata: { runId, taskType, waves: plan.waves, abortOnFailure },
	});

	const completedOutputs = new Map<string, string>();
	const createdWorkspaces: WorkspaceHandle[] = [];
	const nodeResults: DagNodeResult[] = [];
	const combinedDiffs: string[] = [];
	let anyGatePassed = false;
	let aborted = false;
	let hadFailure = false;
	let escalationReason: EscalationReason | null = null;

	for (let waveIndex = 0; waveIndex < plan.waves.length; waveIndex++) {
		const waveIds = plan.waves[waveIndex];

		if (aborted) {
			for (const nodeId of waveIds) {
				const spec = nodeMap.get(nodeId);
				if (!spec) continue;
				nodeResults.push({
					nodeId: spec.id,
					title: spec.title,
					role: spec.role,
					waveIndex,
					status: 'skipped',
					handledBy: null,
					handledHarness: null,
					durationMs: 0,
					outputPreview: 'Skipped due to previous wave failure and active rollback.',
					changedFiles: [],
				});
			}
			continue;
		}

		// Later waves build on earlier outputs (council/integrator review them);
		// when every previous wave failed there is nothing to build on — skip
		// instead of burning minutes of candidate attempts over an empty context.
		if (waveIndex > 0 && completedOutputs.size === 0) {
			for (const nodeId of waveIds) {
				const spec = nodeMap.get(nodeId);
				if (!spec) continue;
				nodeResults.push({
					nodeId: spec.id,
					title: spec.title,
					role: spec.role,
					waveIndex,
					status: 'skipped',
					handledBy: null,
					handledHarness: null,
					durationMs: 0,
					outputPreview: 'Skipped: previous waves produced no completed outputs to build on.',
					changedFiles: [],
				});
			}
			store.appendEvent({
				traceId: runId,
				contextId,
				harness: 'ui',
				eventType: 'dag.nodes_skipped',
				severity: 'warn',
				message: `DAG ${runId} wave #${waveIndex + 1} skipped (${waveIds.length} node(s)): no completed outputs from previous waves.`,
				metadata: { runId, waveIndex, nodes: waveIds },
			});
			continue;
		}

		const isParallelWave = waveIds.length > 1;
		const waveOutcomes = await Promise.all(
			waveIds.map(async (nodeId): Promise<NodeOutcome> => {
				const spec = nodeMap.get(nodeId);
				if (!spec) {
					throw new Error(`Missing definition for node "${nodeId}".`);
				}

				const depSummaries = spec.dependsOn
					.map((depId) => {
						const out = completedOutputs.get(depId);
						return out
							? `[Output of node ${depId}]:\n${stripProvenanceBanners(out).slice(0, 600)}`
							: null;
					})
					.filter(Boolean)
					.join('\n\n');

				const enrichedPrompt = depSummaries
					? `${spec.prompt}\n\n--- Context from previous DAG nodes ---\n${depSummaries}`
					: spec.prompt;

				const validRole = cfg.roleProfiles[spec.role] ? spec.role : cfg.defaults.defaultRole;
				const roleCfg = cfg.roleProfiles[validRole];
				const nodeIsWrite = isWriteDagNode(spec, roleCfg);
				const executionOrigin =
					spec.isIntegrator || spec.id === plan.integratorNodeId
						? 'dag-integrator'
						: isParallelWave
							? 'dag-node'
							: 'interactive';

				const nodeRouting = resolveRoutingDecision({
					prompt: spec.prompt,
					role: validRole,
					roleTier: roleCfg?.modelTier ?? null,
					tier: spec.tier,
					domain: spec.domain,
					owns: spec.owns,
					isolate: spec.isolate ?? false,
				});
				store.appendEvent({
					traceId: runId,
					contextId,
					harness: 'ui',
					eventType: 'routing.decision',
					severity: 'info',
					message: `Routing decision: node=${spec.id} pattern=${nodeRouting.pattern} tier=${nodeRouting.tier ?? 'profile'} domain=${nodeRouting.domain ?? 'none'} (${nodeRouting.domainSource})`,
					metadata: { ...nodeRouting, role: validRole, dagNodeId: spec.id },
				});

				const nodeStart = Date.now();
				try {
					const res = await runNode({
						dagRunId: runId,
						traceId: runId,
						contextId,
						role: validRole,
						route: resolveDagNodeRoute(roleCfg),
						contextMode: 'minimal_handoff',
						prompt: enrichedPrompt,
						sourceHarness: 'ui',
						executionOrigin,
						readOnly: !nodeIsWrite,
						allowedOwns: spec.owns,
						tier: nodeRouting.tier ?? undefined,
						domain: nodeRouting.domain ?? undefined,
						routingDecision: nodeRouting,
						isolate: spec.isolate,
						requireApproval: spec.requireApproval ?? false,
						sandbox: spec.sandbox,
					});
					if (res.workspace) {
						createdWorkspaces.push(res.workspace);
					}
					if (res.gateReport?.passed) anyGatePassed = true;
					const durationMs = res.durationMs ?? Date.now() - nodeStart;
					if (!res.ok) {
						return {
							spec,
							ok: false,
							result: {
								nodeId: spec.id,
								title: spec.title,
								role: validRole,
								waveIndex,
								status: 'failed' as const,
								handledBy: res.handledBy ?? null,
								handledHarness: res.handledHarness ?? null,
								durationMs,
								outputPreview: res.text.slice(0, 320),
								changedFiles: res.changedFiles ?? [],
								...folderOf(res),
								...(spec.owns?.length ? { owns: spec.owns } : {}),
								...(res.escalationReason ? { escalationReason: res.escalationReason } : {}),
								error: res.text.slice(0, 240),
							},
							fullText: res.text,
							diff: res.diff ?? '',
						};
					}

					if (spec.owns?.length && nodeIsWrite) {
						const audit = auditLaneWorktree({
							laneId: spec.id,
							owns: spec.owns,
							workDir: res.workspace?.workDir,
							baseCommit: res.workspace?.baseCommit,
							virtualChangedFiles:
								!res.workspace || res.workspace.mode === 'virtual'
									? (res.changedFiles ?? [])
									: undefined,
						});
						if (!audit.ok) {
							const msg = `lane_ownership_violation: lane "${spec.id}" modified files outside owns (${audit.violations.join(', ')})`;
							store.appendEvent({
								traceId: runId,
								contextId,
								harness: res.handledHarness ?? 'ui',
								agentId: res.handledBy ?? null,
								eventType: 'lane.audit_violation',
								severity: 'error',
								message: msg,
								metadata: {
									nodeId: spec.id,
									owns: spec.owns,
									violations: audit.violations,
								},
							});
							return {
								spec,
								ok: false,
								result: {
									nodeId: spec.id,
									title: spec.title,
									role: validRole,
									waveIndex,
									status: 'failed' as const,
									handledBy: res.handledBy ?? null,
									handledHarness: res.handledHarness ?? null,
									durationMs,
									outputPreview: msg,
									changedFiles: res.changedFiles ?? [],
									...folderOf(res),
									owns: spec.owns,
									laneViolations: audit.violations,
									escalationReason: 'lane_ownership_violation' as const,
									error: msg.slice(0, 240),
								},
								fullText: msg,
								diff: res.diff ?? '',
							};
						}
					}

					return {
						spec,
						ok: true,
						result: {
							nodeId: spec.id,
							title: spec.title,
							role: validRole,
							waveIndex,
							status: 'completed' as const,
							handledBy: res.handledBy ?? null,
							handledHarness: res.handledHarness ?? null,
							durationMs,
							outputPreview: res.text.slice(0, 320),
							changedFiles: res.changedFiles ?? [],
							...(spec.owns?.length ? { owns: spec.owns } : {}),
							...folderOf(res),
						},
						fullText: res.text,
						diff: res.diff ?? '',
					};
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return {
						spec,
						ok: false,
						result: {
							nodeId: spec.id,
							title: spec.title,
							role: validRole,
							waveIndex,
							status: 'failed' as const,
							handledBy: null,
							handledHarness: null,
							durationMs: Date.now() - nodeStart,
							outputPreview: '',
							changedFiles: [],
							...(spec.owns?.length ? { owns: spec.owns } : {}),
							error: msg,
						},
						fullText: '',
						diff: '',
					};
				}
			}),
		);

		let waveFailed = false;
		for (const outcome of waveOutcomes) {
			nodeResults.push(outcome.result);
			if (outcome.diff) combinedDiffs.push(outcome.diff);
			if (outcome.ok) {
				completedOutputs.set(outcome.spec.id, outcome.fullText);
				store.addMemory({
					scope: 'session',
					kind: outcome.spec.isIntegrator ? 'decision' : 'handoff_summary',
					contextId,
					sourceHarness: outcome.result.handledHarness ?? 'ui',
					sourceAgent: outcome.result.handledBy,
					title: `DAG [${outcome.spec.id}]: ${outcome.spec.title}`,
					content: outcome.fullText.slice(0, 1400),
					tags: ['dag', runId, outcome.spec.id],
				});
			} else {
				waveFailed = true;
				hadFailure = true;
				if (!escalationReason && outcome.result.escalationReason) {
					escalationReason = outcome.result.escalationReason;
				}
			}
		}

		if (waveFailed && abortOnFailure) {
			aborted = true;
			for (const ws of createdWorkspaces) {
				cleanupWorkspace(ws);
			}
			for (const nr of nodeResults) {
				if (nr.status === 'completed' && nr.changedFiles.length > 0) {
					nr.status = 'rolled-back';
				}
			}
			store.appendEvent({
				traceId: runId,
				contextId,
				harness: 'ui',
				eventType: 'dag.rollback',
				severity: 'warn',
				message: `DAG ${runId} aborted after wave #${waveIndex + 1} failed; cleaned up ${createdWorkspaces.length} isolated worktrees.`,
				metadata: { runId, waveIndex, cleanedWorkspaces: createdWorkspaces.length },
			});
		}
	}

	let status: DagRunRecord['status'] = aborted
		? 'rolled-back'
		: hadFailure
			? completedOutputs.size > 0
				? 'partial-failed'
				: 'failed'
			: 'completed';

	const integratorText = plan.integratorNodeId
		? completedOutputs.get(plan.integratorNodeId)
		: undefined;
	if (!aborted) await storeWork(runId, nodeResults, createdWorkspaces);
	const unapplied = nodeResults.filter((r) => r.ref ?? r.workDir);
	const synthesizedOutput = [
		integratorText
			|| nodeResults
				.filter((r) => r.status === 'completed')
				.map((r) => `## ${r.title} (${r.nodeId})\n${r.outputPreview}`)
				.join('\n\n')
			|| 'DAG did not complete without errors.',
		...(unapplied.length > 0
			? [
					`Changes are not applied yet: ${unapplied.map((r) => `${r.nodeId} in ${r.ref ?? r.workDir}`).join(', ')}`,
				]
			: []),
	].join('\n\n');

	let highRiskEvaluation: HighRiskEvaluation | undefined;
	if (!aborted && !hadFailure) {
		const allChangedFiles = [...new Set(nodeResults.flatMap((r) => r.changedFiles))];
		highRiskEvaluation = evaluateHighRiskTriggers({
			phase: 'post_diff',
			changedFiles: allChangedFiles,
			diffText: combinedDiffs.join('\n'),
		});
		if (highRiskEvaluation.triggered) {
			if (!escalationReason) escalationReason = 'high_risk_gate';
			store.appendEvent({
				traceId: runId,
				contextId,
				harness: 'ui',
				eventType: 'dag.high_risk_triggered',
				severity: 'warn',
				message: `DAG ${runId} triggered high-risk review gates: ${highRiskEvaluation.triggers.map((t) => t.id).join(', ')}`,
				metadata: {
					runId,
					triggers: highRiskEvaluation.triggers,
					diffLines: highRiskEvaluation.diffLines,
					fileCount: highRiskEvaluation.fileCount,
				},
			});
		}

		// Evidence gate: medium+ DAG writes need a real passed gate or a completed
		// verifier node in a later wave than the last writing node. Wave order is
		// the DAG-native freshness signal (run timestamps also count the
		// integrator's synthesis run as a write, which would stale any verifier).
		const dagStopCheck = evaluateStopCheck({
			store,
			contextId,
			diffText: combinedDiffs.join('\n'),
			changedFiles: allChangedFiles,
			gatePassed: anyGatePassed,
		});
		const maxWriteWave = nodeResults.reduce(
			(max, n) => (n.changedFiles.length > 0 ? Math.max(max, n.waveIndex) : max),
			-1,
		);
		const verifierNodeOk = nodeResults.some(
			(n) => n.role === 'verifier' && n.status === 'completed' && n.waveIndex > maxWriteWave,
		);
		if (dagStopCheck.required && !anyGatePassed && !verifierNodeOk) {
			status = 'failed';
			if (!escalationReason) escalationReason = 'verifier_required';
			store.appendEvent({
				traceId: runId,
				contextId,
				harness: 'ui',
				eventType: 'dag.verifier_required',
				severity: 'error',
				message: `DAG ${runId} blocked: ${dagStopCheck.reason ?? 'verifier_required'}`,
				metadata: { runId, fileCount: dagStopCheck.fileCount, lineCount: dagStopCheck.lineCount },
			});
		}
	}

	const record: DagRunRecord = {
		id: runId,
		objective: opts.objective,
		contextId,
		taskType,
		status,
		abortOnFailure,
		waves: plan.waves,
		nodeResults,
		synthesizedOutput,
		escalationReason,
		...(highRiskEvaluation ? { highRiskEvaluation } : {}),
		totalDurationMs: Date.now() - startedAt,
		createdAt: new Date().toISOString(),
	};

	store.saveDagRun(record);
	store.appendEvent({
		traceId: runId,
		contextId,
		harness: 'ui',
		eventType: 'dag.completed',
		severity: status === 'completed' ? 'success' : 'warn',
		message: `DAG ${runId} finished with status "${status}" (${record.totalDurationMs} ms).`,
		durationMs: record.totalDurationMs,
		metadata: { runId, status, nodes: nodeResults.length },
	});

	return record;
}

export { buildDagRootEnvelope };
