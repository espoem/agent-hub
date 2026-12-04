import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cleanupWorkspace, SandboxModeSchema } from './sandbox';
import type { HubStore } from './store';
import type {
  DagNodeResult,
  DagNodeSpec,
  DagPlan,
  DagRunRecord,
  ExecutionRequest,
  ExecutionResult,
  HubConfig,
  WorkspaceHandle,
} from './types';

const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

export const DagNodeSpecSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(NODE_ID_RE, 'ID uzlu smí obsahovat jen písmena, číslice, pomlčku a podtržítko.'),
  title: z.string().trim().min(2).max(120),
  role: z.string().trim().min(1).max(64),
  prompt: z.string().trim().min(3).max(4000),
  dependsOn: z.array(z.string().trim()).max(16).default([]),
  isolate: z.boolean().optional(),
  requireApproval: z.boolean().optional(),
  sandbox: SandboxModeSchema.optional(),
  isIntegrator: z.boolean().optional(),
});

export const DagExecuteInputSchema = z.object({
  objective: z.string().trim().min(3).max(2000),
  contextId: z.string().trim().min(1).max(120).optional(),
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
      title: 'Plánovač architektury',
      role: 'architect',
      prompt: `Rozlož cíl na konkrétní nezávislé podúkoly, urči rizika a definuj akceptační kritéria pro: ${cleanObjective}`,
      dependsOn: [],
      isolate: false,
    },
    {
      id: 'scout-audit',
      title: 'Průzkum kódu & závislostí',
      role: 'scout',
      prompt: `Zmapuj relevantní soubory, rozhraní a možné okrajové případy pro: ${cleanObjective}`,
      dependsOn: ['plan'],
      isolate: false,
    },
    {
      id: 'impl-worker',
      title: 'Implementační sub-úkol',
      role: 'implementer',
      prompt: `Navrhni a připrav bezpečnou změnu (včetně testů a bez implicitních stavů) pro: ${cleanObjective}`,
      dependsOn: ['plan'],
      isolate: true,
      requireApproval: false,
    },
    {
      id: 'integrator',
      title: 'Integrátor & finální syntéza',
      role: 'architect',
      prompt: `Slouč výstupy z předchozích vln (plán, průzkum, implementace), ověř konzistenci a napiš finální integrační verdikt pro: ${cleanObjective}`,
      dependsOn: ['scout-audit', 'impl-worker'],
      isolate: false,
      isIntegrator: true,
    },
  ];
}

/**
 * Validates DAG invariants and computes deterministic parallel execution waves via Kahn's algorithm.
 * Rejects duplicate IDs, missing dependencies, self-loops, and cycles.
 */
