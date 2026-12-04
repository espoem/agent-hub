import { App as McpExtApp } from '@modelcontextprotocol/ext-apps';
import { render } from '@solidjs/web';
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ParsedPatchFile } from '../core/types';
import '../index.css';
import {
  fetchOverview,
  fetchTaskHunks,
  isAbortError,
  type OverviewResponse,
  reviewPatch,
  toErrorMessage,
} from '../ui/api';

interface McpAppSnapshot {
  backends: Array<{ id: string; breaker: { status: string } }>;
  pendingApprovals: OverviewResponse['pendingApprovals'];
  memoriesCount: number;
  checkpointsCount: number;
  events: OverviewResponse['events'];
  hunksByTask: Record<string, ParsedPatchFile[]>;
}

function parseSnapshotFromToolResult(raw: unknown): McpAppSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const content = (raw as { content?: Array<{ type?: string; text?: string }> }).content;
  const textPart = content?.find((c) => c.type === 'text' && typeof c.text === 'string');
  if (!textPart?.text) return null;
  try {
    const parsed = JSON.parse(textPart.text) as Partial<McpAppSnapshot>;
    if (!Array.isArray(parsed.backends) || !Array.isArray(parsed.pendingApprovals)) return null;
    return {
      backends: parsed.backends,
      pendingApprovals: parsed.pendingApprovals,
      memoriesCount: typeof parsed.memoriesCount === 'number' ? parsed.memoriesCount : 0,
      checkpointsCount: typeof parsed.checkpointsCount === 'number' ? parsed.checkpointsCount : 0,
      events: Array.isArray(parsed.events) ? parsed.events : [],
      hunksByTask: parsed.hunksByTask && typeof parsed.hunksByTask === 'object' ? parsed.hunksByTask : {},
    };
  } catch {
    return null;
  }
}

