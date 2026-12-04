import { createEffect, createSignal, Errored, For, Match, onCleanup, Show, Switch } from 'solid-js';
import type { UnifiedEvent } from '../core/types';
import {
  fetchOverview,
  isAbortError,
  type OverviewResponse,
  subscribeEventStream,
  toErrorMessage,
} from './api';
import { AgentsView } from './components/AgentsView';
import { DocsView } from './components/DocsView';
import { EventLogView } from './components/EventLogView';
import { HarnessesMcpView } from './components/HarnessesMcpView';
import { MemoryHandoffView } from './components/MemoryHandoffView';
import { OverviewView } from './components/OverviewView';
import { RoadmapView } from './components/RoadmapView';

type TabId = 'overview' | 'agents' | 'events' | 'memory' | 'harnesses' | 'roadmap' | 'docs';

const NAV_ITEMS: Array<{ id: TabId; label: string }> = [
  { id: 'overview', label: 'Přehled a spuštění' },
  { id: 'agents', label: 'Agenti a fallbacky' },
  { id: 'events', label: 'Jednotný log' },
  { id: 'memory', label: 'Paměť a handoff' },
  { id: 'harnesses', label: 'Harnessy a MCP App' },
  { id: 'roadmap', label: 'Roadmapa (30 + 30)' },
  { id: 'docs', label: 'Dokumentace a Runbook' },
];

