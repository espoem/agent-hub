import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { toErrorMessage } from '../core/errors';
import { runTaskWithIsolation } from '../core/runner';
import { applyWorkspacePatch, cleanupWorkspace, confinePath } from '../core/sandbox';
import { loadConfig, store } from '../core/store';
import type { HubConfig, TaskRecord } from '../core/types';

interface AcpSession {
  sessionId: string;
  cwd: string;
  modeId: string;
  activeController: AbortController | null;
}

export interface AcpStdioOptions {
  /** When provided, ACP acts as a thin bridge forwarding execution & reviews to the single central HTTP daemon. */
  daemonUrl?: string;
  token?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
}

interface DaemonOverviewSubset {
  defaults?: { defaultRole?: string };
  roleProfiles?: Record<string, { strategy?: string; description?: string; isolate?: boolean }>;
  backends?: Array<{
    id: string;
    breaker?: { status?: string; remainingSec?: number };
    quotaStatus?: { used?: number; max?: number; windowMinutes?: number };
  }>;
  harnessQueue?: Array<{
    harness: string;
    activeCount: number;
    maxConcurrent: number;
    queuedCount: number;
  }>;
}

interface DaemonDispatchResponse {
  ok: boolean;
  task: TaskRecord;
  error?: string;
}

interface DaemonReviewResponse {
  ok: boolean;
  message?: string;
  error?: string;
}