function McpAppSurface() {
  const [data, setData] = createSignal<McpAppSnapshot | null>(null);
  const [hostConnected, setHostConnected] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [hunksByTask, setHunksByTask] = createSignal<Record<string, ParsedPatchFile[]>>({});
  const [selectedHunksByTask, setSelectedHunksByTask] = createSignal<Record<string, string[]>>({});
  const [feedbackByTask, setFeedbackByTask] = createSignal<Record<string, string>>({});

  let activeExtApp: McpExtApp | null = null;
  let activeController: AbortController | null = null;
  let loadSeq = 0;

  onCleanup(() => {
    activeController?.abort();
  });

  const applySnapshot = (snapshot: McpAppSnapshot) => {
    setData(snapshot);
    const nextSelected: Record<string, string[]> = {};
    for (const [taskId, files] of Object.entries(snapshot.hunksByTask)) {
      nextSelected[taskId] = files.flatMap((f) => f.hunks.map((h) => h.id));
    }
    setHunksByTask(snapshot.hunksByTask);
    setSelectedHunksByTask(nextSelected);
  };

  const load = async (extOverride?: McpExtApp | null) => {
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    const seq = ++loadSeq;

    const ext = extOverride ?? activeExtApp;
    if (ext && typeof ext.callServerTool === 'function') {
      try {
        const toolRes = await ext.callServerTool({ name: 'hub_app_state', arguments: {} });
        if (seq !== loadSeq) return;
        const snap = parseSnapshotFromToolResult(toolRes);
        if (snap) {
          applySnapshot(snap);
          return;
        }
      } catch {
        // Fall back to direct HTTP API if host does not proxy hub_app_state
      }
    }

    try {
      const res = await fetchOverview(controller.signal);
      if (seq !== loadSeq) return;

      const hunkEntries = await Promise.all(
        res.pendingApprovals.map(async (task) => {
          try {
            const parsed = await fetchTaskHunks(task.id, controller.signal);
            return [task.id, parsed.files] as const;
          } catch (err) {
            if (isAbortError(err)) throw err;
            return [task.id, [] as ParsedPatchFile[]] as const;
          }
        }),
      );
      if (seq !== loadSeq) return;

      const nextFiles: Record<string, ParsedPatchFile[]> = {};
      for (const [taskId, files] of hunkEntries) {
        nextFiles[taskId] = files;
      }
      applySnapshot({
        backends: res.backends,
        pendingApprovals: res.pendingApprovals,
        memoriesCount: res.memories.length,
        checkpointsCount: res.checkpoints.length,
        events: res.events,
        hunksByTask: nextFiles,
      });
    } catch (err) {
      if (seq !== loadSeq || isAbortError(err)) return;
      setNotice(`Chyba načtení stavu koordinátoru: ${toErrorMessage(err)}`);
    }
  };

  createEffect(
    () => true,
    () => {
      void load(null);
      let disposed = false;
      // Connect to MCP Apps Host bridge when embedded inside Antigravity / Claude Code / Copilot
      const extApp = new McpExtApp({ name: 'Agent Hub MCP App', version: '2.1.0' });
      extApp.ontoolresult = () => {
        if (!disposed) {
          void load(extApp);
        }
      };
      extApp
        .connect()
        .then(() => {
          if (disposed) {
            if (typeof extApp.close === 'function') void extApp.close().catch(() => {});
            return;
          }
          activeExtApp = extApp;
          setHostConnected(true);
          void load(extApp);
        })
        .catch(() => {
          if (!disposed) {
            activeExtApp = null;
            setHostConnected(false);
          }
        });
      return () => {
        disposed = true;
        activeExtApp = null;
        extApp.ontoolresult = undefined;
        if (typeof extApp.close === 'function') {
          void extApp.close().catch(() => {});
        }
      };
    },
  );

  const toggleHunk = (taskId: string, hunkId: string) => {
    setSelectedHunksByTask((prev) => {
      const cur = prev[taskId] ?? [];
      const next = cur.includes(hunkId) ? cur.filter((id) => id !== hunkId) : [...cur, hunkId];
      return { ...prev, [taskId]: next };
    });
  };

  const handlePatch = async (taskId: string, action: 'approve' | 'reject' | 'revise') => {
    setBusy(true);
    setNotice(null);
    const selectedHunks = selectedHunksByTask()[taskId] ?? [];
    const feedback = feedbackByTask()[taskId]?.trim() || undefined;
    try {
      const ext = activeExtApp;
      if (hostConnected() && ext && typeof ext.callServerTool === 'function') {
        await ext.callServerTool({
          name: 'review_patch',
          arguments: {
            task_id: taskId,
            action,
            feedback,
            selected_hunks: action === 'approve' && selectedHunks.length > 0 ? selectedHunks : undefined,
          },
        });
        setNotice(
          action === 'approve'
            ? `Patch schválen přes MCP Host (${selectedHunks.length} vybraných hunků).`
            : action === 'reject'
              ? 'Patch zamítnut přes MCP Host.'
              : 'Revize spuštěna přes MCP Host.',
        );
      } else {
        const res = await reviewPatch(
          taskId,
          action,
          feedback,
          action === 'approve' && selectedHunks.length > 0 ? selectedHunks : undefined,
        );
        setNotice(
          res.message ||
            (action === 'approve'
              ? 'Patch schválen.'
              : action === 'reject'
                ? 'Patch zamítnut.'
                : 'Revize dokončena.'),
        );
      }
      await load();
    } catch (err) {
      setNotice(toErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="p-4 bg-white text-slate-900 space-y-4">
      <header class="flex items-center justify-between gap-3 pb-3 border-b border-slate-200">
        <div>
          <h1 class="text-sm font-semibold text-slate-900">
            Agent Hub — Interaktivní MCP App Diff &amp; Approval Widget
          </h1>
          <div class="text-xs text-slate-500 font-mono">
            {hostConnected()
              ? 'MCP Host Bridge připojen (Antigravity / Claude / Copilot · callServerTool)'
              : 'Standalone / Preview režim'}{' '}
            · SolidJS 2.x
          </div>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          class="px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md cursor-pointer whitespace-nowrap"
        >
          Obnovit
        </button>
      </header>

      <Show when={notice()}>
        <div role="status" class="p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-md text-slate-800">
          {notice()}
        </div>
      </Show>

      <Show when={data()} fallback={<div class="text-xs text-slate-500">Načítám stav koordinátoru...</div>}>
        {(ov) => (
          <div class="space-y-4">
            <div class="grid grid-cols-4 gap-2 text-xs">
              <div class="border border-slate-200 rounded-md p-2.5">
                <div class="text-slate-500">Agenti</div>
                <div class="mt-0.5 text-base font-semibold font-mono tabular-nums">
                  {ov().backends.filter((a) => a.breaker.status !== 'open').length}/{ov().backends.length}
                </div>
              </div>
              <div class="border border-slate-200 rounded-md p-2.5">
                <div class="text-slate-500">Čekající diffy</div>
                <div class="mt-0.5 text-base font-semibold font-mono tabular-nums">
                  {ov().pendingApprovals.length}
                </div>
              </div>
              <div class="border border-slate-200 rounded-md p-2.5">
                <div class="text-slate-500">Paměť</div>
                <div class="mt-0.5 text-base font-semibold font-mono tabular-nums">
                  {ov().memoriesCount}
                </div>
              </div>
              <div class="border border-slate-200 rounded-md p-2.5">
                <div class="text-slate-500">Checkpointy</div>
                <div class="mt-0.5 text-base font-semibold font-mono tabular-nums">
                  {ov().checkpointsCount}
                </div>
              </div>
            </div>

            <div>
              <h2 class="text-xs font-semibold text-slate-700 mb-2">
                Hunk-Level Diff &amp; Approval Queue (INPUT_REQUIRED)
              </h2>
              <Show
                when={ov().pendingApprovals.length > 0}
                fallback={
                  <div class="p-3 text-xs text-slate-500 border border-slate-200 rounded-md">
                    Žádné patche nečekají na schválení. Spusť izolovaný úkol v roli implementer pro hunk review.
                  </div>
                }
              >
                <div class="space-y-3">
                  <For each={ov().pendingApprovals}>
                    {(task) => {
                      const files = () => hunksByTask()[task.id] ?? [];
                      const selected = () => selectedHunksByTask()[task.id] ?? [];
                      const totalHunks = () => files().reduce((sum, f) => sum + f.hunks.length, 0);
                      const gate = () => task.pending?.gateReport;
                      const conflicts = () => task.pending?.conflicts ?? [];

                      return (
                        <div class="border border-slate-200 rounded-md p-3 space-y-2.5">
                          <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span class="font-mono font-semibold text-slate-900">
                              {task.role} · {task.handledBy}
                            </span>
                            <div class="flex items-center gap-2 font-mono">
                              <Show when={gate()}>
                                {(g) => (
                                  <span class={g().passed ? 'text-emerald-700 font-semibold' : 'text-red-700 font-semibold'}>
                                    Gate: {g().passed ? 'PASS' : 'FAIL'}
                                  </span>
                                )}
                              </Show>
                              <Show when={task.pending?.networkPolicy}>
                                {(np) => <span class="text-slate-500">Síť: {np().mode}</span>}
                              </Show>
                              <span class="text-slate-500">{task.contextId}</span>
                            </div>
                          </div>

                          <Show when={conflicts().length > 0}>
                            <div role="alert" class="p-2 text-xs bg-amber-50 border border-amber-200 rounded text-amber-900">
                              Kolize worktree ({conflicts().length}): {conflicts().map((c) => c.overlappingFiles.join(', ')).join(' | ')}
                            </div>
                          </Show>

                          <Show
                            when={files().length > 0}
                            fallback={
                              <pre class="p-2 text-[11px] font-mono bg-slate-900 text-slate-100 rounded overflow-x-auto max-h-28">
                                {task.diffText}
                              </pre>
                            }
                          >
                            <div class="space-y-2">
                              <For each={files()}>
                                {(file) => (
                                  <div class="border border-slate-200 rounded overflow-hidden">
                                    <div class="px-2.5 py-1.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-[11px] font-mono">
                                      <span class="font-semibold text-slate-800">{file.filePath}</span>
                                      <span>
                                        <span class="text-emerald-700">+{file.additions}</span>{' '}
                                        <span class="text-red-700">-{file.deletions}</span>
                                      </span>
                                    </div>
                                    <div class="divide-y divide-slate-100">
                                      <For each={file.hunks}>
                                        {(hunk) => (
                                          <div class="p-2 space-y-1">
                                            <label class="flex items-center gap-2 text-[11px] font-mono text-slate-700 cursor-pointer">
                                              <input
                                                type="checkbox"
                                                checked={selected().includes(hunk.id)}
                                                onChange={() => toggleHunk(task.id, hunk.id)}
                                                class="h-3.5 w-3.5 rounded border-slate-300 text-blue-700"
                                              />
                                              <span class="font-semibold text-blue-800">{hunk.header}</span>
                                              <span class="text-slate-500">
                                                (+{hunk.additions}/-{hunk.deletions})
                                              </span>
                                            </label>
                                            <pre class="p-2 text-[11px] font-mono bg-slate-900 text-slate-100 rounded overflow-x-auto max-h-28">
                                              {hunk.lines.join('\n')}
                                            </pre>
                                          </div>
                                        )}
                                      </For>
                                    </div>
                                  </div>
                                )}
                              </For>
                            </div>
                          </Show>

                          <div class="flex items-center gap-2">
                            <input
                              type="text"
                              value={feedbackByTask()[task.id] ?? ''}
                              onInput={(e) =>
                                setFeedbackByTask((prev) => ({
                                  ...prev,
                                  [task.id]: e.currentTarget.value,
                                }))
                              }
                              placeholder="Připomínka k revizi..."
                              aria-label="Připomínka k revizi patche"
                              class="flex-1 h-8 px-2.5 text-xs bg-white border border-slate-300 rounded text-slate-900"
                            />
                            <button
                              type="button"
                              disabled={busy()}
                              onClick={() => handlePatch(task.id, 'revise')}
                              class="px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded cursor-pointer"
                            >
                              Revidovat
                            </button>
                          </div>

                          <div class="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={busy() || (totalHunks() > 0 && selected().length === 0)}
                              onClick={() => handlePatch(task.id, 'approve')}
                              class="px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded cursor-pointer"
                            >
                              {totalHunks() > 0
                                ? `Schválit vybrané (${selected().length}/${totalHunks()})`
                                : 'Schválit patch'}
                            </button>
                            <button
                              type="button"
                              disabled={busy()}
                              onClick={() => handlePatch(task.id, 'reject')}
                              class="px-3 py-1.5 text-xs font-medium text-red-700 border border-red-300 hover:bg-red-50 rounded cursor-pointer"
                            >
                              Zahodit
                            </button>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </div>

            <div>
              <h2 class="text-xs font-semibold text-slate-700 mb-1.5">Poslední události</h2>
              <div class="border border-slate-200 rounded-md divide-y divide-slate-100 text-xs">
                <For each={ov().events.slice(0, 5)}>
                  {(ev) => (
                    <div class="px-3 py-2 flex items-center justify-between gap-2">
                      <span class="font-mono text-slate-800 truncate">
                        {ev.harness} · {ev.eventType}
                      </span>
                      <span class="text-slate-500 truncate max-w-[200px]">{ev.message}</span>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}

const rootEl = document.getElementById('mcp-app-root');
if (rootEl) {
  render(() => <McpAppSurface />, rootEl);
}
