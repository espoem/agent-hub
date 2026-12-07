import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { ProdCouncilIdea } from '../../core/thinkTankRound2Data';
import type { CouncilIdea } from '../../core/types';
import {
	type Council5Response,
	fetchCouncil5,
	fetchRoadmap,
	fetchThinkTankRound2,
	isAbortError,
	type RoadmapResponse,
	type ThinkTankRound2Response,
	toErrorMessage,
} from '../api';

const CATEGORIES = [
	'all',
	'Handoff & Memory',
	'Routing & Fallback',
	'Security & Sandbox',
	'MCP & Harnesses',
	'Observability & FinOps',
	'Collaboration & Workflow',
] as const;

const PROD_CATEGORIES = [
	'all',
	'Production Reliability & HA',
	'Security, RBAC & Compliance',
	'Sandbox & Isolation v2',
	'Observability, SLO & FinOps',
	'Orchestration & Distribution',
	'DX, Enterprise Integration & Governance',
] as const;

const EFFORTS = ['all', 'S', 'M', 'L'] as const;

export function RoadmapView() {
	const [subView, setSubView] = createSignal<'roadmap' | 'thinktank2' | 'council5' | 'council7'>(
		'roadmap',
	);
	const [roadmap, setRoadmap] = createSignal<RoadmapResponse | null>(null);
	const [thinkTank2, setThinkTank2] = createSignal<ThinkTankRound2Response | null>(null);
	const [council5, setCouncil5] = createSignal<Council5Response | null>(null);
	const [category, setCategory] = createSignal<string>('all');
	const [effortFilter, setEffortFilter] = createSignal<string>('all');
	const [sortBy, setSortBy] = createSignal<'composite' | 'importance' | 'feasibility'>('composite');
	const [search, setSearch] = createSignal('');
	const [expandedId, setExpandedId] = createSignal<string | null>(null);

	const [prodCategory, setProdCategory] = createSignal<string>('all');
	const [prodEffort, setProdEffort] = createSignal<string>('all');
	const [prodSortBy, setProdSortBy] = createSignal<'composite' | 'importance' | 'feasibility'>(
		'composite',
	);
	const [prodSearch, setProdSearch] = createSignal('');
	const [expandedProdId, setExpandedProdId] = createSignal<string | null>(null);
	const [loadError, setLoadError] = createSignal<string | null>(null);

	createEffect(
		() => true,
		() => {
			const controller = new AbortController();
			setLoadError(null);
			void Promise.all([
				fetchRoadmap(controller.signal),
				fetchThinkTankRound2(controller.signal),
				fetchCouncil5(controller.signal),
			])
				.then(([rm, tt2, c5]) => {
					setRoadmap(rm);
					setThinkTank2(tt2);
					setCouncil5(c5);
					setExpandedId((prev) => prev ?? rm.ideas[0]?.id ?? null);
					setExpandedProdId((prev) => prev ?? tt2.ideas[0]?.id ?? null);
				})
				.catch((err) => {
					if (isAbortError(err)) return;
					setLoadError(toErrorMessage(err));
				});
			return () => controller.abort();
		},
	);

	const implementedCount = createMemo(
		() => (roadmap()?.ideas ?? []).filter((i) => i.implemented).length,
	);

	const filteredIdeas = createMemo<CouncilIdea[]>(() => {
		const data = roadmap();
		if (!data) return [];
		const cat = category();
		const eff = effortFilter();
		const q = search().trim().toLowerCase();
		const list = data.ideas.filter((idea) => {
			if (cat !== 'all' && idea.category !== cat) return false;
			if (eff !== 'all' && idea.effort !== eff) return false;
			if (q) {
				const hay =
					`${idea.title} ${idea.description} ${idea.verdict} ${idea.category}`.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});

		const mode = sortBy();
		return list.toSorted((a, b) => {
			if (mode === 'importance')
				return b.importance - a.importance || b.feasibility - a.feasibility;
			if (mode === 'feasibility')
				return b.feasibility - a.feasibility || b.importance - a.importance;
			return b.compositeScore - a.compositeScore;
		});
	});

	const filteredProdIdeas = createMemo<ProdCouncilIdea[]>(() => {
		const data = thinkTank2();
		if (!data) return [];
		const cat = prodCategory();
		const eff = prodEffort();
		const q = prodSearch().trim().toLowerCase();
		const list = data.ideas.filter((idea) => {
			if (cat !== 'all' && idea.category !== cat) return false;
			if (eff !== 'all' && idea.effort !== eff) return false;
			if (q) {
				const hay =
					`${idea.title} ${idea.description} ${idea.productionImpact} ${idea.verdict} ${idea.category} ${idea.targetLayer}`.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});

		const mode = prodSortBy();
		return list.toSorted((a, b) => {
			if (mode === 'importance')
				return b.importance - a.importance || b.feasibility - a.feasibility;
			if (mode === 'feasibility')
				return b.feasibility - a.feasibility || b.importance - a.importance;
			return b.compositeScore - a.compositeScore;
		});
	});

	return (
		<div class="space-y-6">
			<Show when={loadError()}>
				<div
					role="alert"
					class="p-3.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md"
				>
					Failed to load roadmap: {loadError()}
				</div>
			</Show>

			{/* Top Sub-View Switch */}
			<div class="flex flex-wrap items-center justify-between gap-4">
				<div
					role="tablist"
					aria-label="Roadmap, Think Tank Round 2, and agent review views"
					class="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-md w-fit"
				>
					<button
						type="button"
						role="tab"
						aria-selected={subView() === 'roadmap' ? 'true' : 'false'}
						onClick={() => setSubView('roadmap')}
						class={`px-3.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
							subView() === 'roadmap'
								? 'bg-white text-slate-900 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'
						}`}
					>
						Roadmap v1 ({implementedCount()}/30 done)
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={subView() === 'thinktank2' ? 'true' : 'false'}
						onClick={() => setSubView('thinktank2')}
						class={`px-3.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
							subView() === 'thinktank2'
								? 'bg-white text-slate-900 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'
						}`}
					>
						Think Tank — Round 2 (30 Production)
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={subView() === 'council7' ? 'true' : 'false'}
						onClick={() => setSubView('council7')}
						class={`px-3.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
							subView() === 'council7'
								? 'bg-white text-slate-900 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'
						}`}
					>
						7-Agent Architecture Review
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={subView() === 'council5' ? 'true' : 'false'}
						onClick={() => setSubView('council5')}
						class={`px-3.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
							subView() === 'council5'
								? 'bg-white text-slate-900 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'
						}`}
					>
						5-Agent Design Review (UX &amp; Stories)
					</button>
				</div>

				<span class="text-xs font-mono text-emerald-700 font-medium">
					v1: {implementedCount()}/30 done · Round 2: 30 production proposals
				</span>
			</div>

			{/* Sub-view 1: 30 Ideas Roadmap */}
			<Show when={subView() === 'roadmap'}>
				<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
					<div class="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-slate-100">
						<div>
							<h2 class="text-base font-semibold text-slate-900">
								30 Feature Proposals — Multi-Agent Review Scoring
							</h2>
							<p class="text-xs text-slate-500 mt-0.5">
								Synced with <span class="font-mono text-slate-700">ROADMAP_30_IDEAS.md</span> ·
								composite score = 0.6 × Importance + 0.4 × Feasibility
							</p>
						</div>
						<div class="text-xs font-mono text-slate-600 whitespace-nowrap shrink-0 tabular-nums">
							Showing {filteredIdeas().length} / 30 · Done {implementedCount()} (S + M + L)
						</div>
					</div>

					<Show when={roadmap()}>
						{(rm) => (
							<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
								<For each={rm().council}>
									{(member, idx) => (
										<div class="border border-slate-200 rounded-md p-3.5 bg-slate-50/50">
											<div class="text-xs font-mono text-slate-500">Reviewer {idx() + 1}</div>
											<div class="text-sm font-semibold text-slate-900 mt-0.5">{member.name}</div>
											<p class="text-xs text-slate-600 mt-1 leading-relaxed">{member.focus}</p>
										</div>
									)}
								</For>
							</div>
						)}
					</Show>

					{/* Controls */}
					<div class="pt-2 flex flex-col gap-3">
						<div class="flex flex-wrap gap-1.5">
							<For each={CATEGORIES}>
								{(cat) => (
									<button
										type="button"
										onClick={() => setCategory(cat)}
										class={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
											category() === cat
												? 'bg-blue-700 text-white'
												: 'bg-slate-100 text-slate-700 hover:bg-slate-200'
										}`}
									>
										{cat === 'all' ? 'All categories' : cat}
									</button>
								)}
							</For>
						</div>

						<div class="flex flex-col sm:flex-row gap-2.5 items-stretch sm:items-center justify-between">
							<fieldset class="flex items-center gap-1 p-1 bg-slate-100 rounded-md w-fit border-0 m-0">
								<legend class="sr-only">Effort filter</legend>
								<For each={EFFORTS}>
									{(eff) => (
										<button
											type="button"
											onClick={() => setEffortFilter(eff)}
											class={`px-2.5 py-1 text-xs font-medium rounded transition-colors cursor-pointer ${
												effortFilter() === eff
													? 'bg-white text-slate-900 shadow-xs'
													: 'text-slate-600 hover:text-slate-900'
											}`}
										>
											{eff === 'all' ? 'All' : `${eff} (Done)`}
										</button>
									)}
								</For>
							</fieldset>

							<div class="flex flex-col sm:flex-row gap-2.5">
								<label for="roadmap-sort" class="sr-only">
									Sort proposals by
								</label>
								<select
									id="roadmap-sort"
									value={sortBy()}
									onChange={(e) =>
										setSortBy(e.currentTarget.value as 'composite' | 'importance' | 'feasibility')
									}
									class="h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-800"
								>
									<option value="composite">Sort: Priority Score</option>
									<option value="importance">Sort: Importance</option>
									<option value="feasibility">Sort: Feasibility</option>
								</select>

								<label for="roadmap-search" class="sr-only">
									Search 30 proposals
								</label>
								<input
									id="roadmap-search"
									type="search"
									value={search()}
									onInput={(e) => setSearch(e.currentTarget.value)}
									placeholder="Search proposals..."
									class="h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
								/>
							</div>
						</div>
					</div>
				</section>

				{/* Ranked Table */}
				<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
					<div class="overflow-x-auto">
						<table class="w-full text-left border-collapse">
							<thead>
								<tr class="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
									<th class="py-2.5 px-4 w-12">#</th>
									<th class="py-2.5 px-4">Feature Proposal</th>
									<th class="py-2.5 px-4">Category</th>
									<th class="py-2.5 px-4 text-right">Importance</th>
									<th class="py-2.5 px-4 text-right">Feasibility</th>
									<th class="py-2.5 px-4 text-right">Score</th>
									<th class="py-2.5 px-4 text-center">Effort</th>
									<th class="py-2.5 px-4">Status</th>
									<th class="py-2.5 px-4 text-right">Votes</th>
								</tr>
							</thead>
							<tbody class="divide-y divide-slate-100 text-sm">
								<For each={filteredIdeas()} keyed={(idea) => idea.id}>
									{(idea) => (
										<>
											<tr class="hover:bg-slate-50">
												<td class="py-3 px-4 font-mono text-xs text-slate-500 tabular-nums">
													{idea().rank}.
												</td>
												<td class="py-3 px-4">
													<div class="font-medium text-slate-900">{idea().title}</div>
													<div class="text-xs text-slate-500 mt-0.5">{idea().verdict}</div>
												</td>
												<td class="py-3 px-4 text-xs text-slate-600 whitespace-nowrap">
													{idea().category}
												</td>
												<td class="py-3 px-4 text-right font-mono text-xs text-slate-800 tabular-nums">
													{idea().importance.toFixed(1)}
												</td>
												<td class="py-3 px-4 text-right font-mono text-xs text-slate-800 tabular-nums">
													{idea().feasibility.toFixed(1)}
												</td>
												<td class="py-3 px-4 text-right font-mono text-xs font-semibold text-blue-700 tabular-nums">
													{idea().compositeScore.toFixed(2)}
												</td>
												<td class="py-3 px-4 text-center font-mono text-xs text-slate-600">
													{idea().effort}
												</td>
												<td class="py-3 px-4 text-xs whitespace-nowrap">
													<span
														class={
															idea().implemented ? 'font-medium text-emerald-700' : 'text-slate-400'
														}
													>
														{idea().implemented ? 'Done' : 'Planned'}
													</span>
												</td>
												<td class="py-3 px-4 text-right whitespace-nowrap">
													<button
														type="button"
														onClick={() =>
															setExpandedId(expandedId() === idea().id ? null : idea().id)
														}
														class="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
													>
														{expandedId() === idea().id ? 'Hide' : 'Details'}
													</button>
												</td>
											</tr>
											<Show when={expandedId() === idea().id}>
												<tr class="bg-slate-50">
													<td colspan={9} class="px-6 py-4 space-y-3">
														<p class="text-xs text-slate-700 leading-relaxed">
															{idea().description}
														</p>
														<div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
															<div class="bg-white border border-slate-200 rounded p-2.5">
																<div class="text-slate-500">Architect</div>
																<div class="text-slate-900 mt-0.5">
																	I {idea().councilVotes.architect.importance.toFixed(1)} · F{' '}
																	{idea().councilVotes.architect.feasibility.toFixed(1)}
																</div>
															</div>
															<div class="bg-white border border-slate-200 rounded p-2.5">
																<div class="text-slate-500">Security</div>
																<div class="text-slate-900 mt-0.5">
																	I {idea().councilVotes.security.importance.toFixed(1)} · F{' '}
																	{idea().councilVotes.security.feasibility.toFixed(1)}
																</div>
															</div>
															<div class="bg-white border border-slate-200 rounded p-2.5">
																<div class="text-slate-500">DX &amp; Harness</div>
																<div class="text-slate-900 mt-0.5">
																	I {idea().councilVotes.dx.importance.toFixed(1)} · F{' '}
																	{idea().councilVotes.dx.feasibility.toFixed(1)}
																</div>
															</div>
															<div class="bg-white border border-slate-200 rounded p-2.5">
																<div class="text-slate-500">FinOps &amp; Perf</div>
																<div class="text-slate-900 mt-0.5">
																	I {idea().councilVotes.finops.importance.toFixed(1)} · F{' '}
																	{idea().councilVotes.finops.feasibility.toFixed(1)}
																</div>
															</div>
														</div>
													</td>
												</tr>
											</Show>
										</>
									)}
								</For>
							</tbody>
						</table>
					</div>
				</section>
			</Show>

			{/* Sub-view 1b: Think Tank Round 2 — 30 Production Proposals */}
			<Show when={subView() === 'thinktank2'}>
				<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
					<div class="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-slate-100">
						<div>
							<h2 class="text-base font-semibold text-slate-900">
								Think Tank — Round 2: 30 Production Hardening &amp; Scale Proposals (v2.1 – v3.0)
							</h2>
							<p class="text-xs text-slate-500 mt-0.5">
								Synced with <span class="font-mono text-slate-700">docs/THINK_TANK_ROUND_2.md</span>{' '}
								· focused on HA, zero-trust security, SLOs, sandbox v2, and enterprise integrations
							</p>
						</div>
						<div class="text-xs font-mono text-slate-600 whitespace-nowrap shrink-0 tabular-nums">
							Showing {filteredProdIdeas().length} / 30 · Production backlog
						</div>
					</div>

					<Show when={thinkTank2()}>
						{(tt2) => (
							<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
								<For each={tt2().council} keyed={(m) => m.id}>
									{(member, idx) => (
										<div class="border border-slate-200 rounded-md p-3.5 bg-slate-50/50">
											<div class="text-xs font-mono text-slate-500">
												Production Reviewer {idx() + 1}
											</div>
											<div class="text-sm font-semibold text-slate-900 mt-0.5">{member().name}</div>
											<p class="text-xs text-slate-600 mt-1 leading-relaxed">{member().focus}</p>
										</div>
									)}
								</For>
							</div>
						)}
					</Show>

					<div class="pt-2 flex flex-col gap-3">
						<div class="flex flex-wrap gap-1.5">
							<For each={PROD_CATEGORIES}>
								{(cat) => (
									<button
										type="button"
										onClick={() => setProdCategory(cat)}
										class={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
											prodCategory() === cat
												? 'bg-blue-700 text-white'
												: 'bg-slate-100 text-slate-700 hover:bg-slate-200'
										}`}
									>
										{cat === 'all' ? 'All production pillars' : cat}
									</button>
								)}
							</For>
						</div>

						<div class="flex flex-col sm:flex-row gap-2.5 items-stretch sm:items-center justify-between">
							<fieldset class="flex items-center gap-1 p-1 bg-slate-100 rounded-md w-fit border-0 m-0">
								<legend class="sr-only">Production proposal effort filter</legend>
								<For each={EFFORTS}>
									{(eff) => (
										<button
											type="button"
											onClick={() => setProdEffort(eff)}
											class={`px-2.5 py-1 text-xs font-medium rounded transition-colors cursor-pointer ${
												prodEffort() === eff
													? 'bg-white text-slate-900 shadow-xs'
													: 'text-slate-600 hover:text-slate-900'
											}`}
										>
											{eff === 'all' ? 'All' : `Effort ${eff}`}
										</button>
									)}
								</For>
							</fieldset>

							<div class="flex flex-col sm:flex-row gap-2.5">
								<label for="prod-sort" class="sr-only">
									Sort production proposals by
								</label>
								<select
									id="prod-sort"
									value={prodSortBy()}
									onChange={(e) =>
										setProdSortBy(
											e.currentTarget.value as 'composite' | 'importance' | 'feasibility',
										)
									}
									class="h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-800"
								>
									<option value="composite">Sort: Priority Score</option>
									<option value="importance">Sort: Importance</option>
									<option value="feasibility">Sort: Feasibility</option>
								</select>

								<label for="prod-search" class="sr-only">
									Search 30 production proposals
								</label>
								<input
									id="prod-search"
									type="search"
									value={prodSearch()}
									onInput={(e) => setProdSearch(e.currentTarget.value)}
									placeholder="Search (e.g. mTLS, PITR, Vault, SLO)..."
									class="h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
								/>
							</div>
						</div>
					</div>
				</section>

				<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
					<div class="overflow-x-auto">
						<table class="w-full text-left border-collapse">
							<thead>
								<tr class="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
									<th class="py-2.5 px-4 w-12">#</th>
									<th class="py-2.5 px-4">Production Proposal</th>
									<th class="py-2.5 px-4">Pillar</th>
									<th class="py-2.5 px-4 text-right">Importance</th>
									<th class="py-2.5 px-4 text-right">Feasibility</th>
									<th class="py-2.5 px-4 text-right">Score</th>
									<th class="py-2.5 px-4 text-center">Effort</th>
									<th class="py-2.5 px-4 text-right">Details</th>
								</tr>
							</thead>
							<tbody class="divide-y divide-slate-100 text-sm">
								<For each={filteredProdIdeas()} keyed={(idea) => idea.id}>
									{(idea) => (
										<>
											<tr class="hover:bg-slate-50">
												<td class="py-3 px-4 font-mono text-xs text-slate-500 tabular-nums">
													{idea().rank}.
												</td>
												<td class="py-3 px-4">
													<div class="font-medium text-slate-900">{idea().title}</div>
													<div class="text-xs text-slate-500 mt-0.5">{idea().verdict}</div>
												</td>
												<td class="py-3 px-4 text-xs text-slate-600 whitespace-nowrap">
													{idea().category}
												</td>
												<td class="py-3 px-4 text-right font-mono text-xs text-slate-800 tabular-nums">
													{idea().importance.toFixed(1)}
												</td>
												<td class="py-3 px-4 text-right font-mono text-xs text-slate-800 tabular-nums">
													{idea().feasibility.toFixed(1)}
												</td>
												<td class="py-3 px-4 text-right font-mono text-xs font-semibold text-blue-700 tabular-nums">
													{idea().compositeScore.toFixed(2)}
												</td>
												<td class="py-3 px-4 text-center font-mono text-xs text-slate-600">
													{idea().effort}
												</td>
												<td class="py-3 px-4 text-right whitespace-nowrap">
													<button
														type="button"
														onClick={() =>
															setExpandedProdId(expandedProdId() === idea().id ? null : idea().id)
														}
														class="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
													>
														{expandedProdId() === idea().id ? 'Hide' : 'Details'}
													</button>
												</td>
											</tr>
											<Show when={expandedProdId() === idea().id}>
												<tr class="bg-slate-50">
													<td colspan={8} class="px-6 py-4 space-y-3">
														<p class="text-xs text-slate-700 leading-relaxed">
															{idea().description}
														</p>
														<div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
															<span>
																<strong class="font-semibold text-slate-800">
																	Production Impact:{' '}
																</strong>
																{idea().productionImpact}
															</span>
															<span class="font-mono text-slate-500">
																Target Layer: {idea().targetLayer}
															</span>
														</div>
														<div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
															<div class="bg-white border border-slate-200 rounded p-2.5">
																<div class="text-slate-500">HA Architect</div>
																<div class="text-slate-900 mt-0.5">
																	I {idea().councilVotes.reliability.importance.toFixed(1)} · F{' '}
																	{idea().councilVotes.reliability.feasibility.toFixed(1)}
																</div>
															</div>
															<div class="bg-white border border-slate-200 rounded p-2.5">
																<div class="text-slate-500">Security &amp; RBAC</div>
																<div class="text-slate-900 mt-0.5">
																	I {idea().councilVotes.security.importance.toFixed(1)} · F{' '}
																	{idea().councilVotes.security.feasibility.toFixed(1)}
																</div>
															</div>
															<div class="bg-white border border-slate-200 rounded p-2.5">
																<div class="text-slate-500">SRE &amp; Platform</div>
																<div class="text-slate-900 mt-0.5">
																	I {idea().councilVotes.sre.importance.toFixed(1)} · F{' '}
																	{idea().councilVotes.sre.feasibility.toFixed(1)}
																</div>
															</div>
															<div class="bg-white border border-slate-200 rounded p-2.5">
																<div class="text-slate-500">Product &amp; FinOps</div>
																<div class="text-slate-900 mt-0.5">
																	I {idea().councilVotes.productFinops.importance.toFixed(1)} · F{' '}
																	{idea().councilVotes.productFinops.feasibility.toFixed(1)}
																</div>
															</div>
														</div>
													</td>
												</tr>
											</Show>
										</>
									)}
								</For>
							</tbody>
						</table>
					</div>
				</section>
			</Show>

			{/* Sub-view 2: 5-Agent Design Review (UX & User Stories) */}
			<Show when={subView() === 'council5' && council5()}>
				{(c5) => (
					<div class="space-y-6">
						{/* 5 Review Agents */}
						<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
							<div class="pb-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
								<div>
									<h2 class="text-base font-semibold text-slate-900">
										5-Agent Design Review — Interface Decisions &amp; User Stories
									</h2>
									<p class="text-xs text-slate-500 mt-0.5">
										Documented in <span class="font-mono text-slate-700">{c5().file}</span> · covers
										all 13 small-effort implemented features
									</p>
								</div>
								<span class="text-xs font-mono text-emerald-700 font-medium">
									5/5 Consensus Reached
								</span>
							</div>

							<div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3.5">
								<For each={c5().agents} keyed={(a) => a.id}>
									{(agent, idx) => (
										<div class="border border-slate-200 rounded-md p-3.5 bg-slate-50/50 space-y-1">
											<div class="text-xs font-mono text-slate-500">Agent {idx() + 1}</div>
											<div class="text-sm font-semibold text-slate-900">{agent().name}</div>
											<div class="text-xs font-medium text-blue-700">{agent().role}</div>
											<p class="text-xs text-slate-600 leading-relaxed pt-1">{agent().stance}</p>
										</div>
									)}
								</For>
							</div>
						</section>

						{/* UX Architecture Decisions */}
						<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
							<div class="px-6 py-4 border-b border-slate-200">
								<h2 class="text-base font-semibold text-slate-900">
									Interface Architecture Decisions
								</h2>
								<p class="text-xs text-slate-500 mt-0.5">
									How the 5-Agent Design Review integrated 13 capabilities without breaking the
									6-section information architecture
								</p>
							</div>

							<div class="divide-y divide-slate-100">
								<For each={c5().decisions} keyed={(d) => d.id}>
									{(dec) => (
										<article class="px-6 py-4 space-y-2">
											<div class="flex flex-wrap items-center justify-between gap-2">
												<h3 class="text-sm font-semibold text-slate-900">{dec().topic}</h3>
												<span class="text-xs font-mono text-slate-500">{dec().surface}</span>
											</div>
											<p class="text-xs text-slate-700 leading-relaxed">{dec().consensus}</p>
											<div class="text-xs text-slate-600 bg-slate-50 border border-slate-200/80 rounded-md p-2.5">
												<span class="font-medium text-slate-800">Resolved Disagreement: </span>
												{dec().dissentResolved}
											</div>
										</article>
									)}
								</For>
							</div>
						</section>

						{/* Approved User Stories */}
						<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
							<div class="px-6 py-4 border-b border-slate-200">
								<h2 class="text-base font-semibold text-slate-900">
									Approved User Stories &amp; Acceptance Criteria
								</h2>
							</div>

							<div class="divide-y divide-slate-100">
								<For each={c5().userStories} keyed={(s) => s.id}>
									{(us) => (
										<article class="px-6 py-4 space-y-2.5">
											<div class="flex flex-wrap items-center justify-between gap-2">
												<div class="text-xs font-semibold text-slate-900">{us().persona}</div>
												<span class="text-xs font-medium text-emerald-700">
													{us().councilApproval}
												</span>
											</div>

											<p class="text-sm text-slate-800 leading-relaxed">{us().story}</p>

											<div class="text-xs text-slate-500">
												Surface: <span class="font-medium text-slate-700">{us().uiSurface}</span>
											</div>

											<ul class="space-y-1 text-xs text-slate-700 list-disc pl-5">
												<For each={us().acceptanceCriteria}>{(crit) => <li>{crit}</li>}</For>
											</ul>
										</article>
									)}
								</For>
							</div>
						</section>
					</div>
				)}
			</Show>

			{/* Sub-view 3: 7-Agent Architecture Review */}
			<Show when={subView() === 'council7' && council5()}>
				{(c5) => (
					<div class="space-y-6">
						<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
							<div class="pb-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
								<div>
									<h2 class="text-base font-semibold text-slate-900">
										7-Agent Architecture Review — Isolation, DAG &amp; A2A Federation
									</h2>
									<p class="text-xs text-slate-500 mt-0.5">
										Covers the Hierarchical DAG Orchestrator, A2A Multi-Hub Federation, and
										Configurable Sandbox Backends (srt, Microsandbox, Docker/Podman)
									</p>
								</div>
								<span class="text-xs font-mono text-emerald-700 font-medium">
									7/7 Consensus Reached
								</span>
							</div>

							<div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3.5">
								<For each={c5().council7Agents ?? []} keyed={(a) => a.id}>
									{(agent, idx) => (
										<div class="border border-slate-200 rounded-md p-3.5 bg-slate-50/50 space-y-1">
											<div class="text-xs font-mono text-slate-500">Agent {idx() + 1}</div>
											<div class="text-sm font-semibold text-slate-900">{agent().name}</div>
											<div class="text-xs font-medium text-blue-700">{agent().role}</div>
											<p class="text-xs text-slate-600 leading-relaxed pt-1">{agent().stance}</p>
										</div>
									)}
								</For>
							</div>
						</section>

						<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
							<div class="px-6 py-4 border-b border-slate-200">
								<h2 class="text-base font-semibold text-slate-900">
									Architectural Decisions (7-Agent Review)
								</h2>
							</div>
							<div class="divide-y divide-slate-100">
								<For each={c5().council7Decisions ?? []} keyed={(d) => d.id}>
									{(dec) => (
										<article class="px-6 py-4 space-y-2">
											<div class="flex flex-wrap items-center justify-between gap-2">
												<h3 class="text-sm font-semibold text-slate-900">{dec().topic}</h3>
												<span class="text-xs font-mono text-slate-500">{dec().surface}</span>
											</div>
											<p class="text-xs text-slate-700 leading-relaxed">{dec().consensus}</p>
											<div class="text-xs text-slate-600 bg-slate-50 border border-slate-200/80 rounded-md p-2.5">
												<span class="font-medium text-slate-800">Resolved Disagreement: </span>
												{dec().dissentResolved}
											</div>
										</article>
									)}
								</For>
							</div>
						</section>

						<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
							<div class="px-6 py-4 border-b border-slate-200">
								<h2 class="text-base font-semibold text-slate-900">
									Approved Large-Scope User Stories
								</h2>
							</div>
							<div class="divide-y divide-slate-100">
								<For each={c5().council7Stories ?? []} keyed={(s) => s.id}>
									{(us) => (
										<article class="px-6 py-4 space-y-2.5">
											<div class="flex flex-wrap items-center justify-between gap-2">
												<div class="text-xs font-semibold text-slate-900">{us().persona}</div>
												<span class="text-xs font-medium text-emerald-700">
													{us().councilApproval}
												</span>
											</div>
											<p class="text-sm text-slate-800 leading-relaxed">{us().story}</p>
											<div class="text-xs text-slate-500">
												Surface: <span class="font-medium text-slate-700">{us().uiSurface}</span>
											</div>
											<ul class="space-y-1 text-xs text-slate-700 list-disc pl-5">
												<For each={us().acceptanceCriteria}>{(crit) => <li>{crit}</li>}</For>
											</ul>
										</article>
									)}
								</For>
							</div>
						</section>
					</div>
				)}
			</Show>
		</div>
	);
}