async function daemonFetchJson<T>(
  daemonUrl: string,
  route: string,
  opts: {
    method?: string;
    body?: unknown;
    token?: string;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<T> {
  const url = `${daemonUrl.replace(/\/+$/, '')}${route}`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const token = (opts.token ?? process.env.AGENT_HUB_TOKEN ?? '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(url, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });

  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status} z centrálního Agent Hub daemona (${route}).`);
  }
  return data;
}

function formatDaemonStatusSummary(overview: DaemonOverviewSubset, daemonUrl: string): string {
  const lines = [`Agent Hub (centrální singleton daemon: ${daemonUrl})`];
  for (const agent of overview.backends ?? []) {
    const br = agent.breaker?.status ?? 'closed';
    const quota = agent.quotaStatus?.max
      ? `${agent.quotaStatus.used ?? 0}/${agent.quotaStatus.max} (${agent.quotaStatus.windowMinutes ?? 0}m)`
      : 'bez limitu';
    lines.push(`- ${agent.id}: breaker=${br}, kvóta=${quota}`);
  }
  if (overview.harnessQueue && overview.harnessQueue.length > 0) {
    lines.push('FIFO fronty:');
    for (const lane of overview.harnessQueue) {
      lines.push(
        `  - ${lane.harness}: aktivní ${lane.activeCount}/${lane.maxConcurrent}, ve frontě ${lane.queuedCount}`,
      );
    }
  }
  return lines.join('\n');
}

export function startAcpStdio(options: AcpStdioOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const daemonUrl = options.daemonUrl?.trim() ? options.daemonUrl.replace(/\/+$/, '') : null;

  const sessions = new Map<string, AcpSession>();
  const pendingClientRequests = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  let nextClientReqId = 1;

  function sendLine(msg: unknown): void {
    output.write(`${JSON.stringify(msg)}\n`);
  }

  function sendNotification(method: string, params: Record<string, unknown>): void {
    sendLine({ jsonrpc: '2.0', method, params });
  }

  function requestClient(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = `hub-${nextClientReqId++}`;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    pendingClientRequests.set(id, { resolve, reject });
    sendLine({ jsonrpc: '2.0', id, method, params });
    return promise;
  }

  function buildModesFromMap(
    roles: Record<string, { strategy?: string; description?: string }>,
    currentModeId: string,
  ) {
    return {
      currentModeId,
      availableModes: Object.entries(roles).map(([id, r]) => ({
        id,
        name: `${id} (${r.strategy ?? 'fallback'})`,
        description: r.description ?? '',
      })),
    };
  }

  async function loadRolesAndDefault(): Promise<{
    defaultRole: string;
    roles: Record<string, { strategy?: string; description?: string; isolate?: boolean }>;
    localCfg: HubConfig | null;
  }> {
    if (daemonUrl) {
      const overview = await daemonFetchJson<DaemonOverviewSubset>(daemonUrl, '/api/overview', {
        token: options.token,
        fetchImpl: options.fetchImpl,
      });
      const roles = overview.roleProfiles ?? {};
      const defaultRole = overview.defaults?.defaultRole ?? Object.keys(roles)[0] ?? 'scout';
      return { defaultRole, roles, localCfg: null };
    }
    const localCfg = loadConfig();
    return { defaultRole: localCfg.defaults.defaultRole, roles: localCfg.roleProfiles, localCfg };
  }

  const rl = createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  return new Promise<void>((resolveClosed) => {
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.id !== undefined && msg.method === undefined) {
        const waiter = pendingClientRequests.get(String(msg.id));
        if (waiter) {
          pendingClientRequests.delete(String(msg.id));
          const errObj = msg.error as { message?: string } | undefined;
          if (errObj) waiter.reject(new Error(errObj.message || 'Client error'));
          else waiter.resolve(msg.result);
        }
        return;
      }

      const params = (msg.params as Record<string, unknown>) ?? {};

      if (msg.method === 'session/cancel') {
        const s = sessions.get(String(params.sessionId ?? ''));
        s?.activeController?.abort();
        return;
      }
      if (msg.id === undefined || msg.id === null) return;

      const handleTask = (async () => {
        try {
          if (msg.method === 'initialize') {
            sendLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: params.protocolVersion ?? 1,
                agentInfo: {
                  name: 'local-agent-hub',
                  title: daemonUrl ? 'Local Agent Hub (Daemon Bridge)' : 'Local Agent Hub',
                  version: '2.0.0',
                },
                agentCapabilities: { loadSession: true },
              },
            });
            return;
          }

          if (msg.method === 'authenticate') {
            sendLine({ jsonrpc: '2.0', id: msg.id, result: {} });
            return;
          }

          const { defaultRole, roles, localCfg } = await loadRolesAndDefault();

          if (msg.method === 'session/new') {
            const sessionId = `acp_${randomUUID()}`;
            const safeCwd = params.cwd
              ? confinePath(String(params.cwd), process.cwd())
              : process.cwd();
            sessions.set(sessionId, {
              sessionId,
              cwd: safeCwd,
              modeId: defaultRole,
              activeController: null,
            });
            sendLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId, modes: buildModesFromMap(roles, defaultRole) },
            });
            return;
          }

          if (msg.method === 'session/load') {
            const sessionId = String(params.sessionId || `acp_${randomUUID()}`);
            const safeCwd = params.cwd
              ? confinePath(String(params.cwd), process.cwd())
              : process.cwd();
            sessions.set(sessionId, {
              sessionId,
              cwd: safeCwd,
              modeId: defaultRole,
              activeController: null,
            });
            sendLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { modes: buildModesFromMap(roles, defaultRole) },
            });
            return;
          }

          if (msg.method === 'session/set_mode') {
            const s = sessions.get(String(params.sessionId ?? ''));
            const modeId = String(params.modeId ?? '');
            if (!s || !roles[modeId]) {
              sendLine({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: 'Neplatná session nebo režim (role).' },
              });
              return;
            }
            s.modeId = modeId;
            sendNotification('session/update', {
              sessionId: s.sessionId,
              update: { sessionUpdate: 'current_mode_update', currentModeId: s.modeId },
            });
            sendLine({ jsonrpc: '2.0', id: msg.id, result: {} });
            return;
          }

          if (msg.method === 'session/prompt') {
            const s = sessions.get(String(params.sessionId ?? ''));
            if (!s) {
              sendLine({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: 'Neznámá sessionId.' },
              });
              return;
            }

            const blocks = Array.isArray(params.prompt)
              ? (params.prompt as Array<{ type?: string; text?: string }>)
              : [];
            let promptText = blocks
              .filter((b) => b?.type === 'text')
              .map((b) => b.text ?? '')
              .join('\n')
              .trim();

            let role = s.modeId;
            const prefix = promptText.match(/^[@/]([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
            if (prefix) {
              if (prefix[1] === 'status') {
                const statusText = daemonUrl
                  ? formatDaemonStatusSummary(
                      await daemonFetchJson<DaemonOverviewSubset>(daemonUrl, '/api/overview', {
                        token: options.token,
                        fetchImpl: options.fetchImpl,
                      }),
                      daemonUrl,
                    )
                  : store.formatStatus(localCfg ?? loadConfig());
                sendNotification('session/update', {
                  sessionId: s.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: statusText },
                  },
                });
                sendLine({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
                return;
              }
              if (roles[prefix[1]]) {
                role = prefix[1];
                promptText = (prefix[2] ?? '').trim();
              }
            }

            if (s.activeController && !s.activeController.signal.aborted) {
              s.activeController.abort();
            }
            const ctrl = new AbortController();
            s.activeController = ctrl;

            // --- Thin Daemon Bridge Path (default: shares single FIFO queue, WarmPool & Web UI) ---
            if (daemonUrl) {
              sendNotification('session/update', {
                sessionId: s.sessionId,
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: {
                    type: 'text',
                    text: `Předávám úkol (role: ${role}) centrálnímu Agent Hub daemonu (${daemonUrl})...\n`,
                  },
                },
              });

              try {
                const dispatched = await daemonFetchJson<DaemonDispatchResponse>(
                  daemonUrl,
                  '/api/tasks/dispatch',
                  {
                    method: 'POST',
                    body: {
                      role,
                      prompt: promptText,
                      contextId: s.sessionId,
                      sourceHarness: 'acp',
                      cwd: s.cwd,
                      requireApproval: Boolean(roles[role]?.isolate),
                    },
                    token: options.token,
                    signal: ctrl.signal,
                    fetchImpl: options.fetchImpl,
                  },
                );

                if (s.activeController === ctrl) s.activeController = null;
                const task = dispatched.task;
                if (task.outputText) {
                  sendNotification('session/update', {
                    sessionId: s.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: task.outputText },
                    },
                  });
                }

                if (task.state === 'input-required' && task.diffText) {
                  const toolCallId = `patch_${task.id.slice(0, 8)}`;
                  const changed = task.pending?.changedFiles ?? [];
                  sendNotification('session/update', {
                    sessionId: s.sessionId,
                    update: {
                      sessionUpdate: 'tool_call',
                      toolCallId,
                      title: `Aplikovat izolovaný patch (${changed.length} souborů)`,
                      kind: 'edit',
                      status: 'pending',
                      content: [{ type: 'text', text: task.diffText }],
                    },
                  });

                  try {
                    const decision = (await requestClient('session/request_permission', {
                      sessionId: s.sessionId,
                      toolCall: {
                        toolCallId,
                        title: `Aplikovat patch (${changed.join(', ')})`,
                        kind: 'edit',
                      },
                      options: [
                        { optionId: 'apply', name: 'Aplikovat diff do repozitáře', kind: 'allow_once' },
                        { optionId: 'discard', name: 'Zahodit změny', kind: 'reject_once' },
                      ],
                    })) as { outcome?: { outcome?: string; optionId?: string } };

                    const action =
                      decision?.outcome?.outcome === 'selected' && decision.outcome.optionId === 'apply'
                        ? 'approve'
                        : 'reject';

                    const reviewed = await daemonFetchJson<DaemonReviewResponse>(
                      daemonUrl,
                      `/api/tasks/${encodeURIComponent(task.id)}/review`,
                      {
                        method: 'POST',
                        body: { action },
                        token: options.token,
                        fetchImpl: options.fetchImpl,
                      },
                    );

                    sendNotification('session/update', {
                      sessionId: s.sessionId,
                      update: {
                        sessionUpdate: 'tool_call_update',
                        toolCallId,
                        status: action === 'approve' && reviewed.ok ? 'completed' : 'failed',
                      },
                    });
                    if (reviewed.message) {
                      sendNotification('session/update', {
                        sessionId: s.sessionId,
                        update: {
                          sessionUpdate: 'agent_message_chunk',
                          content: { type: 'text', text: `\n\n${reviewed.message}` },
                        },
                      });
                    }
                  } catch {
                    sendNotification('session/update', {
                      sessionId: s.sessionId,
                      update: {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: `\n\n\`\`\`diff\n${task.diffText}\n\`\`\`` },
                      },
                    });
                  }
                }

                sendLine({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
                return;
              } catch (err) {
                if (s.activeController === ctrl) s.activeController = null;
                if (ctrl.signal.aborted) {
                  sendLine({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
                  return;
                }
                throw err;
              }
            }

            // --- Standalone Local Execution Path (only when explicitly launched with --standalone) ---
            const cfgDoc = localCfg ?? loadConfig();
            let streamedAny = false;
            const res = await runTaskWithIsolation(
              cfgDoc,
              {
                taskId: randomUUID(),
                role,
                prompt: promptText,
                cwd: s.cwd,
                contextId: s.sessionId,
                sourceHarness: 'acp',
              },
              {
                signal: ctrl.signal,
                onProgress: (evt) => {
                  if (!evt.message) return;
                  sendNotification('session/update', {
                    sessionId: s.sessionId,
                    update: {
                      sessionUpdate: 'agent_thought_chunk',
                      content: { type: 'text', text: `${evt.message}\n` },
                    },
                  });
                },
                onChunk: (text) => {
                  streamedAny = true;
                  sendNotification('session/update', {
                    sessionId: s.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text },
                    },
                  });
                },
              },
            );

            if (s.activeController === ctrl) {
              s.activeController = null;
            }

            if (res.canceled) {
              if (res.workspace) cleanupWorkspace(res.workspace);
              sendLine({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
              return;
            }

            if (!streamedAny && res.text) {
              sendNotification('session/update', {
                sessionId: s.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: res.text },
                },
              });
            }

            if (res.ok && res.workspace && res.diff) {
              const toolCallId = `patch_${randomUUID().slice(0, 8)}`;
              const changed = res.changedFiles ?? [];
              sendNotification('session/update', {
                sessionId: s.sessionId,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId,
                  title: `Aplikovat izolovaný patch (${changed.length} souborů)`,
                  kind: 'edit',
                  status: 'pending',
                  content: [{ type: 'text', text: res.diff }],
                },
              });

              try {
                const decision = (await requestClient('session/request_permission', {
                  sessionId: s.sessionId,
                  toolCall: {
                    toolCallId,
                    title: `Aplikovat patch (${changed.join(', ')})`,
                    kind: 'edit',
                  },
                  options: [
                    { optionId: 'apply', name: 'Aplikovat diff do repozitáře', kind: 'allow_once' },
                    { optionId: 'discard', name: 'Zahodit změny', kind: 'reject_once' },
                  ],
                })) as { outcome?: { outcome?: string; optionId?: string } };

                if (
                  decision?.outcome?.outcome === 'selected' &&
                  decision.outcome.optionId === 'apply'
                ) {
                  const applied = applyWorkspacePatch(
                    res.workspace.repoDir,
                    res.diff,
                    res.workspace.mode,
                  );
                  sendNotification('session/update', {
                    sessionId: s.sessionId,
                    update: {
                      sessionUpdate: 'tool_call_update',
                      toolCallId,
                      status: applied.ok ? 'completed' : 'failed',
                    },
                  });
                  sendNotification('session/update', {
                    sessionId: s.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: `\n\n${applied.message}` },
                    },
                  });
                } else {
                  sendNotification('session/update', {
                    sessionId: s.sessionId,
                    update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' },
                  });
                }
              } catch {
                sendNotification('session/update', {
                  sessionId: s.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: `\n\n\`\`\`diff\n${res.diff}\n\`\`\`` },
                  },
                });
              } finally {
                cleanupWorkspace(res.workspace);
              }
            } else if (res.workspace) {
              cleanupWorkspace(res.workspace);
            }

            sendLine({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }

          sendLine({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Nepodporovaná ACP metoda: ${String(msg.method)}` },
          });
        } catch (err) {
          sendLine({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: toErrorMessage(err) },
          });
        }
      })();

      inFlight.add(handleTask);
      void handleTask.finally(() => {
        inFlight.delete(handleTask);
      });
    });

    rl.on('close', () => {
      for (const s of sessions.values()) {
        s.activeController?.abort();
      }
      sessions.clear();
      for (const waiter of pendingClientRequests.values()) {
        waiter.reject(new Error('ACP stdin byl uzavřen před odpovědí klienta.'));
      }
      pendingClientRequests.clear();
      void Promise.allSettled(inFlight).then(() => resolveClosed());
    });
  });
}
