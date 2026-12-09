import {
	createEffect,
	createMemo,
	createSignal,
	Errored,
	For,
	Loading,
	lazy,
	onCleanup,
	Show,
} from 'solid-js';
import type { UnifiedEvent } from '../core/types';
import {
	fetchOverview,
	isAbortError,
	type OverviewResponse,
	subscribeEventStream,
	toErrorMessage,
} from './api';
import { OverviewView } from './components/OverviewView';

type TabId = 'overview' | 'agents' | 'events' | 'memory' | 'harnesses' | 'roadmap' | 'docs';

const TAB_LOADERS: Record<Exclude<TabId, 'overview'>, () => Promise<unknown>> = {
	agents: () => import('./components/AgentsView'),
	events: () => import('./components/EventLogView'),
	memory: () => import('./components/MemoryHandoffView'),
	harnesses: () => import('./components/HarnessesMcpView'),
	roadmap: () => import('./components/RoadmapView'),
	docs: () => import('./components/DocsView'),
};

const AgentsView = lazy(() =>
	import('./components/AgentsView').then((m) => ({ default: m.AgentsView })),
);
const EventLogView = lazy(() =>
	import('./components/EventLogView').then((m) => ({ default: m.EventLogView })),
);
const MemoryHandoffView = lazy(() =>
	import('./components/MemoryHandoffView').then((m) => ({ default: m.MemoryHandoffView })),
);
const HarnessesMcpView = lazy(() =>
	import('./components/HarnessesMcpView').then((m) => ({ default: m.HarnessesMcpView })),
);
const RoadmapView = lazy(() =>
	import('./components/RoadmapView').then((m) => ({ default: m.RoadmapView })),
);
const DocsView = lazy(() => import('./components/DocsView').then((m) => ({ default: m.DocsView })));

const NAV_ITEMS: Array<{ id: TabId; label: string; shortcut: string; keywords: string }> = [
	{
		id: 'overview',
		label: 'Overview & Dispatch',
		shortcut: '1',
		keywords: 'dispatch task patch approval dag queue overview',
	},
	{
		id: 'agents',
		label: 'Agents & Fallbacks',
		shortcut: '2',
		keywords: 'backends roles breakers quotas benchmarks policies cron',
	},
	{
		id: 'events',
		label: 'Unified Log',
		shortcut: '3',
		keywords: 'audit stream sse sha256 dlp otlp events log',
	},
	{
		id: 'memory',
		label: 'Memory & Handoff',
		shortcut: '4',
		keywords: 'fts5 hybrid search handoff capsule checkpoint bundle',
	},
	{
		id: 'harnesses',
		label: 'Harnesses & MCP App',
		shortcut: '5',
		keywords: 'sync mcp a2a acp sandbox federation tos health',
	},
	{
		id: 'roadmap',
		label: 'Roadmap (30 + 30)',
		shortcut: '6',
		keywords: 'ideas council stories roadmap think tank',
	},
	{
		id: 'docs',
		label: 'Docs & Runbook',
		shortcut: '7',
		keywords: 'architecture mermaid diagrams guide runbook',
	},
];

const VALID_TABS = new Set<TabId>(NAV_ITEMS.map((i) => i.id));

