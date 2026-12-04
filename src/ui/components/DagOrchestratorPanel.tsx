import { createSignal, For, Show } from 'solid-js';
import type { DagPlan, DagRunRecord } from '../../core/types';
import { runDagApi, toErrorMessage, validateDagApi } from '../api';

interface DagOrchestratorPanelProps {
  runs: DagRunRecord[];
  onRefresh: () => Promise<void>;
}

export function DagOrchestratorPanel(props: DagOrchestratorPanelProps) {
  const [objective, setObjective] = createSignal(
    'Navrhni a ověř bezpečnou migraci sandbox backendu na srt a Microsandbox včetně integračních testů',
  );
  const [contextId, setContextId] = createSignal('ctx-dag-sandbox');
  const [abortOnFailure, setAbortOnFailure] = createSignal(true);
  const [previewPlan, setPreviewPlan] = createSignal<DagPlan | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);

  const handleValidate = async () => {
    if (!objective().trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await validateDagApi({ objective: objective().trim() });
      setPreviewPlan(res.plan);
      setNotice(
        `DAG validní (0 cyklů): ${res.plan.nodes.length} uzlů rozděleno do ${res.plan.waves.length} vln.`,
      );
    } catch (err) {
      setNotice(`Chyba validace DAG: ${toErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleRun = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!objective().trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await runDagApi({
        objective: objective().trim(),
        contextId: contextId().trim() || undefined,
        abortOnFailure: abortOnFailure(),
      });
      setNotice(
        `DAG ${res.run.id} dokončen (${res.run.status}, ${res.run.waves.length} vlny, ${res.run.totalDurationMs} ms).`,
      );
      await props.onRefresh();
    } catch (err) {
      setNotice(`Chyba spuštění DAG: ${toErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div class="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-base font-semibold text-slate-900">
            Hierarchický DAG orchestrátor (IDEA-17)
          </h2>
          <p class="text-xs text-slate-500 mt-0.5">
            Rada 7 (L-02): Plánovač -&gt; Paralelní vlny sub-úkolů (sdílený kontext a ToS guardraily) -&gt; Finální integrátor s úklidem worktree při selhání.
          </p>
        </div>
        <button
          type="button"
          disabled={busy()}
          onClick={() => void handleValidate()}
          class="h-8 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer disabled:opacity-50"
        >
          Ověřit topologii vln
        </button>
      </div>

      <Show when={notice()}>
        <div class="px-6 py-2.5 text-xs text-slate-800 bg-slate-50 border-b border-slate-200">
          {notice()}
        </div>
      </Show>

      <div class="p-6 space-y-5">
        <form onSubmit={(e) => void handleRun(e)} class="space-y-3">
          <div class="grid grid-cols-1 lg:grid-cols-4 gap-3">
            <div class="lg:col-span-3 space-y-1">
              <label for="dag-objective" class="block text-xs font-medium text-slate-700">
                Komplexní cíl pro rozklad do DAG vln
              </label>
              <input
                id="dag-objective"
                type="text"
                required
                value={objective()}
                onInput={(e) => setObjective(e.currentTarget.value)}
                class="w-full h-9 px-3 text-xs border border-slate-300 rounded-md"
              />
            </div>

            <div class="space-y-1">
              <label for="dag-context" class="block text-xs font-medium text-slate-700">
                Sdílené Context ID
              </label>
              <input
                id="dag-context"
                type="text"
                value={contextId()}
                onInput={(e) => setContextId(e.currentTarget.value)}
                class="w-full h-9 px-3 text-xs font-mono border border-slate-300 rounded-md"
              />
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-3">
            <label class="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={abortOnFailure()}
                onChange={(e) => setAbortOnFailure(e.currentTarget.checked)}
                class="rounded border-slate-300"
              />
              Při selhání vlny přerušit zbývající vlny a uklidit worktree (rollback)
            </label>

            <button
              type="submit"
              disabled={busy()}
              class="h-9 px-4 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 cursor-pointer disabled:opacity-50"
            >
              {busy() ? 'Provádím vlny DAG...' : 'Spustit DAG orchestrátor'}
            </button>
          </div>
        </form>

        {/* Topology Preview */}
        <Show when={previewPlan()}>
          {(plan) => (
            <div class="p-3.5 bg-slate-50 border border-slate-200 rounded-md space-y-2 text-xs">
              <div class="font-semibold text-slate-900">
                Plánované vlny ({plan().waves.length}) · Integrátor:{' '}
                <span class="font-mono text-blue-700">{plan().integratorNodeId ?? 'žádný'}</span>
              </div>
              <div class="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                <For each={plan().waves}>
                  {(wave, idx) => (
                    <div class="bg-white border border-slate-200 rounded p-2.5 space-y-1">
                      <div class="font-mono text-[11px] text-slate-500">
                        Vlna {idx() + 1} ({wave.length > 1 ? 'paralelní' : 'sekvenční'})
                      </div>
                      <div class="font-mono text-xs text-slate-900">{wave.join(' + ')}</div>
                    </div>
                  )}
                </For>
              </div>
            </div>
          )}
        </Show>

        {/* Persisted DAG Runs */}
        <Show when={props.runs.length > 0}>
          <div class="space-y-3">
            <div class="text-xs font-medium text-slate-600">Poslední běhy DAG orchestrátoru</div>
            <div class="space-y-2.5">
              <For each={props.runs.slice(0, 5)} keyed={(r) => r.id}>
                {(run) => (
                  <article class="border border-slate-200 rounded-md p-3.5 space-y-2 text-xs">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="font-mono font-semibold text-blue-700">{run().id}</span>
                        <span class="font-medium text-slate-900">{run().objective}</span>
                      </div>
                      <div class="font-mono text-slate-600 tabular-nums">
                        <span
                          class={
                            run().status === 'completed'
                              ? 'text-emerald-700 font-medium'
                              : 'text-amber-700 font-medium'
                          }
                        >
                          {run().status}
                        </span>{' '}
                        · {run().waves.length} vlny · {run().totalDurationMs} ms
                      </div>
                    </div>

                    <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-2">
                      <For each={run().nodeResults} keyed={(n) => n.nodeId}>
                        {(node) => (
                          <div class="bg-slate-50 border border-slate-200/80 rounded p-2 space-y-0.5">
                            <div class="flex items-center justify-between gap-1 font-mono text-[11px]">
                              <span class="font-semibold text-slate-800">{node().nodeId}</span>
                              <span
                                class={
                                  node().status === 'completed'
                                    ? 'text-emerald-700'
                                    : node().status === 'skipped'
                                      ? 'text-slate-500'
                                      : 'text-amber-700'
                                }
                              >
                                {node().status}
                              </span>
                            </div>
                            <div class="text-[11px] text-slate-600 truncate">{node().title}</div>
                            <div class="font-mono text-[10px] text-slate-500">
                              W{node().waveIndex + 1} · {node().handledBy ?? node().role} ·{' '}
                              {node().durationMs} ms
                            </div>
                          </div>
                        )}
                      </For>
                    </div>
                  </article>
                )}
              </For>
            </div>
          </div>
        </Show>
      </div>
    </section>
  );
}
