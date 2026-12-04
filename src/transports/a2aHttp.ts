import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { LRUCache } from 'lru-cache';
import { toErrorMessage } from '../core/errors';
import { runTaskWithIsolation } from '../core/runner';
import { cleanupWorkspace } from '../core/sandbox';
import { loadConfig, store } from '../core/store';
import { reviewPendingTaskPatch } from '../core/taskService';
import type { HubConfig, PendingPatch, ProgressEvent, TaskRecord, TaskState } from '../core/types';

const SSE_HEARTBEAT_MS = 15_000;
const TERMINAL_STATES = new Set<TaskState>(['completed', 'failed', 'canceled']);
const APPROVE_RE = /^(approve|apply|ok|ano|yes)\b/i;
const REJECT_RE = /^(reject|discard|cancel|ne|no)\b/i;

const V1_STATE: Record<TaskState, string> = {
  submitted: 'TASK_STATE_SUBMITTED',
  working: 'TASK_STATE_WORKING',
  'input-required': 'TASK_STATE_INPUT_REQUIRED',
  completed: 'TASK_STATE_COMPLETED',
  failed: 'TASK_STATE_FAILED',
  canceled: 'TASK_STATE_CANCELED',
};

interface SseSubscriber {
  res: Response;
  isV1: boolean;
  jsonRpcId?: unknown;
  close: () => void;
}

interface ActiveTaskRecord extends TaskRecord {
  artifactId: string;
  diffArtifactId: string;
  artifactName: string;
  statusMessageId: string;
  streamedChunks: number;
  controller: AbortController;
  subscribers: Set<SseSubscriber>;
}

// Bounded process-local registry for active SSE streams & AbortControllers (cannot be serialized to SQLite)
const activeTasks = new LRUCache<string, ActiveTaskRecord>({
  max: 500,
  ttl: 60 * 60 * 1000,
  dispose: (record) => {
    for (const sub of record.subscribers) sub.close();
  },
});

function getOrLoadTask(id: string): ActiveTaskRecord | null {
  const existing = activeTasks.get(id);
  if (existing) return existing;
  const stored = store.getTask(id);
  if (!stored) return null;
  const hydrated: ActiveTaskRecord = {
    ...stored,
    artifactId: randomUUID(),
    diffArtifactId: randomUUID(),
    artifactName: stored.handledBy ? `Output (${stored.handledBy})` : 'Output',
    statusMessageId: randomUUID(),
    streamedChunks: 0,
    controller: new AbortController(),
    subscribers: new Set(),
  };
  activeTasks.set(id, hydrated);
  return hydrated;
}

