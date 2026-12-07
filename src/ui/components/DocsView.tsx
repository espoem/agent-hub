import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { RunbookIncident } from '../../core/docsData';
import { type DocsBundleResponse, fetchDocsBundle, isAbortError, toErrorMessage } from '../api';
import { MermaidDiagram } from './MermaidDiagram';

type DocsTab = 'architecture' | 'runbook' | 'guide';
type SeverityFilter = 'all' | 'P1' | 'P2' | 'P3';

function InlineProse(props: { text: string }) {
	const parts = () => props.text.split(/(`[^`]+`)/g).filter((part) => part.length > 0);
	return (
		<For each={parts()}>
			{(part) => (
				<Show when={part.startsWith('`') && part.endsWith('`') && part.length > 2} fallback={part}>
					<code class="font-mono text-[11px] bg-slate-100 text-slate-800 px-1 py-0.5 rounded">
						{part.slice(1, -1)}
					</code>
				</Show>
			)}
		</For>
	);
}

export function DocsView() {
	const [subTab, setSubTab] = createSignal<DocsTab>('architecture');
	const [bundle, setBundle] = createSignal<DocsBundleResponse | null>(null);
	const [loadError, setLoadError] = createSignal<string | null>(null);
	const [severityFilter, setSeverityFilter] = createSignal<SeverityFilter>('all');
	const [incidentSearch, setIncidentSearch] = createSignal('');
	const [copiedCmd, setCopiedCmd] = createSignal<string | null>(null);

	createEffect(
		() => true,
		() => {
			const controller = new AbortController();
			setLoadError(null);
			void fetchDocsBundle(controller.signal)
				.then((data) => setBundle(data))
				.catch((err) => {
					if (isAbortError(err)) return;
					setLoadError(toErrorMessage(err));
				});
			return () => controller.abort();
		},
	);

	const filteredIncidents = createMemo<RunbookIncident[]>(() => {
		const data = bundle();
		if (!data) return [];
		const sev = severityFilter();
		const q = incidentSearch().trim().toLowerCase();
		return data.runbookIncidents.filter((inc) => {
			if (sev !== 'all' && inc.severity !== sev) return false;
			if (!q) return true;
			const hay = [
				inc.id,
				inc.title,
				inc.prevention,
				...inc.symptoms,
				...inc.diagnostics,
				...inc.remediation,
			]
				.join(' ')
				.toLowerCase();
			return hay.includes(q);
		});
	});

	const copyCommand = async (cmd: string) => {
		try {
			await navigator.clipboard.writeText(cmd);
			setCopiedCmd(cmd);
			setTimeout(() => {
				if (copiedCmd() === cmd) setCopiedCmd(null);
			}, 1800);
		} catch {
			setCopiedCmd(null);
		}
	};

	return (
		<div class="space-y-6">
			<Show when={loadError()}>
				<div
					role="alert"
					class="p-3.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md"
				>
					Failed to load documentation: {loadError()}
				</div>
			</Show>

			{/* Top Sub-View Switch */}
			<div class="flex flex-wrap items-center justify-between gap-4">
				<div
					role="tablist"
					aria-label="Documentation switcher for architecture, runbook, and user guide"
					class="flex items-center gap-1 p-1 bg-slate-200/70 rounded-md w-fit"
				>
					<button
						type="button"
						role="tab"
						aria-selected={subTab() === 'architecture' ? 'true' : 'false'}
						onClick={() => setSubTab('architecture')}
						class={`px-3.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
							subTab() === 'architecture'
								? 'bg-white text-slate-900 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'
						}`}
					>
						Architecture (6 Mermaid diagrams)
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={subTab() === 'runbook' ? 'true' : 'false'}
						onClick={() => setSubTab('runbook')}
						class={`px-3.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
							subTab() === 'runbook'
								? 'bg-white text-slate-900 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'
						}`}
					>
						Operational Runbook
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={subTab() === 'guide' ? 'true' : 'false'}
						onClick={() => setSubTab('guide')}
						class={`px-3.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
							subTab() === 'guide'
								? 'bg-white text-slate-900 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'
						}`}
					>
						User Guide
					</button>
				</div>

				<Show when={bundle()}>
					{(b) => (
						<span class="text-xs font-mono text-slate-600">
							Synced with docs/*.md · Version {b().generatedForVersion}
						</span>
					)}
				</Show>
			</div>

			<Show
				when={bundle()}
				fallback={
					<div class="space-y-4">
						<div class="h-28 bg-white border border-slate-200 rounded-lg animate-pulse" />
						<div class="h-72 bg-white border border-slate-200 rounded-lg animate-pulse" />
					</div>
				}
			>
				{(b) => (
					<>
						{/* Markdown Deliverables Reference Strip */}
						<section class="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
							<div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
								<h2 class="text-sm font-semibold text-slate-900">
									Repository Markdown Documentation
								</h2>
								<span class="text-xs text-slate-500">
									4 synchronized files ready for git and internal wikis
								</span>
							</div>
							<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
								<For each={b().markdownFiles} keyed={(f) => f.path}>
									{(file) => (
										<div class="border border-slate-200 rounded-md p-3.5 bg-slate-50/50 space-y-1">
											<div class="text-xs font-mono text-blue-700 font-medium">{file().path}</div>
											<div class="text-xs font-semibold text-slate-900">{file().title}</div>
											<p class="text-xs text-slate-600 leading-relaxed">{file().description}</p>
										</div>
									)}
								</For>
							</div>
						</section>

						{/* Tab 1: Architecture + Live Mermaid Diagrams */}
						<Show when={subTab() === 'architecture'}>
							<div class="space-y-6">
								<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
									<div class="pb-3 border-b border-slate-100">
										<h2 class="text-base font-semibold text-slate-900">
											Key Architectural Principles
										</h2>
										<p class="text-xs text-slate-500 mt-0.5">
											Principles enforced across the orchestration core, sandboxes, and SQLite WAL
											persistence
										</p>
									</div>
									<div class="grid grid-cols-1 md:grid-cols-2 gap-4">
										<For each={b().architecturePrinciples} keyed={(p) => p.title}>
											{(item) => (
												<div class="border border-slate-200 rounded-md p-4 bg-slate-50/50 space-y-1">
													<h3 class="text-sm font-semibold text-slate-900">{item().title}</h3>
													<p class="text-xs text-slate-600 leading-relaxed">{item().detail}</p>
												</div>
											)}
										</For>
									</div>
								</section>

								<For each={b().architectureDiagrams} keyed={(d) => d.id}>
									{(diagram) => (
										<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
											<div class="pb-3 border-b border-slate-100">
												<div class="text-xs text-slate-500">
													{diagram().number}. · {diagram().subtitle}
												</div>
												<h3 class="text-base font-semibold text-slate-900 mt-0.5">
													{diagram().title}
												</h3>
												<p class="text-xs text-slate-600 mt-1 leading-relaxed">
													{diagram().description}
												</p>
											</div>

											<MermaidDiagram
												id={diagram().id}
												title={diagram().title}
												code={diagram().mermaid}
											/>

											<ul class="space-y-1.5 text-xs text-slate-700 list-disc pl-5 pt-1">
												<For each={diagram().keyTakeaways}>{(point) => <li>{point}</li>}</For>
											</ul>
										</section>
									)}
								</For>
							</div>
						</Show>

						{/* Tab 2: Operational SRE Runbook */}
						<Show when={subTab() === 'runbook'}>
							<div class="space-y-6">
								{/* Standard Operating Procedures */}
								<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
									<div class="pb-3 border-b border-slate-100">
										<h2 class="text-base font-semibold text-slate-900">
											Standard Operating Procedures &amp; Health Checks
										</h2>
										<p class="text-xs text-slate-500 mt-0.5">
											Full text including environment variables and upgrade checklist is in{' '}
											<span class="font-mono text-slate-700">docs/RUNBOOK.md</span>
										</p>
									</div>

									<div class="space-y-5">
										<For each={b().runbookChecks} keyed={(s) => s.id}>
											{(sec) => (
												<div class="space-y-2.5">
													<div>
														<h3 class="text-sm font-semibold text-slate-900">{sec().title}</h3>
														<p class="text-xs text-slate-500">{sec().summary}</p>
													</div>
													<div class="divide-y divide-slate-100 border border-slate-200 rounded-md">
														<For each={sec().commands}>
															{(cmd) => (
																<div class="p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
																	<div class="space-y-1 min-w-0">
																		<div class="text-xs font-medium text-slate-800">
																			{cmd.label}
																		</div>
																		<pre class="text-xs font-mono text-slate-900 bg-slate-50 border border-slate-200 rounded px-2.5 py-1.5 overflow-x-auto">
																			<code>{cmd.command}</code>
																		</pre>
																		<div class="text-xs text-slate-500">{cmd.note}</div>
																	</div>
																	<button
																		type="button"
																		onClick={() => void copyCommand(cmd.command)}
																		class="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded whitespace-nowrap shrink-0 self-start lg:self-center cursor-pointer"
																	>
																		{copiedCmd() === cmd.command ? 'Copied' : 'Copy'}
																	</button>
																</div>
															)}
														</For>
													</div>
												</div>
											)}
										</For>
									</div>
								</section>

								{/* Incident Playbooks */}
								<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
									<div class="p-6 border-b border-slate-200 space-y-4">
										<div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
											<div>
												<h2 class="text-base font-semibold text-slate-900">Incident Playbooks</h2>
												<p class="text-xs text-slate-500 mt-0.5">
													Symptoms, quick diagnostics, remediation, and prevention for critical
													scenarios
												</p>
											</div>
											<span class="text-xs font-mono text-slate-600 tabular-nums">
												Showing {filteredIncidents().length} / {b().runbookIncidents.length}
											</span>
										</div>

										<div class="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center justify-between">
											<fieldset class="flex items-center gap-1 p-1 bg-slate-100 rounded-md w-fit border-0 m-0">
												<legend class="sr-only">Incident severity filter</legend>
												<For each={['all', 'P1', 'P2', 'P3'] as const}>
													{(sev) => (
														<button
															type="button"
															onClick={() => setSeverityFilter(sev)}
															class={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
																severityFilter() === sev
																	? 'bg-white text-slate-900 shadow-xs'
																	: 'text-slate-600 hover:text-slate-900'
															}`}
														>
															{sev === 'all' ? 'All severities' : `Severity ${sev}`}
														</button>
													)}
												</For>
											</fieldset>

											<div>
												<label for="runbook-incident-search" class="sr-only">
													Search incident playbooks
												</label>
												<input
													id="runbook-incident-search"
													type="search"
													value={incidentSearch()}
													onInput={(e) => setIncidentSearch(e.currentTarget.value)}
													placeholder="Search (e.g. sandbox, 429, WAL, A2A)..."
													class="h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900 w-full sm:w-72"
												/>
											</div>
										</div>
									</div>

									<Show
										when={filteredIncidents().length > 0}
										fallback={
											<div class="p-8 text-center text-xs text-slate-500">
												No playbook matches the current filter.
											</div>
										}
									>
										<div class="divide-y divide-slate-100">
											<For each={filteredIncidents()} keyed={(inc) => inc.id}>
												{(inc) => (
													<article class="p-6 space-y-3">
														<div class="flex flex-wrap items-center justify-between gap-2">
															<div class="flex flex-wrap items-center gap-x-2 text-xs">
																<span
																	class={`font-mono font-semibold ${
																		inc().severity === 'P1'
																			? 'text-red-700'
																			: inc().severity === 'P2'
																				? 'text-amber-700'
																				: 'text-slate-600'
																	}`}
																>
																	Severity {inc().severity}
																</span>
															</div>
														</div>

														<h3 class="text-sm font-semibold text-slate-900">{inc().title}</h3>

														<div class="grid grid-cols-1 lg:grid-cols-3 gap-4 pt-1">
															<div class="space-y-1">
																<div class="text-xs font-semibold text-slate-700">Symptoms</div>
																<ul class="list-disc pl-4 space-y-1 text-xs text-slate-600 leading-relaxed">
																	<For each={inc().symptoms}>
																		{(s) => (
																			<li>
																				<InlineProse text={s} />
																			</li>
																		)}
																	</For>
																</ul>
															</div>

															<div class="space-y-1">
																<div class="text-xs font-semibold text-slate-700">Diagnostics</div>
																<ul class="list-disc pl-4 space-y-1 text-xs text-slate-600 leading-relaxed">
																	<For each={inc().diagnostics}>
																		{(d) => (
																			<li>
																				<InlineProse text={d} />
																			</li>
																		)}
																	</For>
																</ul>
															</div>

															<div class="space-y-1">
																<div class="text-xs font-semibold text-slate-700">Remediation</div>
																<ul class="list-disc pl-4 space-y-1 text-xs text-slate-600 leading-relaxed">
																	<For each={inc().remediation}>
																		{(r) => (
																			<li>
																				<InlineProse text={r} />
																			</li>
																		)}
																	</For>
																</ul>
															</div>
														</div>

														<div class="text-xs text-slate-600 bg-slate-50 border border-slate-200/80 rounded-md p-3">
															<span class="font-semibold text-slate-800">Prevention: </span>
															<InlineProse text={inc().prevention} />
														</div>
													</article>
												)}
											</For>
										</div>
									</Show>
								</section>
							</div>
						</Show>

						{/* Tab 3: User Guide */}
						<Show when={subTab() === 'guide'}>
							<div class="space-y-6">
								<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-2">
									<h2 class="text-base font-semibold text-slate-900">
										User Guide — Agent Hub Coordinator
									</h2>
									<p class="text-xs text-slate-600 leading-relaxed">
										Practical guide for daily work with the multi-harness hub, secure sandboxing
										(Anthropic <span class="font-mono">srt</span> and{' '}
										<span class="font-mono">Microsandbox</span>), hunk-level diff approval, DAG
										waves, and A2A federation. Full text is stored in{' '}
										<span class="font-mono text-slate-800">docs/USER_GUIDE.md</span>.
									</p>
								</section>

								<For each={b().userGuideChapters} keyed={(ch) => ch.id}>
									{(chapter) => (
										<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
											<div class="pb-3 border-b border-slate-100">
												<div class="text-xs font-mono text-slate-500">
													Chapter {chapter().number}
												</div>
												<h3 class="text-base font-semibold text-slate-900 mt-0.5">
													{chapter().title}
												</h3>
												<p class="text-xs text-slate-600 mt-1">{chapter().summary}</p>
											</div>

											<div class="space-y-3.5">
												<For each={chapter().steps}>
													{(step) => (
														<div class="space-y-1.5">
															<div class="text-sm font-medium text-slate-900">
																<InlineProse text={step.heading} />
															</div>
															<p class="text-xs text-slate-600 leading-relaxed">
																<InlineProse text={step.detail} />
															</p>
															<Show when={step.command}>
																{(cmd) => (
																	<div class="flex items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-md px-3 py-2">
																		<code class="text-xs font-mono text-slate-900 overflow-x-auto">
																			{cmd()}
																		</code>
																		<button
																			type="button"
																			onClick={() => void copyCommand(cmd())}
																			class="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded whitespace-nowrap shrink-0 cursor-pointer"
																		>
																			{copiedCmd() === cmd() ? 'Copied' : 'Copy'}
																		</button>
																	</div>
																)}
															</Show>
														</div>
													)}
												</For>
											</div>

											<Show when={chapter().tips.length > 0}>
												<div class="bg-slate-50 border border-slate-200/80 rounded-md p-3.5 space-y-1">
													<div class="text-xs font-semibold text-slate-800">
														Practical Recommendations
													</div>
													<ul class="list-disc pl-4 space-y-1 text-xs text-slate-600 leading-relaxed">
														<For each={chapter().tips}>
															{(tip) => (
																<li>
																	<InlineProse text={tip} />
																</li>
															)}
														</For>
													</ul>
												</div>
											</Show>
										</section>
									)}
								</For>
							</div>
						</Show>
					</>
				)}
			</Show>
		</div>
	);
}
