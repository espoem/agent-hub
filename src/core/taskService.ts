import { randomUUID } from 'node:crypto';
import { HttpError, toErrorMessage } from './errors';
import { buildSelectivePatch, detectWorktreeConflicts } from './patchReview';
import { runTaskWithIsolation } from './runner';
import { applyWorkspacePatch, cleanupWorkspace } from './sandbox';
import type { HubStore } from './store';
import type {
  ExecutionHooks,
  ExecutionRequest,
  ExecutionResult,
  HarnessId,
  HubConfig,
  PendingPatch,
  TaskRecord,
  WorktreeConflict,
} from './types';

export interface DispatchTaskInput {
  taskId?: string;
  role?: string;
  agent?: string;
  prompt: string;
  cwd?: string;
  contextId?: string;
  sourceHarness: HarnessId;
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

  const reqObj: ExecutionRequest = {
    taskId,
    role: roleName,
    agent: input.agent,
    prompt: input.prompt,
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

  const result = await runTaskWithIsolation(cfg, reqObj, hooks, hubStore);
  const nowIso = new Date().toISOString();
  const effectiveRequireApproval = Boolean(
    input.requireApproval ??
      result.policyDecision?.requireApproval ??
      roleCfg?.requireApproval ??
      false,
  );
  const effectiveRole = result.policyDecision?.effectiveRole ?? roleName ?? input.agent ?? null;

  if (result.ok && result.workspace && result.diff && effectiveRequireApproval) {
    const conflicts = detectWorktreeConflicts(
      hubStore.listTasks(40),
      result.changedFiles ?? [],
      taskId,
    );
    const pending: PendingPatch = {
      ...result.workspace,
      diff: result.diff,
      changedFiles: result.changedFiles ?? [],
      req: reqObj,
      gateReport: result.gateReport,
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
      outputText: result.text,
      diffText: result.diff,
      statusText: `Čeká na ruční schválení patche (${pending.changedFiles.length} změněných souborů${conflicts.length ? `, ${conflicts.length} kolizí` : ''}).`,
      pending,
      history: [
        { messageId: randomUUID(), role: 'user', text: input.prompt },
        { messageId: randomUUID(), role: 'agent', text: result.text },
      ],
      updatedAt: nowIso,
    };
    hubStore.saveTask(task);
    return { ok: true, task, result, conflicts };
  }

  if (result.workspace) cleanupWorkspace(result.workspace);
  const task: TaskRecord = {
    id: taskId,
    contextId,
    state: result.ok ? 'completed' : 'failed',
    role: effectiveRole,
    sourceHarness: input.sourceHarness,
    handledBy: result.handledBy ?? null,
    outputText: result.text,
    diffText: result.diff ?? '',
    statusText: result.ok ? 'Dokončeno' : result.text.slice(0, 180),
    pending: null,
    history: [
      { messageId: randomUUID(), role: 'user', text: input.prompt },
      { messageId: randomUUID(), role: 'agent', text: result.text },
    ],
    updatedAt: nowIso,
  };
  hubStore.saveTask(task);
  return { ok: result.ok, task, result, conflicts: [] };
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
    throw new HttpError(404, 'Úkol nečeká na schválení patche.');
  }

  const { action, actorHarness, feedback, selectedHunks } = input;

  if (action === 'approve') {
    let patchToApply = task.pending.diff;
    let selectiveNote = '';
    if (selectedHunks && selectedHunks.length > 0) {
      try {
        const built = buildSelectivePatch(task.pending.diff, selectedHunks);
        patchToApply = built.patchText;
        selectiveNote = ` (selektivně ${built.selectedCount}/${built.totalCount} hunků)`;
      } catch (err) {
        throw new HttpError(400, toErrorMessage(err));
      }
    }

    const applied = applyWorkspacePatch(task.pending.repoDir, patchToApply, task.pending.mode);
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
        message: `Patch schválen pro úkol ${task.id.slice(0, 12)}: ${finalMsg}`,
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
          title: `Schválený patch (${(task.pending?.changedFiles ?? []).join(', ')})`,
          content: `Uživatel schválil a aplikoval izolovaný diff z úkolu "${task.id}"${selectiveNote}.`,
          tags: ['patch', 'approved', task.role ?? 'implementer'],
        });
      }
    });

    return { ok: applied.ok, message: finalMsg, task: updated };
  }

  if (action === 'reject') {
    cleanupWorkspace(task.pending);
    const message = 'Patch zahozen a worktree uklizen.';
    const updated: TaskRecord = {
      ...task,
      state: 'canceled',
      statusText: 'Patch byl zamítnut a worktree uklizen.',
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
        message: `Patch zamítnut pro úkol ${task.id.slice(0, 12)} a izolovaný workspace uklizen.`,
      });
    });

    return { ok: true, message, task: updated };
  }

  // Revise inside preserved isolated workspace
  const revised = await runTaskWithIsolation(
    cfg,
    {
      ...task.pending.req,
      prompt: feedback?.trim() || 'Uprav řešení dle připomínek.',
      existingWorkspace: task.pending,
    },
    hooks,
    hubStore,
  );

  if (revised.canceled) {
    const updated: TaskRecord = {
      ...task,
      state: 'canceled',
      statusText: revised.text,
      updatedAt: new Date().toISOString(),
    };
    hubStore.saveTask(updated);
    return { ok: false, canceled: true, message: revised.text, task: updated };
  }

  if (!revised.ok) {
    const updated: TaskRecord = {
      ...task,
      state: 'failed',
      outputText: revised.text,
      statusText: revised.text,
      updatedAt: new Date().toISOString(),
    };
    hubStore.saveTask(updated);
    return { ok: false, message: revised.text, task: updated };
  }

  const nextFiles = revised.changedFiles?.length ? revised.changedFiles : task.pending.changedFiles;
  const conflicts = detectWorktreeConflicts(hubStore.listTasks(40), nextFiles, task.id);
  const nextPending: PendingPatch = {
    ...task.pending,
    diff: revised.diff || task.pending.diff,
    changedFiles: nextFiles,
    gateReport: revised.gateReport ?? task.pending.gateReport,
    conflicts,
  };

  const statusText = 'Revize dokončena — zkontroluj upravený diff.';
  const updated: TaskRecord = {
    ...task,
    state: 'input-required',
    outputText: revised.text,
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
      message: `Revize patche dokončena pro úkol ${task.id.slice(0, 12)}.`,
      metadata: { changedFiles: nextPending.changedFiles, conflicts: conflicts.length },
    });
  });

  return { ok: true, message: statusText, task: updated };
}