export function App() {
  const [activeTab, setActiveTab] = createSignal<TabId>('overview');
  const [mobileNavOpen, setMobileNavOpen] = createSignal(false);
  const [overview, setOverview] = createSignal<OverviewResponse | null>(null);
  const [events, setEvents] = createSignal<UnifiedEvent[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [sseConnected, setSseConnected] = createSignal(false);

  let activeLoadController: AbortController | null = null;
  let loadSeq = 0;

  onCleanup(() => {
    activeLoadController?.abort();
  });

  const loadAll = async () => {
    activeLoadController?.abort();
    const controller = new AbortController();
    activeLoadController = controller;
    const seq = ++loadSeq;

    setLoadError(null);
    try {
      const data = await fetchOverview(controller.signal);
      if (seq !== loadSeq) return;
      setOverview(data);
      setEvents(data.events);
    } catch (err) {
      if (seq !== loadSeq || isAbortError(err)) return;
      setLoadError(toErrorMessage(err));
    } finally {
      if (seq === loadSeq) {
        setLoading(false);
      }
    }
  };

  createEffect(
    () => true,
    () => {
      void loadAll();
      const unsub = subscribeEventStream(
        (evt) => {
          setEvents((prev) => {
            if (prev.some((p) => p.id === evt.id)) return prev;
            return [evt, ...prev].slice(0, 200);
          });
        },
        (connected) => setSseConnected(connected),
      );
      return () => unsub();
    },
  );

  const currentNavLabel = () =>
    NAV_ITEMS.find((item) => item.id === activeTab())?.label ?? 'Přehled';

  const selectTab = (tab: TabId) => {
    setActiveTab(tab);
    setMobileNavOpen(false);
  };

  return (
    <div class="min-h-screen bg-slate-50 text-slate-900 flex">
      {/* Desktop Sidebar (248px) */}
      <aside class="hidden md:flex md:flex-col w-62 shrink-0 bg-white border-r border-slate-200">
        <div class="h-14 px-5 flex items-center border-b border-slate-200">
          <span class="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
            Agent Hub
          </span>
        </div>

        <nav aria-label="Hlavní navigace" class="flex-1 p-3 space-y-1">
          <For each={NAV_ITEMS}>
            {(item) => {
              const isActive = () => activeTab() === item.id;
              return (
                <button
                  type="button"
                  onClick={() => selectTab(item.id)}
                  aria-current={isActive() ? 'page' : undefined}
                  class={`w-full text-left px-3 py-2.5 rounded-md text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                    isActive()
                      ? 'bg-blue-50 text-blue-700'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                  }`}
                >
                  {item.label}
                </button>
              );
            }}
          </For>
        </nav>

        <div class="p-4 border-t border-slate-200 text-xs text-slate-500 space-y-1 font-mono">
          <div>SolidJS 2.x · TypeScript</div>
          <div>MCP · MCP App · A2A · ACP</div>
        </div>
      </aside>

      {/* Mobile Drawer Overlay */}
      <Show when={mobileNavOpen()}>
        <div class="fixed inset-0 z-40 md:hidden flex">
          <div class="w-64 bg-white border-r border-slate-200 flex flex-col h-full shadow-lg">
            <div class="h-14 px-5 flex items-center justify-between border-b border-slate-200">
              <span class="text-base font-bold tracking-tight text-slate-900">Agent Hub</span>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                class="text-xs font-medium text-slate-600 px-2 py-1"
              >
                Zavřít
              </button>
            </div>
            <nav aria-label="Mobilní navigace" class="p-3 space-y-1">
              <For each={NAV_ITEMS}>
                {(item) => (
                  <button
                    type="button"
                    onClick={() => selectTab(item.id)}
                    class={`w-full text-left px-3 py-2.5 rounded-md text-sm font-medium cursor-pointer ${
                      activeTab() === item.id
                        ? 'bg-blue-50 text-blue-700'
                        : 'text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {item.label}
                  </button>
                )}
              </For>
            </nav>
          </div>
          <button
            type="button"
            aria-label="Zavřít menu"
            onClick={() => setMobileNavOpen(false)}
            class="flex-1 bg-slate-900/30"
          />
        </div>
      </Show>

      {/* Main Content Area */}
      <div class="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Contextual Breadcrumb Left + 1 Primary Action Right */}
        <header class="h-14 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4 sticky top-0 z-20">
          <div class="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Menu navigace"
              aria-expanded={mobileNavOpen() ? 'true' : 'false'}
              class="md:hidden px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
            >
              Menu
            </button>
            <div class="flex items-center gap-2 text-sm truncate">
              <span class="text-slate-500 hidden sm:inline">Agent Hub</span>
              <span class="text-slate-300 hidden sm:inline">/</span>
              <h1 class="font-semibold text-slate-900 truncate">{currentNavLabel()}</h1>
            </div>
          </div>

          <div class="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => void loadAll()}
              class="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Obnovit stav
            </button>
          </div>
        </header>

        <main class="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto">
          <Show when={loadError()}>
            <div role="alert" class="mb-6 p-4 text-sm text-red-800 bg-red-50 border border-red-200 rounded-lg">
              Chyba při načítání stavu hubu: {loadError()}
            </div>
          </Show>

          <Show
            when={!loading() && overview()}
            fallback={
              <div class="space-y-4">
                <div class="h-24 bg-white border border-slate-200 rounded-lg animate-pulse" />
                <div class="h-80 bg-white border border-slate-200 rounded-lg animate-pulse" />
              </div>
            }
          >
            {(data) => (
              <Errored
                fallback={(err, reset) => (
                  <div
                    role="alert"
                    class="p-5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-900 space-y-3"
                  >
                    <div class="font-semibold">Při vykreslování pohledu došlo k chybě</div>
                    <div class="font-mono text-xs text-red-800">{toErrorMessage(err())}</div>
                    <button
                      type="button"
                      onClick={() => {
                        reset();
                        void loadAll();
                      }}
                      class="px-3 py-1.5 text-xs font-medium text-white bg-red-700 hover:bg-red-800 rounded-md cursor-pointer"
                    >
                      Obnovit zobrazení
                    </button>
                  </div>
                )}
              >
                <Switch>
                  <Match when={activeTab() === 'overview'}>
                    <OverviewView
                      data={data()}
                      onRefresh={loadAll}
                      onNavigate={(tab) => selectTab(tab as TabId)}
                    />
                  </Match>
                  <Match when={activeTab() === 'agents'}>
                    <AgentsView data={data()} onRefresh={loadAll} />
                  </Match>
                  <Match when={activeTab() === 'events'}>
                    <EventLogView
                      events={events()}
                      sseConnected={sseConnected()}
                      chainSummary={data().chainSummary}
                      dlpSummary={data().dlpSummary}
                    />
                  </Match>
                  <Match when={activeTab() === 'memory'}>
                    <MemoryHandoffView data={data()} onRefresh={loadAll} />
                  </Match>
                  <Match when={activeTab() === 'harnesses'}>
                    <HarnessesMcpView data={data()} onRefresh={loadAll} />
                  </Match>
                  <Match when={activeTab() === 'roadmap'}>
                    <RoadmapView />
                  </Match>
                  <Match when={activeTab() === 'docs'}>
                    <DocsView />
                  </Match>
                </Switch>
              </Errored>
            )}
          </Show>
        </main>
      </div>
    </div>
  );
}
