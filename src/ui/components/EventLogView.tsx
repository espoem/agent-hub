import { createMemo, createSignal, For, Show } from 'solid-js';
import type { ChainVerificationReport } from '../../core/security';
import type { UnifiedEvent } from '../../core/types';
import { fetchOtlpExport, toErrorMessage, verifyAuditChain } from '../api';

interface EventLogViewProps {
  events: UnifiedEvent[];
  sseConnected: boolean;
  chainSummary: ChainVerificationReport;
  dlpSummary: { totalRedactedSecrets: number; eventsWithRedactions: number };
}

const SEVERITY_OPTIONS = [
  { id: 'all', label: 'Vše' },
  { id: 'info', label: 'Info' },
  { id: 'success', label: 'Úspěch' },
  { id: 'warn', label: 'Varování' },
  { id: 'error', label: 'Chyba' },
] as const;

const HARNESS_FILTERS = [
  'all',
  'claude-code',
  'antigravity',
  'opencode',
  'pi',
  'copilot',
  'amp',
  'codex',
  'local-llm',
  'hub-simulator',
  'mcp',
  'a2a',
  'ui',
] as const;

const SEVERITY_TONES: Record<string, string> = {
  info: 'text-slate-600',
  success: 'text-emerald-700',
  warn: 'text-amber-700',
  error: 'text-red-700',
};