export function validateAndPlanDag(nodes: DagNodeSpec[]): DagPlan {
  if (nodes.length === 0) {
    throw new Error('DAG musí obsahovat alespoň jeden uzel.');
  }
  if (nodes.length > 16) {
    throw new Error('DAG smí obsahovat maximálně 16 uzlů.');
  }

  const byId = new Map<string, DagNodeSpec>();
  for (const node of nodes) {
    if (byId.has(node.id)) {
      throw new Error(`Duplicitní ID uzlu v DAG: "${node.id}".`);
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
        throw new Error(`Uzel "${node.id}" nesmí záviset sám na sobě.`);
      }
      if (!byId.has(depId)) {
        throw new Error(`Uzel "${node.id}" odkazuje na neexistující závislost "${depId}".`);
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
    throw new Error('DAG obsahuje cyklus závislostí — topologické řazení není možné.');
  }

  const explicitIntegrator = nodes.find((n) => n.isIntegrator)?.id ?? null;
  const lastWave = waves[waves.length - 1] ?? [];
  const integratorNodeId =
    explicitIntegrator ?? (lastWave.length === 1 ? lastWave[0] : null);

  return {
    nodes,
    waves,
    integratorNodeId,
  };
}

export type DagNodeRunner = (req: ExecutionRequest) => Promise<ExecutionResult>;

/**
 * IDEA-17: Executes a validated DAG in parallel waves with shared contextId,
 * unified memory handoff between waves, ToS-aware execution origins, and
 * explicit rollback cleanup of created worktrees on failure when abortOnFailure is true.
 */
export async function executeDagPlan(
  store: HubStore,
  cfg: HubConfig,
  opts: {
    objective: string;
    contextId?: string;
    abortOnFailure?: boolean;
    nodes?: DagNodeSpec[];
  },
  runNode: DagNodeRunner,
): Promise<DagRunRecord> {
  const startedAt = Date.now();
  const runId = `dag-${randomUUID().slice(0, 8)}`;
  const contextId = opts.contextId?.trim() || `dag-${runId}`;
  const abortOnFailure = opts.abortOnFailure ?? true;
  const rawNodes = opts.nodes && opts.nodes.length > 0 ? opts.nodes : buildDefaultDagTemplate(opts.objective);
  const plan = validateAndPlanDag(rawNodes);
  const nodeMap = new Map(plan.nodes.map((n) => [n.id, n]));

  store.appendEvent({
    traceId: runId,
    contextId,
    harness: 'ui',
    eventType: 'dag.started',
    severity: 'info',
    message: `Spuštěn hierarchický DAG "${opts.objective.slice(0, 80)}" (${plan.nodes.length} uzlů v ${plan.waves.length} vlnách).`,
    metadata: { runId, waves: plan.waves, abortOnFailure },
  });

  const completedOutputs = new Map<string, string>();
  const createdWorkspaces: WorkspaceHandle[] = [];
  const nodeResults: DagNodeResult[] = [];
  let aborted = false;
  let hadFailure = false;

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
          outputPreview: 'Přeskočeno kvůli selhání předchozí vlny a aktivnímu rollbacku.',
          changedFiles: [],
        });
      }
      continue;
    }

    const isParallelWave = waveIds.length > 1;
    const waveOutcomes = await Promise.all(
      waveIds.map(async (nodeId) => {
        const spec = nodeMap.get(nodeId);
        if (!spec) {
          throw new Error(`Chybějící definice uzlu "${nodeId}".`);
        }

        const depSummaries = spec.dependsOn
          .map((depId) => {
            const out = completedOutputs.get(depId);
            return out ? `[Výstup uzlu ${depId}]:\n${out.slice(0, 600)}` : null;
          })
          .filter(Boolean)
          .join('\n\n');

        const enrichedPrompt = depSummaries
          ? `${spec.prompt}\n\n--- Kontext z předchozích DAG uzlů ---\n${depSummaries}`
          : spec.prompt;

        const validRole = cfg.roleProfiles[spec.role] ? spec.role : cfg.defaults.defaultRole;
        const executionOrigin =
          spec.isIntegrator || spec.id === plan.integratorNodeId
            ? 'dag-integrator'
            : isParallelWave
              ? 'dag-node'
              : 'interactive';

        const nodeStart = Date.now();
        try {
          const res = await runNode({
            traceId: runId,
            contextId,
            role: validRole,
            prompt: enrichedPrompt,
            sourceHarness: 'ui',
            executionOrigin,
            isolate: spec.isolate ?? false,
            requireApproval: spec.requireApproval ?? false,
            sandbox: spec.sandbox,
          });
          if (res.workspace) {
            createdWorkspaces.push(res.workspace);
          }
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
                error: res.text.slice(0, 240),
              },
              fullText: res.text,
            };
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
            },
            fullText: res.text,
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
              error: msg,
            },
            fullText: '',
          };
        }
      }),
    );

    let waveFailed = false;
    for (const outcome of waveOutcomes) {
      nodeResults.push(outcome.result);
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
        message: `DAG ${runId} přerušen po selhání vlny #${waveIndex + 1}; vyčištěno ${createdWorkspaces.length} izolovaných worktree.`,
        metadata: { runId, waveIndex, cleanedWorkspaces: createdWorkspaces.length },
      });
    }
  }

  const status: DagRunRecord['status'] = aborted
    ? 'rolled-back'
    : hadFailure
      ? completedOutputs.size > 0
        ? 'partial-failed'
        : 'failed'
      : 'completed';

  const integratorText = plan.integratorNodeId
    ? completedOutputs.get(plan.integratorNodeId)
    : undefined;
  const synthesizedOutput =
    integratorText ||
    nodeResults
      .filter((r) => r.status === 'completed')
      .map((r) => `## ${r.title} (${r.nodeId})\n${r.outputPreview}`)
      .join('\n\n') ||
    'DAG nebyl dokončen bez chyb.';

  const record: DagRunRecord = {
    id: runId,
    objective: opts.objective,
    contextId,
    status,
    abortOnFailure,
    waves: plan.waves,
    nodeResults,
    synthesizedOutput,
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
    message: `DAG ${runId} dokončen se stavem "${status}" (${record.totalDurationMs} ms).`,
    durationMs: record.totalDurationMs,
    metadata: { runId, status, nodes: nodeResults.length },
  });

  return record;
}