export function buildAgentCard(cfgDoc: HubConfig, baseUrl: string) {
  const skills = Object.entries(cfgDoc.roleProfiles).map(([id, r]) => ({
    id,
    name: `Role: ${id} (${r.strategy ?? 'fallback'})`,
    description: r.description,
    tags: ['role', id, r.strategy ?? 'fallback', ...(r.isolate ? ['isolated-write', 'human-in-the-loop'] : [])],
    examples: [`@${id} Analyzuj kód a navrhni řešení.`],
    inputModes: ['text/plain', 'application/json'],
    outputModes: ['text/plain', 'application/json'],
  }));

  skills.push({
    id: 'hub-status',
    name: 'Hub Status & Telemetry',
    description: 'SQLite telemetrie, kvóty, jednotný log a circuit breakery (@status).',
    tags: ['status', 'sqlite', 'quota'],
    examples: ['@status'],
    inputModes: ['text/plain'],
    outputModes: ['text/plain'],
  });

  const card: Record<string, unknown> = {
    name: 'Local Agent Hub',
    description:
      'Multi-harness koordinátor agentů (fallback/race/council, izolovaný worktree + sandbox, SQLite WAL paměť a jednotný log, INPUT_REQUIRED).',
    version: '2.0.0',
    supportedInterfaces: [
      { url: `${baseUrl}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      { url: baseUrl, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' },
    ],
    url: `${baseUrl}/a2a`,
    protocolVersion: '0.3.0',
    capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills,
  };

  if (process.env.AGENT_HUB_TOKEN) {
    card.securitySchemes = { bearerAuth: { type: 'http', scheme: 'bearer' } };
    card.securityRequirements = [{ bearerAuth: [] }];
  }
  return card;
}

export function verifyBearerToken(req: Request): boolean {
  const expected = process.env.AGENT_HUB_TOKEN || '';
  if (!expected) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return false;
  const a = Buffer.from(h.slice(7), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractA2aPayload(params: Record<string, unknown>, cfgDoc: HubConfig) {
  const msg = (params?.message as Record<string, unknown>) ?? {};
  const parts = Array.isArray(msg.parts) ? (msg.parts as Array<Record<string, unknown>>) : [];
  const meta = {
    ...(msg.metadata as Record<string, unknown> | undefined),
    ...(params?.metadata as Record<string, unknown> | undefined),
  };
  const texts: string[] = [];
  let structured: Record<string, unknown> = {};

  for (const p of parts) {
    if (typeof p?.text === 'string') texts.push(p.text);
    else if (p?.data && typeof p.data === 'object') {
      structured = { ...structured, ...(p.data as Record<string, unknown>) };
    }
  }

  let prompt = (typeof structured.prompt === 'string' ? structured.prompt : texts.join('\n')).trim();
  let role = String(structured.role || meta.role || meta.skillId || '');
  let agent = String(structured.agent || meta.agent || '');
  const cwd = (structured.cwd || meta.cwd) as string | undefined;
  const isolate = (structured.isolate ?? meta.isolate) as boolean | undefined;
  const requireApproval = (structured.requireApproval ?? meta.requireApproval) as boolean | undefined;
  const exclude_agents = (structured.exclude_agents || meta.exclude_agents) as string[] | undefined;
  const force = Boolean(structured.force ?? meta.force ?? false);

  if (!role && !agent && prompt) {
    const m = prompt.match(/^[@/]([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
    if (m) {
      const token = m[1];
      const rest = (m[2] ?? '').trim();
      if (token === 'status' || token === 'hub-status') {
        return { kind: 'status' as const, reset: rest || undefined, prompt };
      }
      if (cfgDoc.roleProfiles[token]) {
        role = token;
        prompt = rest;
      } else if (cfgDoc.backends[token]) {
        agent = token;
        prompt = rest;
      }
    }
  }
  if (!role && !agent) role = cfgDoc.defaults.defaultRole;
  return {
    kind: agent ? ('agent' as const) : ('role' as const),
    role,
    agent,
    prompt,
    cwd,
    isolate,
    requireApproval,
    exclude_agents,
    force,
  };
}

function formatA2aMsg(record: TaskRecord, isV1: boolean, msg: { messageId: string; role: string; text: string }) {
  return {
    messageId: msg.messageId,
    role: isV1 ? (msg.role === 'user' ? 'ROLE_USER' : 'ROLE_AGENT') : msg.role,
    contextId: record.contextId,
    taskId: record.id,
    parts: isV1 ? [{ text: msg.text }] : [{ kind: 'text', text: msg.text }],
  };
}

function buildArtifact(id: string, name: string, text: string, isV1: boolean) {
  return { artifactId: id, name, parts: isV1 ? [{ text }] : [{ kind: 'text', text }] };
}

function serializeTask(record: ActiveTaskRecord, isV1: boolean, historyLength?: number) {
  const hist = record.history ?? [];
  const sliced =
    typeof historyLength === 'number' && historyLength >= 0
      ? historyLength === 0
        ? []
        : hist.slice(-historyLength)
      : hist;

  const artifacts = [];
  if (record.outputText) {
    artifacts.push(buildArtifact(record.artifactId, record.artifactName || 'Output', record.outputText, isV1));
  }
  if (record.diffText) {
    artifacts.push(buildArtifact(record.diffArtifactId, 'Proposed Patch (git diff)', record.diffText, isV1));
  }

  const statusObj = {
    state: isV1 ? V1_STATE[record.state] : record.state,
    timestamp: record.updatedAt,
    ...(record.statusText
      ? {
          message: formatA2aMsg(record, isV1, {
            messageId: record.statusMessageId,
            role: 'agent',
            text: record.statusText,
          }),
        }
      : {}),
  };

  const base = {
    id: record.id,
    contextId: record.contextId,
    status: statusObj,
    artifacts,
    history: sliced.map((m) => formatA2aMsg(record, isV1, m)),
    metadata: {
      ...(record.role ? { role: record.role } : {}),
      ...(record.handledBy ? { handledBy: record.handledBy } : {}),
      ...(record.pending ? { awaitingApproval: true, changedFiles: record.pending.changedFiles } : {}),
    },
  };
  return isV1 ? base : { ...base, kind: 'task' };
}

function formatSsePayload(record: ActiveTaskRecord, evt: Record<string, unknown>, isV1: boolean) {
  if (evt.type === 'task') {
    const t = serializeTask(record, isV1, evt.historyLength as number | undefined);
    return isV1 ? { task: t } : t;
  }
  if (evt.type === 'artifact' || evt.type === 'artifact-chunk') {
    const artifact = buildArtifact(
      String(evt.artifactId || record.artifactId),
      String(evt.artifactName || record.artifactName || 'Output'),
      String(evt.text ?? record.outputText),
      isV1,
    );
    const body = {
      taskId: record.id,
      contextId: record.contextId,
      artifact,
      append: evt.type === 'artifact-chunk' ? Boolean(evt.append) : false,
      lastChunk: evt.type === 'artifact-chunk' ? Boolean(evt.lastChunk) : true,
      ...(evt.metadata ? { metadata: evt.metadata } : {}),
    };
    return isV1 ? { artifactUpdate: body } : { kind: 'artifact-update', ...body };
  }
  const state = evt.state as TaskState;
  const statusObj = {
    state: isV1 ? V1_STATE[state] : state,
    timestamp: evt.timestamp,
    ...(evt.text
      ? {
          message: formatA2aMsg(record, isV1, {
            messageId: String(evt.messageId),
            role: 'agent',
            text: String(evt.text),
          }),
        }
      : {}),
  };
  if (isV1) {
    return {
      statusUpdate: {
        taskId: record.id,
        contextId: record.contextId,
        status: statusObj,
        ...(evt.metadata ? { metadata: evt.metadata } : {}),
      },
    };
  }
  return {
    kind: 'status-update',
    taskId: record.id,
    contextId: record.contextId,
    status: statusObj,
    final: Boolean(evt.final),
    ...(evt.metadata ? { metadata: evt.metadata } : {}),
  };
}

function broadcast(record: ActiveTaskRecord, evt: Record<string, unknown>) {
  for (const sub of record.subscribers) {
    if (sub.res.destroyed || sub.res.writableEnded) continue;
    const payload = formatSsePayload(record, evt, sub.isV1);
    const frame =
      sub.jsonRpcId !== undefined ? { jsonrpc: '2.0', id: sub.jsonRpcId, result: payload } : payload;
    try {
      sub.res.write(`data: ${JSON.stringify(frame)}\n\n`);
    } catch {
      sub.close();
    }
  }
}

function closeSubscribers(record: ActiveTaskRecord) {
  for (const sub of record.subscribers) sub.close();
}

function attachSse(
  req: Request,
  res: Response,
  record: ActiveTaskRecord,
  opts: { isV1: boolean; jsonRpcId?: unknown; historyLength?: number },
) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let closed = false;
  const hb = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
  }, SSE_HEARTBEAT_MS);

  const sub: SseSubscriber = {
    res,
    isV1: opts.isV1,
    jsonRpcId: opts.jsonRpcId,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(hb);
      record.subscribers.delete(sub);
      if (!res.destroyed && !res.writableEnded) res.end();
    },
  };

  req.on('close', () => {
    if (closed) return;
    closed = true;
    clearInterval(hb);
    record.subscribers.delete(sub);
  });

  record.subscribers.add(sub);
  const initPayload = formatSsePayload(record, { type: 'task', historyLength: opts.historyLength }, opts.isV1);
  const frame =
    opts.jsonRpcId !== undefined ? { jsonrpc: '2.0', id: opts.jsonRpcId, result: initPayload } : initPayload;
  res.write(`data: ${JSON.stringify(frame)}\n\n`);

  if (TERMINAL_STATES.has(record.state) || record.state === 'input-required') sub.close();
  return sub;
}

function emitChunk(record: ActiveTaskRecord, text: string, meta: { agent?: string; model?: string } = {}) {
  if (!text || TERMINAL_STATES.has(record.state)) return;
  const isFirst = record.streamedChunks === 0;
  const handledBy = meta.model ? `${meta.agent} (${meta.model})` : meta.agent || record.handledBy;
  if (handledBy) {
    record.handledBy = handledBy;
    record.artifactName = `Output (${handledBy})`;
  }
  record.outputText += text;
  record.streamedChunks += 1;
  record.updatedAt = new Date().toISOString();

  broadcast(record, {
    type: 'artifact-chunk',
    text,
    append: !isFirst,
    lastChunk: false,
    metadata: handledBy ? { handledBy } : undefined,
  });
}

function emitProgress(record: ActiveTaskRecord, evt: ProgressEvent) {
  if (TERMINAL_STATES.has(record.state)) return;
  if ((evt.phase === 'model_failed' || evt.phase === 'agent_failed') && record.streamedChunks > 0) {
    record.outputText = '';
    record.streamedChunks = 0;
  }
  const nowIso = new Date().toISOString();
  const msgId = randomUUID();
  const { message, ...meta } = evt;
  record.updatedAt = nowIso;
  record.statusText = message || '';
  record.statusMessageId = msgId;

  broadcast(record, {
    type: 'status',
    state: 'working',
    timestamp: nowIso,
    messageId: msgId,
    text: message || '',
    metadata: meta,
    final: false,
  });
}

function settleTask(
  record: ActiveTaskRecord,
  nextState: TaskState,
  opts: {
    outputText?: string;
    diffText?: string;
    statusText?: string;
    handledBy?: string | null;
    pending?: PendingPatch | null;
  } = {},
) {
  const nowIso = new Date().toISOString();
  const msgId = randomUUID();
  record.state = nextState;
  record.updatedAt = nowIso;
  record.statusMessageId = msgId;
  record.pending = opts.pending ?? null;
  if (opts.handledBy) {
    record.handledBy = opts.handledBy;
    record.artifactName = `Output (${opts.handledBy})`;
  }

  if (record.streamedChunks > 0) {
    if (nextState === 'completed' || nextState === 'input-required') {
      record.history.push({ messageId: randomUUID(), role: 'agent', text: record.outputText });
      broadcast(record, {
        type: 'artifact-chunk',
        text: '',
        append: true,
        lastChunk: true,
        metadata: opts.handledBy ? { handledBy: opts.handledBy } : undefined,
      });
    } else {
      record.outputText = '';
    }
  } else if (opts.outputText) {
    record.outputText = opts.outputText;
    record.history.push({ messageId: randomUUID(), role: 'agent', text: opts.outputText });
    broadcast(record, { type: 'artifact', text: opts.outputText });
  }

  if (opts.diffText) {
    record.diffText = opts.diffText;
    broadcast(record, {
      type: 'artifact',
      artifactId: record.diffArtifactId,
      artifactName: 'Proposed Patch (git diff)',
      text: opts.diffText,
    });
  }

  record.statusText = opts.statusText ?? '';
  store.saveTask(record);

  broadcast(record, {
    type: 'status',
    state: nextState,
    timestamp: nowIso,
    messageId: msgId,
    text: record.statusText,
    metadata: opts.pending
      ? { awaitingApproval: true, changedFiles: opts.pending.changedFiles }
      : opts.handledBy
        ? { handledBy: opts.handledBy }
        : undefined,
    final: true,
  });
  closeSubscribers(record);
}

function prepareA2aTask(params: Record<string, unknown>, cfgDoc: HubConfig) {
  const msg = (params?.message as Record<string, unknown>) ?? {};
  const existingId = String(msg.taskId || params?.id || '');
  let paused = existingId ? getOrLoadTask(existingId) : null;
  if (!paused && typeof msg.contextId === 'string') {
    const found = store.findPausedTaskByContext(msg.contextId);
    if (found) paused = getOrLoadTask(found.id);
  }

  if (paused && paused.state === 'input-required' && paused.pending) {
    const parts = Array.isArray(msg.parts) ? (msg.parts as Array<{ text?: string }>) : [];
    const text = parts.map((p) => p?.text ?? '').join('\n').trim();
    paused.state = 'working';
    paused.streamedChunks = 0;
    paused.outputText = '';
    paused.controller = new AbortController();
    paused.history.push({ messageId: String(msg.messageId || randomUUID()), role: 'user', text });
    paused.updatedAt = new Date().toISOString();
    return { kind: 'resume' as const, record: paused, resumeInput: text };
  }

  const payload = extractA2aPayload(params, cfgDoc);
  if (payload.kind !== 'status' && !payload.prompt) {
    throw Object.assign(new Error('Zpráva neobsahuje textový prompt.'), {
      rpcCode: -32602,
      httpStatus: 400,
    });
  }

  const record: ActiveTaskRecord = {
    id: randomUUID(),
    contextId: String(msg.contextId || randomUUID()),
    state: 'working',
    role: payload.kind === 'status' ? 'status' : payload.role || payload.agent || 'status',
    sourceHarness: 'a2a',
    handledBy: null,
    artifactId: randomUUID(),
    diffArtifactId: randomUUID(),
    artifactName: 'Output',
    statusMessageId: randomUUID(),
    outputText: '',
    diffText: '',
    statusText: '',
    streamedChunks: 0,
    pending: null,
    updatedAt: new Date().toISOString(),
    controller: new AbortController(),
    subscribers: new Set(),
    history: [
      {
        messageId: String(msg.messageId || randomUUID()),
        role: 'user',
        text: payload.prompt || '@status',
      },
    ],
  };
  activeTasks.set(record.id, record);
  store.saveTask(record);
  return { kind: 'new' as const, record, payload };
}

function executeA2aTurn(
  record: ActiveTaskRecord,
  prep: ReturnType<typeof prepareA2aTask>,
  cfgDoc: HubConfig,
) {
  const hooks = {
    signal: record.controller.signal,
    onProgress: (evt: ProgressEvent) => emitProgress(record, evt),
    onChunk: (chunk: string, meta?: { agent?: string; model?: string }) => emitChunk(record, chunk, meta),
  };

  return (async () => {
    try {
      if (prep.kind === 'resume' && record.pending) {
        const action: 'approve' | 'reject' | 'revise' = APPROVE_RE.test(prep.resumeInput)
          ? 'approve'
          : REJECT_RE.test(prep.resumeInput)
            ? 'reject'
            : 'revise';
        const outcome = await reviewPendingTaskPatch(
          store,
          cfgDoc,
          record.id,
          {
            action,
            actorHarness: 'a2a',
            feedback: action === 'revise' ? prep.resumeInput : undefined,
          },
          hooks,
        );
        settleTask(record, outcome.task.state, {
          outputText: action === 'approve' ? outcome.message : outcome.task.outputText,
          diffText: outcome.task.diffText,
          statusText:
            action === 'revise' && outcome.ok
              ? "Revize hotová. Odpověz 'approve' pro aplikaci diffu, 'reject' pro zahození, nebo napiš další připomínku."
              : outcome.task.statusText,
          handledBy: outcome.task.handledBy,
          pending: outcome.task.pending,
        });
        return;
      }

      if (prep.kind !== 'new') {
        settleTask(record, 'failed', { statusText: 'Chybí A2A payload.' });
        return;
      }
      const payload = prep.payload;
      if (payload.kind === 'status') {
        const resetMsg = payload.reset ? `${store.resetBreaker(payload.reset)}\n\n` : '';
        settleTask(record, 'completed', {
          outputText: resetMsg + store.formatStatus(cfgDoc),
          handledBy: 'local-agent-hub',
        });
        return;
      }

      const roleCfg = payload.role ? cfgDoc.roleProfiles[payload.role] : null;
      const requireApproval = Boolean(payload.requireApproval ?? roleCfg?.requireApproval ?? false);
      const reqObj = {
        taskId: record.id,
        role: payload.role,
        agent: payload.agent,
        prompt: payload.prompt,
        cwd: payload.cwd,
        contextId: record.contextId,
        sourceHarness: 'a2a' as const,
        isolate: payload.isolate,
        requireApproval,
        force: payload.force,
        exclude_agents: payload.exclude_agents,
      };

      const res = await runTaskWithIsolation(cfgDoc, reqObj, hooks);
      if (res.canceled) {
        if (res.workspace) cleanupWorkspace(res.workspace);
        settleTask(record, 'canceled', { statusText: res.text });
        return;
      }
      if (!res.ok) {
        if (res.workspace) cleanupWorkspace(res.workspace);
        settleTask(record, 'failed', { statusText: res.text });
        return;
      }

      if (res.workspace && res.diff && requireApproval) {
        const pending: PendingPatch = {
          ...res.workspace,
          diff: res.diff,
          changedFiles: res.changedFiles ?? [],
          req: reqObj,
        };
        settleTask(record, 'input-required', {
          outputText: res.text,
          diffText: res.diff,
          handledBy: res.handledBy,
          pending,
          statusText: `Změněné soubory (${pending.changedFiles.length}): zkontroluj diff. Odpověz 'approve', 'reject', nebo připomínku k revizi.`,
        });
        return;
      }

      if (res.workspace) cleanupWorkspace(res.workspace);
      settleTask(record, 'completed', {
        outputText: res.text,
        diffText: res.diff,
        handledBy: res.handledBy,
      });
    } catch (err) {
      settleTask(record, record.controller.signal.aborted ? 'canceled' : 'failed', {
        statusText: toErrorMessage(err),
      });
    }
  })();
}

export function mountA2aRoutes(app: Express, baseUrl: string): void {
  const normalizedBase = baseUrl.replace(/\/+$/, '');

  app.get(['/.well-known/agent-card.json', '/.well-known/agent.json'], (_req, res) => {
    res.json(buildAgentCard(loadConfig(), normalizedBase));
  });

  app.post('/message\\:send', async (req, res) => {
    if (!verifyBearerToken(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="local-agent-hub"');
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const cfgDoc = loadConfig();
      const prep = prepareA2aTask(req.body ?? {}, cfgDoc);
      const runP = executeA2aTurn(prep.record, prep, cfgDoc);
      const cfg = (req.body?.configuration as Record<string, unknown>) ?? {};
      if (!(cfg.returnImmediately === true || cfg.blocking === false)) await runP;
      res
        .status(200)
        .type('application/a2a+json')
        .json({ task: serializeTask(prep.record, true, cfg.historyLength as number | undefined) });
    } catch (err) {
      const status =
        typeof err === 'object' && err !== null && 'httpStatus' in err && typeof err.httpStatus === 'number'
          ? err.httpStatus
          : 500;
      res.status(status).json({ error: toErrorMessage(err) });
    }
  });

  app.post('/message\\:stream', (req, res) => {
    if (!verifyBearerToken(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="local-agent-hub"');
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const cfgDoc = loadConfig();
      const prep = prepareA2aTask(req.body ?? {}, cfgDoc);
      attachSse(req, res, prep.record, {
        isV1: true,
        historyLength: req.body?.configuration?.historyLength,
      });
      void executeA2aTurn(prep.record, prep, cfgDoc);
    } catch (err) {
      const status =
        typeof err === 'object' && err !== null && 'httpStatus' in err && typeof err.httpStatus === 'number'
          ? err.httpStatus
          : 500;
      res.status(status).json({ error: toErrorMessage(err) });
    }
  });

  app.get('/a2a/tasks', (req, res) => {
    if (!verifyBearerToken(req)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const list = store.listTasks(30).map((t) =>
      serializeTask(
        {
          ...t,
          artifactId: t.id,
          diffArtifactId: `${t.id}-diff`,
          artifactName: t.handledBy ? `Output (${t.handledBy})` : 'Output',
          statusMessageId: t.id,
          streamedChunks: 0,
          controller: new AbortController(),
          subscribers: new Set(),
        },
        true,
        0,
      ),
    );
    res.type('application/a2a+json').json({ tasks: list });
  });

  app.post(['/a2a', '/a2a/jsonrpc'], async (req, res) => {
    if (!verifyBearerToken(req)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const rpc = req.body as { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
    if (rpc?.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      res.status(400).json({
        jsonrpc: '2.0',
        id: rpc?.id ?? null,
        error: { code: -32600, message: 'Neplatný JSON-RPC 2.0.' },
      });
      return;
    }

    const isV1 = /^[A-Z]/.test(rpc.method) || String(req.headers['a2a-version'] || '').startsWith('1.');
    const cfgDoc = loadConfig();

    try {
      if (rpc.method === 'SendStreamingMessage' || rpc.method === 'message/stream') {
        const prep = prepareA2aTask(rpc.params ?? {}, cfgDoc);
        attachSse(req, res, prep.record, {
          isV1,
          jsonRpcId: rpc.id ?? null,
          historyLength: (rpc.params?.configuration as Record<string, unknown> | undefined)
            ?.historyLength as number | undefined,
        });
        void executeA2aTurn(prep.record, prep, cfgDoc);
        return;
      }

      if (rpc.method === 'SubscribeToTask' || rpc.method === 'tasks/resubscribe') {
        const record = getOrLoadTask(String(rpc.params?.id ?? ''));
        if (!record) throw Object.assign(new Error('Task nenalezen.'), { rpcCode: -32001 });
        attachSse(req, res, record, { isV1, jsonRpcId: rpc.id ?? null });
        return;
      }

      let result: unknown;
      switch (rpc.method) {
        case 'SendMessage':
        case 'message/send': {
          const prep = prepareA2aTask(rpc.params ?? {}, cfgDoc);
          const runP = executeA2aTurn(prep.record, prep, cfgDoc);
          const cfg = (rpc.params?.configuration as Record<string, unknown>) ?? {};
          if (!(cfg.returnImmediately === true || cfg.blocking === false)) await runP;
          const s = serializeTask(prep.record, isV1, cfg.historyLength as number | undefined);
          result = isV1 ? { task: s } : s;
          break;
        }
        case 'GetTask':
        case 'tasks/get': {
          const record = getOrLoadTask(String(rpc.params?.id ?? ''));
          if (!record) throw Object.assign(new Error('Task nenalezen.'), { rpcCode: -32001 });
          result = serializeTask(record, isV1, rpc.params?.historyLength as number | undefined);
          break;
        }
        case 'CancelTask':
        case 'tasks/cancel': {
          const record = getOrLoadTask(String(rpc.params?.id ?? ''));
          if (!record) throw Object.assign(new Error('Task nenalezen.'), { rpcCode: -32001 });
          record.controller.abort();
          if (record.pending) cleanupWorkspace(record.pending);
          settleTask(record, 'canceled', { statusText: 'Zrušeno klientem.', pending: null });
          result = serializeTask(record, isV1);
          break;
        }
        case 'ListTasks': {
          result = { tasks: store.listTasks(30) };
          break;
        }
        default:
          res.json({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            error: { code: -32601, message: `Nepodporovaná metoda: ${rpc.method}` },
          });
          return;
      }
      res.json({ jsonrpc: '2.0', id: rpc.id ?? null, result });
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'rpcCode' in err && typeof err.rpcCode === 'number'
          ? err.rpcCode
          : -32603;
      res.json({
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        error: { code, message: toErrorMessage(err) },
      });
    }
  });
}