export function EventLogView(props: EventLogViewProps) {
  const [severity, setSeverity] = createSignal<string>('all');
  const [harness, setHarness] = createSignal<string>('all');
  const [search, setSearch] = createSignal('');
  const [expandedId, setExpandedId] = createSignal<number | null>(null);
  const [chainReport, setChainReport] = createSignal<ChainVerificationReport | null>(null);
  const [verifyingChain, setVerifyingChain] = createSignal(false);
  const [otlpJson, setOtlpJson] = createSignal<string | null>(null);
  const [otlpBusy, setOtlpBusy] = createSignal(false);
  const [actionError, setActionError] = createSignal<string | null>(null);

  const activeChain = () => chainReport() ?? props.chainSummary;

  const filtered = createMemo(() => {
    const sev = severity();
    const h = harness();
    const q = search().trim().toLowerCase();
    return props.events.filter((ev) => {
      if (sev !== 'all' && ev.severity !== sev) return false;
      if (h !== 'all' && ev.harness !== h) return false;
      if (q) {
        const hay = `${ev.eventType} ${ev.message} ${ev.harness} ${ev.agentId ?? ''} ${ev.contextId ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  const handleVerifyChain = async () => {
    setVerifyingChain(true);
    setActionError(null);
    try {
      const report = await verifyAuditChain();
      setChainReport(report);
    } catch (err) {
      setActionError(toErrorMessage(err));
    } finally {
      setVerifyingChain(false);
    }
  };

  const handleExportOtlp = async () => {
    setOtlpBusy(true);
    setActionError(null);
    try {
      const payload = await fetchOtlpExport(80);
      setOtlpJson(JSON.stringify(payload, null, 2));
    } catch (err) {
      setActionError(toErrorMessage(err));
    } finally {
      setOtlpBusy(false);
    }
  };

  const handleDownloadOtlp = () => {
    const content = otlpJson();
    if (!content) return;
    const blob = new Blob([content], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agent-hub-otlp-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const formatTime = (iso: string) => {
    try {
      return new Date(iso).toLocaleTimeString('cs-CZ', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      return iso;
    }
  };

  return (
    <div class="space-y-6">
      <section class="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h2 class="text-base font-semibold text-slate-900">Jednotný log událostí (SHA-256 Hash-Chain &amp; OTLP)</h2>
            <p class="text-xs text-slate-500 mt-0.5">
              Sdílený auditní tok všech fallbacků, kvót, DLP redakcí, schválení patchů a handoffů přes SSE
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2.5 text-xs">
            <button
              type="button"
              disabled={verifyingChain()}
              onClick={() => void handleVerifyChain()}
              class="px-3 py-1.5 font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md whitespace-nowrap cursor-pointer"
            >
              {verifyingChain() ? 'Ověřuji...' : 'Ověřit SHA-256 řetězec'}
            </button>
            <button
              type="button"
              disabled={otlpBusy()}
              onClick={() => void handleExportOtlp()}
              class="px-3 py-1.5 font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-md whitespace-nowrap cursor-pointer"
            >
              {otlpBusy() ? 'Generuji...' : 'Export OTLP JSON'}
            </button>
          </div>
        </div>

        {/* Inline Integrity & DLP Status Strip (no pill containers) */}
        <div class="pt-3 border-t border-slate-100 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs font-mono">
          <span class="flex items-center gap-1.5">
            <span
              class={`inline-block w-2 h-2 rounded-full ${props.sseConnected ? 'bg-emerald-600' : 'bg-slate-400'}`}
              aria-hidden="true"
            />
            <span class="text-slate-600">{props.sseConnected ? 'SSE připojen' : 'SSE odpojeno'}</span>
          </span>
          <span class="text-slate-300">·</span>
          <span class={activeChain().valid ? 'text-emerald-700 font-medium' : 'text-red-700 font-semibold'}>
            SHA-256: {activeChain().valid ? `PLATNÝ (${activeChain().checkedCount} záznamů)` : `PORUŠENÝ (${activeChain().brokenIds.join(', ')})`}
          </span>
          <span class="text-slate-300">·</span>
          <span class="text-slate-600">
            Head: <span class="text-slate-800">{activeChain().headHash.slice(0, 14)}…</span>
          </span>
          <span class="text-slate-300">·</span>
          <span class="text-slate-600 tabular-nums">
            DLP redakce: <strong class="text-slate-900">{props.dlpSummary.totalRedactedSecrets}</strong>
          </span>
        </div>

        <Show when={actionError()}>
          <div role="alert" class="p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md">
            {actionError()}
          </div>
        </Show>

        <Show when={otlpJson()}>
          {(json) => (
            <div class="pt-3 border-t border-slate-100 space-y-2">
              <div class="flex items-center justify-between text-xs">
                <span class="font-medium text-slate-700">OpenTelemetry OTLP/JSON export (resourceSpans)</span>
                <div class="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={handleDownloadOtlp}
                    class="text-blue-700 hover:underline font-medium cursor-pointer"
                  >
                    Stáhnout .json
                  </button>
                  <button
                    type="button"
                    onClick={() => setOtlpJson(null)}
                    class="text-slate-500 hover:text-slate-800 cursor-pointer"
                  >
                    Zavřít
                  </button>
                </div>
              </div>
              <pre class="p-3 text-xs font-mono bg-slate-900 text-slate-100 rounded-md overflow-auto max-h-60 whitespace-pre-wrap">
                {json()}
              </pre>
            </div>
          )}
        </Show>

        <div class="flex flex-col lg:flex-row gap-3 items-stretch lg:items-center justify-between pt-1">
          <fieldset class="flex items-center gap-1 p-1 bg-slate-100 rounded-md w-fit border-0 m-0">
            <legend class="sr-only">Filtr závažnosti</legend>
            <For each={SEVERITY_OPTIONS}>
              {(opt) => (
                <button
                  type="button"
                  onClick={() => setSeverity(opt.id)}
                  class={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    severity() === opt.id
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              )}
            </For>
          </fieldset>

          <div class="flex flex-col sm:flex-row gap-2.5 flex-1 lg:max-w-xl">
            <label for="event-harness-filter" class="sr-only">
              Filtr harnessu
            </label>
            <select
              id="event-harness-filter"
              value={harness()}
              onChange={(e) => setHarness(e.currentTarget.value)}
              class="h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <For each={HARNESS_FILTERS}>
                {(h) => <option value={h}>{h === 'all' ? 'Všechny harnessy' : h}</option>}
              </For>
            </select>

            <label for="event-search-input" class="sr-only">
              Hledat v logu událostí
            </label>
            <input
              id="event-search-input"
              type="search"
              value={search()}
              onInput={(e) => setSearch(e.currentTarget.value)}
              placeholder="Hledat typ události, agenta, kontext..."
              class="flex-1 h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>
        </div>
      </section>

      <section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <Show
          when={filtered().length > 0}
          fallback={
            <div class="p-10 text-center text-sm text-slate-500">
              Žádné události neodpovídají zadanému filtru.
            </div>
          }
        >
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th class="py-2.5 px-4">Čas</th>
                  <th class="py-2.5 px-4">Harness / Agent</th>
                  <th class="py-2.5 px-4">Událost</th>
                  <th class="py-2.5 px-4">Zpráva</th>
                  <th class="py-2.5 px-4">SHA-256</th>
                  <th class="py-2.5 px-4 text-right">Doba</th>
                  <th class="py-2.5 px-4 text-right">Detail</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 text-xs">
                <For each={filtered()} keyed={(e) => e.id}>
                  {(ev) => (
                    <>
                      <tr class="hover:bg-slate-50">
                        <td class="py-2.5 px-4 font-mono text-slate-500 whitespace-nowrap tabular-nums">
                          {formatTime(ev().timestamp)}
                        </td>
                        <td class="py-2.5 px-4 font-mono whitespace-nowrap">
                          <span class="text-slate-900">{ev().harness}</span>
                          <Show when={ev().agentId}>
                            <span class="text-slate-400"> / {ev().agentId}</span>
                          </Show>
                        </td>
                        <td class={`py-2.5 px-4 font-mono whitespace-nowrap font-medium ${SEVERITY_TONES[ev().severity] ?? 'text-slate-700'}`}>
                          {ev().eventType}
                        </td>
                        <td class="py-2.5 px-4 text-slate-700 max-w-md truncate">{ev().message}</td>
                        <td class="py-2.5 px-4 font-mono text-slate-400 whitespace-nowrap">
                          {(ev().eventHash || '').slice(0, 10) || '-'}
                        </td>
                        <td class="py-2.5 px-4 font-mono text-right text-slate-500 whitespace-nowrap tabular-nums">
                          {ev().durationMs != null ? `${ev().durationMs} ms` : '-'}
                        </td>
                        <td class="py-2.5 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => setExpandedId(expandedId() === ev().id ? null : ev().id)}
                            class="text-blue-700 hover:underline font-medium cursor-pointer"
                          >
                            {expandedId() === ev().id ? 'Skrýt' : 'JSON'}
                          </button>
                        </td>
                      </tr>
                      <Show when={expandedId() === ev().id}>
                        <tr class="bg-slate-50">
                          <td colspan={7} class="px-4 py-3">
                            <pre class="text-xs font-mono text-slate-700 overflow-x-auto whitespace-pre-wrap">
                              {JSON.stringify(
                                {
                                  id: ev().id,
                                  traceId: ev().traceId,
                                  taskId: ev().taskId,
                                  contextId: ev().contextId,
                                  prevHash: ev().prevHash,
                                  eventHash: ev().eventHash,
                                  dlpRedactions: ev().dlpRedactions ?? 0,
                                  metadata: ev().metadata,
                                },
                                null,
                                2,
                              )}
                            </pre>
                          </td>
                        </tr>
                      </Show>
                    </>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </section>
    </div>
  );
}