function readTabFromHash(): TabId {
	if (typeof window === 'undefined') return 'overview';
	const raw = window.location.hash.replace(/^#\/?/, '').trim() as TabId;
	return VALID_TABS.has(raw) ? raw : 'overview';
}

function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const tag = target.tagName;
	return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

interface CommandItem {
	id: string;
	label: string;
	hint: string;
	keywords: string;
	run: () => void;
}

const ViewSkeleton = () => (
	<div class="space-y-4">
		<div class="h-24 bg-white border border-slate-200 rounded-lg animate-pulse" />
		<div class="h-72 bg-white border border-slate-200 rounded-lg animate-pulse" />
	</div>
);

export function App() {
	const initialTab = readTabFromHash();
	const [activeTab, setActiveTab] = createSignal<TabId>(initialTab);
	const [visitedTabs, setVisitedTabs] = createSignal<ReadonlySet<TabId>>(new Set([initialTab]));
	const [mobileNavOpen, setMobileNavOpen] = createSignal(false);
	const [overview, setOverview] = createSignal<OverviewResponse | null>(null);
	const [events, setEvents] = createSignal<UnifiedEvent[]>([]);
	const [loading, setLoading] = createSignal(true);
	const [refreshing, setRefreshing] = createSignal(false);
	const [lastSyncedAt, setLastSyncedAt] = createSignal<string | null>(null);
	const [loadError, setLoadError] = createSignal<string | null>(null);
	const [sseConnected, setSseConnected] = createSignal(false);

	// Command Palette (<dialog closedby="any">) state
	let cmdDialogRef: HTMLDialogElement | undefined;
	let cmdInputRef: HTMLInputElement | undefined;
	const [cmdQuery, setCmdQuery] = createSignal('');
	const [cmdIndex, setCmdIndex] = createSignal(0);

	const prefetched = new Set<string>();
	let activeLoadController: AbortController | null = null;
	let loadSeq = 0;

	const prefetchTab = (tab: TabId) => {
		if (tab === 'overview' || prefetched.has(tab)) return;
		prefetched.add(tab);
		void TAB_LOADERS[tab]();
	};

	onCleanup(() => {
		activeLoadController?.abort();
	});

	const loadAll = async () => {
		activeLoadController?.abort();
		const controller = new AbortController();
		activeLoadController = controller;
		const seq = ++loadSeq;

		setLoadError(null);
		setRefreshing(true);
		try {
			const data = await fetchOverview(controller.signal);
			if (seq !== loadSeq) return;
			setOverview(data);
			setEvents(data.events);
			setLastSyncedAt(
				new Date().toLocaleTimeString('en-US', {
					hour: '2-digit',
					minute: '2-digit',
					second: '2-digit',
				}),
			);
		} catch (err) {
			if (seq !== loadSeq || isAbortError(err)) return;
			setLoadError(toErrorMessage(err));
		} finally {
			if (seq === loadSeq) {
				setLoading(false);
				setRefreshing(false);
			}
		}
	};

	const selectTab = (tab: TabId, syncHash = true) => {
		prefetchTab(tab);
		setActiveTab(tab);
		setVisitedTabs((prev) => {
			if (prev.has(tab)) return prev;
			const next = new Set(prev);
			next.add(tab);
			return next;
		});
		setMobileNavOpen(false);
		if (syncHash && typeof window !== 'undefined' && window.location.hash !== `#${tab}`) {
			window.history.replaceState(null, '', `#${tab}`);
		}
	};

	const onHashChange = () => {
		selectTab(readTabFromHash(), false);
	};

	const openCommandPalette = () => {
		setCmdQuery('');
		setCmdIndex(0);
		if (cmdDialogRef && !cmdDialogRef.open) {
			cmdDialogRef.showModal();
			queueMicrotask(() => cmdInputRef?.focus());
		}
	};

	const closeCommandPalette = () => {
		if (cmdDialogRef?.open) {
			cmdDialogRef.close();
		}
	};

	createEffect(
		() => true,
		() => {
			void loadAll();
			let sseRefreshTimer: number | null = null;
			const scheduleOverviewRefresh = () => {
				if (sseRefreshTimer !== null) return;
				sseRefreshTimer = window.setTimeout(() => {
					sseRefreshTimer = null;
					void loadAll();
				}, 250);
			};
			const unsub = subscribeEventStream(
				(evt) => {
					setEvents((prev) => {
						if (prev.some((p) => p.id === evt.id)) return prev;
						return [evt, ...prev].slice(0, 200);
					});
					if (
						/^(task\.|patch\.|breaker\.|dag\.|policy\.|plugins\.|sandbox\.|best_of_n\.)/.test(
							evt.eventType,
						)
					) {
						scheduleOverviewRefresh();
					}
				},
				(connected) => setSseConnected(connected),
			);

			const onKeyDown = (e: KeyboardEvent) => {
				if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
					e.preventDefault();
					if (cmdDialogRef?.open) {
						closeCommandPalette();
					} else {
						openCommandPalette();
					}
					return;
				}
				if (e.key === 'Escape' && mobileNavOpen()) {
					setMobileNavOpen(false);
					return;
				}
				if (
					cmdDialogRef?.open
					|| isEditableTarget(e.target)
					|| e.metaKey
					|| e.ctrlKey
					|| e.altKey
				) {
					return;
				}
				const tabIdx = Number(e.key) - 1;
				if (tabIdx >= 0 && tabIdx < NAV_ITEMS.length) {
					e.preventDefault();
					selectTab(NAV_ITEMS[tabIdx]!.id);
					return;
				}
				if (e.key === 'r') {
					e.preventDefault();
					void loadAll();
				}
			};

			// Mandatory fallback for browsers without native <dialog closedby="any"> support (e.g. Safari)
			const dialog = cmdDialogRef;
			const onDialogBackdropClick = (event: MouseEvent) => {
				if (!dialog || event.target !== dialog) return;
				const rect = dialog.getBoundingClientRect();
				const inside =
					rect.top <= event.clientY
					&& event.clientY <= rect.top + rect.height
					&& rect.left <= event.clientX
					&& event.clientX <= rect.left + rect.width;
				if (!inside) dialog.close();
			};
			const needsClosedByFallback =
				typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype);
			if (dialog && needsClosedByFallback) {
				dialog.addEventListener('click', onDialogBackdropClick);
			}

			window.addEventListener('hashchange', onHashChange);
			window.addEventListener('keydown', onKeyDown);

			return () => {
				if (sseRefreshTimer !== null) {
					window.clearTimeout(sseRefreshTimer);
					sseRefreshTimer = null;
				}
				unsub();
				window.removeEventListener('hashchange', onHashChange);
				window.removeEventListener('keydown', onKeyDown);
				if (dialog && needsClosedByFallback) {
					dialog.removeEventListener('click', onDialogBackdropClick);
				}
			};
		},
	);

	const pendingApprovalsCount = createMemo(() => overview()?.pendingApprovals.length ?? 0);
	const errorEventsCount = createMemo(() => events().filter((e) => e.severity === 'error').length);

	const allCommands = createMemo<CommandItem[]>(() => {
		const navCommands: CommandItem[] = NAV_ITEMS.map((item) => ({
			id: `nav-${item.id}`,
			label: item.label,
			hint: `Key ${item.shortcut}`,
			keywords: `${item.label} ${item.keywords}`,
			run: () => {
				selectTab(item.id);
				closeCommandPalette();
			},
		}));
		const actionCommands: CommandItem[] = [
			{
				id: 'action-refresh',
				label: 'Refresh Hub State',
				hint: 'Key R',
				keywords: 'reload sync fetch refresh overview',
				run: () => {
					closeCommandPalette();
					void loadAll();
				},
			},
		];
		if (pendingApprovalsCount() > 0) {
			actionCommands.unshift({
				id: 'action-pending-approvals',
				label: `Review Pending Approvals (${pendingApprovalsCount()})`,
				hint: 'Inbox',
				keywords: 'approve reject patch pending diff review inbox',
				run: () => {
					selectTab('overview');
					closeCommandPalette();
				},
			});
		}
		return [...navCommands, ...actionCommands];
	});

	const filteredCommands = createMemo(() => {
		const q = cmdQuery().trim().toLowerCase();
		if (!q) return allCommands();
		return allCommands().filter((c) => c.keywords.toLowerCase().includes(q));
	});

	const handleCmdKeyDown = (e: KeyboardEvent) => {
		const list = filteredCommands();
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			setCmdIndex((i) => (list.length > 0 ? (i + 1) % list.length : 0));
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			setCmdIndex((i) => (list.length > 0 ? (i - 1 + list.length) % list.length : 0));
		} else if (e.key === 'Enter') {
			e.preventDefault();
			const picked = list[cmdIndex()] ?? list[0];
			picked?.run();
		}
	};

	const currentNavLabel = () =>
		NAV_ITEMS.find((item) => item.id === activeTab())?.label ?? 'Overview';

	const badgeCountFor = (id: TabId): number => {
		if (id === 'overview') return pendingApprovalsCount();
		if (id === 'events') return errorEventsCount();
		return 0;
	};

	return (
		<div class="min-h-screen bg-slate-50 text-slate-900 flex">
			{/* Desktop Sidebar (248px) */}
			<aside class="hidden md:flex md:flex-col w-62 shrink-0 bg-white border-r border-slate-200">
				<div class="h-14 px-5 flex items-center justify-between border-b border-slate-200">
					<span class="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
						Agent Hub
					</span>
					<span
						title={sseConnected() ? 'Live SSE stream connected' : 'SSE stream reconnecting'}
						class="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500"
					>
						<span
							class={`w-2 h-2 rounded-full ${sseConnected() ? 'bg-emerald-500' : 'bg-amber-400'}`}
						/>
						{sseConnected() ? 'Live' : 'Sync'}
					</span>
				</div>

				<nav aria-label="Primary navigation" class="flex-1 p-3 space-y-1">
					<For each={NAV_ITEMS}>
						{(item) => {
							const isActive = () => activeTab() === item.id;
							const badge = () => badgeCountFor(item.id);
							return (
								<button
									type="button"
									onClick={() => selectTab(item.id)}
									onMouseEnter={() => prefetchTab(item.id)}
									onFocus={() => prefetchTab(item.id)}
									aria-current={isActive() ? 'page' : undefined}
									class={`w-full flex items-center justify-between gap-2 text-left px-3 py-2.5 rounded-md text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
										isActive()
											? 'bg-blue-50 text-blue-700'
											: 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
									}`}
								>
									<span class="truncate">{item.label}</span>
									<span class="flex items-center gap-1.5 shrink-0">
										<Show when={badge() > 0}>
											<span
												class={`px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded tabular-nums ${
													item.id === 'events'
														? 'bg-red-100 text-red-700'
														: 'bg-amber-100 text-amber-800'
												}`}
											>
												{badge()}
											</span>
										</Show>
										<kbd class="text-[10px] font-mono text-slate-400">{item.shortcut}</kbd>
									</span>
								</button>
							);
						}}
					</For>
				</nav>

				<div class="p-4 border-t border-slate-200 text-xs text-slate-500 space-y-1 font-mono">
					<Show when={lastSyncedAt()}>
						{(ts) => <div class="text-slate-600 tabular-nums">Synced {ts()}</div>}
					</Show>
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
								class="text-xs font-medium text-slate-600 px-2 py-1 cursor-pointer"
							>
								Close
							</button>
						</div>
						<nav aria-label="Mobile navigation" class="p-3 space-y-1">
							<For each={NAV_ITEMS}>
								{(item) => (
									<button
										type="button"
										onClick={() => selectTab(item.id)}
										class={`w-full flex items-center justify-between text-left px-3 py-2.5 rounded-md text-sm font-medium cursor-pointer ${
											activeTab() === item.id
												? 'bg-blue-50 text-blue-700'
												: 'text-slate-700 hover:bg-slate-50'
										}`}
									>
										<span>{item.label}</span>
										<Show when={badgeCountFor(item.id) > 0}>
											<span class="px-1.5 py-0.5 text-[10px] font-mono font-semibold bg-amber-100 text-amber-800 rounded tabular-nums">
												{badgeCountFor(item.id)}
											</span>
										</Show>
									</button>
								)}
							</For>
						</nav>
					</div>
					<button
						type="button"
						aria-label="Close menu"
						onClick={() => setMobileNavOpen(false)}
						class="flex-1 bg-slate-900/30"
					/>
				</div>
			</Show>

			{/* Native Light-Dismiss Command Palette (Cmd+K / Ctrl+K) */}
			<dialog
				ref={(el) => {
					cmdDialogRef = el;
				}}
				{...({ closedby: 'any' } as Record<string, string>)}
				aria-label="Quick navigation command palette"
				class="cmd-dialog m-auto w-full max-w-lg rounded-xl bg-white border border-slate-200 shadow-2xl p-0 overflow-hidden"
			>
				<div class="flex items-center gap-2 px-4 py-3 border-b border-slate-200">
					<input
						ref={(el) => {
							cmdInputRef = el;
						}}
						type="search"
						value={cmdQuery()}
						onInput={(e) => {
							setCmdQuery(e.currentTarget.value);
							setCmdIndex(0);
						}}
						onKeyDown={handleCmdKeyDown}
						placeholder="Jump to view or action..."
						aria-label="Filter commands"
						class="flex-1 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
					/>
					<button
						type="button"
						onClick={closeCommandPalette}
						class="px-2 py-1 text-xs font-medium text-slate-500 hover:text-slate-900 rounded cursor-pointer"
					>
						Esc
					</button>
				</div>
				<div class="max-h-72 overflow-y-auto p-2 space-y-0.5" role="listbox">
					<Show
						when={filteredCommands().length > 0}
						fallback={
							<div class="px-3 py-6 text-center text-xs text-slate-500">
								No matching views or actions.
							</div>
						}
					>
						<For each={filteredCommands()}>
							{(cmd, idx) => (
								<button
									type="button"
									role="option"
									aria-selected={cmdIndex() === idx() ? 'true' : 'false'}
									onClick={() => cmd.run()}
									onMouseEnter={() => setCmdIndex(idx())}
									class={`w-full flex items-center justify-between px-3 py-2 rounded-md text-sm text-left cursor-pointer ${
										cmdIndex() === idx()
											? 'bg-blue-50 text-blue-800 font-medium'
											: 'text-slate-700 hover:bg-slate-50'
									}`}
								>
									<span>{cmd.label}</span>
									<kbd class="text-[11px] font-mono text-slate-400">{cmd.hint}</kbd>
								</button>
							)}
						</For>
					</Show>
				</div>
			</dialog>

			{/* Main Content Area */}
			<div class="flex-1 min-w-0 flex flex-col">
				{/* Top Bar */}
				<header class="h-14 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4 sticky top-0 z-20">
					<div class="flex items-center gap-3 min-w-0">
						<button
							type="button"
							onClick={() => setMobileNavOpen(true)}
							aria-label="Navigation menu"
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

					<div class="flex items-center gap-2.5 shrink-0">
						<button
							type="button"
							onClick={openCommandPalette}
							class="hidden sm:inline-flex items-center gap-2 px-3 py-1.5 text-xs text-slate-600 bg-slate-100 hover:bg-slate-200/80 border border-slate-200 rounded-md transition-colors cursor-pointer"
						>
							<span>Quick jump</span>
							<kbd class="text-[10px] font-mono text-slate-500">⌘K</kbd>
						</button>
						<button
							type="button"
							disabled={refreshing()}
							aria-busy={refreshing() ? 'true' : 'false'}
							onClick={() => void loadAll()}
							class="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
						>
							{refreshing() ? 'Refreshing…' : 'Refresh state'}
						</button>
					</div>
				</header>

				<main class="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto relative">
					<Show when={loadError()}>
						<div
							role="alert"
							class="mb-6 p-4 text-sm text-red-800 bg-red-50 border border-red-200 rounded-lg"
						>
							Failed to load hub state: {loadError()}
						</div>
					</Show>

					<Show when={!loading() && overview()} fallback={<ViewSkeleton />}>
						{(data) => (
							<Errored
								fallback={(err, reset) => (
									<div
										role="alert"
										class="p-5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-900 space-y-3"
									>
										<div class="font-semibold">Error rendering view</div>
										<div class="font-mono text-xs text-red-800">{toErrorMessage(err())}</div>
										<button
											type="button"
											onClick={() => {
												reset();
												void loadAll();
											}}
											class="px-3 py-1.5 text-xs font-medium text-white bg-red-700 hover:bg-red-800 rounded-md cursor-pointer"
										>
											Reload view
										</button>
									</div>
								)}
							>
								<Show when={visitedTabs().has('overview')}>
									<div
										class={`spa-view ${activeTab() === 'overview' ? '' : 'inactive'}`}
										aria-hidden={activeTab() !== 'overview' ? 'true' : undefined}
										inert={activeTab() !== 'overview' ? true : undefined}
									>
										<OverviewView
											data={data()}
											onRefresh={loadAll}
											onNavigate={(tab) => selectTab(tab as TabId)}
										/>
									</div>
								</Show>

								<Show when={visitedTabs().has('agents')}>
									<div
										class={`spa-view ${activeTab() === 'agents' ? '' : 'inactive'}`}
										aria-hidden={activeTab() !== 'agents' ? 'true' : undefined}
										inert={activeTab() !== 'agents' ? true : undefined}
									>
										<Loading fallback={<ViewSkeleton />}>
											<AgentsView data={data()} onRefresh={loadAll} />
										</Loading>
									</div>
								</Show>

								<Show when={visitedTabs().has('events')}>
									<div
										class={`spa-view ${activeTab() === 'events' ? '' : 'inactive'}`}
										aria-hidden={activeTab() !== 'events' ? 'true' : undefined}
										inert={activeTab() !== 'events' ? true : undefined}
									>
										<Loading fallback={<ViewSkeleton />}>
											<EventLogView
												events={events()}
												sseConnected={sseConnected()}
												chainSummary={data().chainSummary}
												dlpSummary={data().dlpSummary}
											/>
										</Loading>
									</div>
								</Show>

								<Show when={visitedTabs().has('memory')}>
									<div
										class={`spa-view ${activeTab() === 'memory' ? '' : 'inactive'}`}
										aria-hidden={activeTab() !== 'memory' ? 'true' : undefined}
										inert={activeTab() !== 'memory' ? true : undefined}
									>
										<Loading fallback={<ViewSkeleton />}>
											<MemoryHandoffView data={data()} onRefresh={loadAll} />
										</Loading>
									</div>
								</Show>

								<Show when={visitedTabs().has('harnesses')}>
									<div
										class={`spa-view ${activeTab() === 'harnesses' ? '' : 'inactive'}`}
										aria-hidden={activeTab() !== 'harnesses' ? 'true' : undefined}
										inert={activeTab() !== 'harnesses' ? true : undefined}
									>
										<Loading fallback={<ViewSkeleton />}>
											<HarnessesMcpView data={data()} onRefresh={loadAll} />
										</Loading>
									</div>
								</Show>

								<Show when={visitedTabs().has('roadmap')}>
									<div
										class={`spa-view ${activeTab() === 'roadmap' ? '' : 'inactive'}`}
										aria-hidden={activeTab() !== 'roadmap' ? 'true' : undefined}
										inert={activeTab() !== 'roadmap' ? true : undefined}
									>
										<Loading fallback={<ViewSkeleton />}>
											<RoadmapView />
										</Loading>
									</div>
								</Show>

								<Show when={visitedTabs().has('docs')}>
									<div
										class={`spa-view ${activeTab() === 'docs' ? '' : 'inactive'}`}
										aria-hidden={activeTab() !== 'docs' ? 'true' : undefined}
										inert={activeTab() !== 'docs' ? true : undefined}
									>
										<Loading fallback={<ViewSkeleton />}>
											<DocsView />
										</Loading>
									</div>
								</Show>
							</Errored>
						)}
					</Show>
				</main>
			</div>
		</div>
	);
}
