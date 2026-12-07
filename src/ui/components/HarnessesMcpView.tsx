import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type {
	HarnessSyncPlanItem,
	InstructionSourceSummary,
	InstructionTarget,
} from '../../core/sync';
import type { TosCoordinationMode } from '../../core/types';
import {
	applyHarnessSyncFiles,
	applyInstructionsSyncFiles,
	callMcpJsonRpc,
	deleteScheduledJobApi,
	fetchGitHookScriptApi,
	fetchHarnesses,
	fetchHarnessSyncPlan,
	fetchInstructionsSyncPlan,
	fetchTosAudit,
	type HarnessConfigItem,
	isAbortError,
	type OverviewResponse,
	type PromptTemplateItem,
	reloadPluginsApi,
	renderPromptTemplate,
	runScheduledJobNowApi,
	saveScheduledJobApi,
	toErrorMessage,
	toggleScheduledJobApi,
	updateTosCoordinationModeApi,
} from '../api';

interface HarnessesMcpViewProps {
	data: OverviewResponse;
	onRefresh: () => Promise<void>;
}

const SYNC_STATUS_LABELS: Record<
	'create' | 'update' | 'unchanged' | 'error',
	{ label: string; cls: string }
> = {
	create: { label: 'New file', cls: 'text-blue-700 font-medium' },
	update: { label: 'Update', cls: 'text-amber-700 font-medium' },
	unchanged: { label: 'Up to date', cls: 'text-emerald-700 font-medium' },
	error: { label: 'Error', cls: 'text-red-700 font-semibold' },
};

const TOS_RISK_LABELS: Record<'high' | 'medium' | 'low' | 'none', { label: string; cls: string }> =
	{
		high: { label: 'High ban risk (strict ToS)', cls: 'text-red-700 font-medium' },
		medium: { label: 'Medium risk (quotas / limited impact)', cls: 'text-amber-700 font-medium' },
		low: { label: 'Low risk (API limits)', cls: 'text-blue-700 font-medium' },
		none: { label: 'No risk (local / protocol)', cls: 'text-emerald-700 font-medium' },
	};

const TOS_BILLING_LABELS: Record<
	'api-key' | 'subscription' | 'free-tier' | 'local' | 'protocol',
	string
> = {
	'api-key': 'Official API key',
	subscription: 'Subscription (protected)',
	'free-tier': 'Free API tier',
	local: 'Local / offline',
	protocol: 'Open protocol',
};

const TOS_STATUS_LABELS: Record<
	'compliant' | 'warning' | 'violation',
	{ label: string; cls: string }
> = {
	compliant: { label: 'Compliant', cls: 'text-emerald-700 font-semibold' },
	warning: { label: 'Warning', cls: 'text-amber-700 font-semibold' },
	violation: { label: 'Violation risk', cls: 'text-red-700 font-semibold' },
};

export function HarnessesMcpView(props: HarnessesMcpViewProps) {
	const [harnesses, setHarnesses] = createSignal<HarnessConfigItem[]>([]);
	const [selectedId, setSelectedId] = createSignal<string>('claude-code');
	const [copiedId, setCopiedId] = createSignal<string | null>(null);

	// Automated Config Sync for 6 Harnesses
	const [syncPlan, setSyncPlan] = createSignal<HarnessSyncPlanItem[]>([]);
	const [selectedSyncIds, setSelectedSyncIds] = createSignal<string[]>([]);
	const [syncLoading, setSyncLoading] = createSignal(false);
	const [syncNotice, setSyncNotice] = createSignal<string | null>(null);

	// Canonical Project Instructions Sync
	const [instrTargets, setInstrTargets] = createSignal<InstructionTarget[]>([]);
	const [instrSources, setInstrSources] = createSignal<InstructionSourceSummary | null>(null);
	const [selectedInstrId, setSelectedInstrId] = createSignal<string>('agents-md');
	const [selectedInstrSyncIds, setSelectedInstrSyncIds] = createSignal<string[]>([]);
	const [instrLoading, setInstrLoading] = createSignal(false);
	const [instrNotice, setInstrNotice] = createSignal<string | null>(null);

	// MCP Prompt Templates Library
	const [selectedTplId, setSelectedTplId] = createSignal<string>('security-audit');
	const [tplArgValues, setTplArgValues] = createSignal<Record<string, string>>({});
	const [renderedTpl, setRenderedTpl] = createSignal<string>('');
	const [tplLoading, setTplLoading] = createSignal(false);
	const [tplError, setTplError] = createSignal<string | null>(null);

	// Live MCP JSON-RPC Inspector
	const [mcpOutput, setMcpOutput] = createSignal<string>('');
	const [mcpLoading, setMcpLoading] = createSignal(false);
	const [mcpError, setMcpError] = createSignal<string | null>(null);

	// Autonomous Cron & Git Hook Scheduler
	const [jobName, setJobName] = createSignal('');
	const [jobTrigger, setJobTrigger] = createSignal<'cron' | 'git-hook'>('cron');
	const [jobCron, setJobCron] = createSignal('0 8 * * 1-5');
	const [jobHook, setJobHook] = createSignal<'pre-commit' | 'pre-push' | 'post-merge'>('pre-push');
	const [jobRole, setJobRole] = createSignal('scout');
	const [jobPrompt, setJobPrompt] = createSignal('');
	const [jobBusy, setJobBusy] = createSignal(false);
	const [jobNotice, setJobNotice] = createSignal<string | null>(null);
	const [hookPreview, setHookPreview] = createSignal<{ hookFile: string; script: string } | null>(
		null,
	);

	// Plugin SDK Registry
	const [pluginBusy, setPluginBusy] = createSignal(false);
	const [pluginNotice, setPluginNotice] = createSignal<string | null>(null);

	// Per-Harness ToS Audit live refresh
	const [tosAuditBusy, setTosAuditBusy] = createSignal(false);
	const [tosAuditNotice, setTosAuditNotice] = createSignal<string | null>(null);

	let copyTimer: ReturnType<typeof setTimeout> | undefined;
	onCleanup(() => {
		if (copyTimer) clearTimeout(copyTimer);
	});

	const loadSyncPlans = async (signal?: AbortSignal) => {
		try {
			const [hPlan, iPlan] = await Promise.all([
				fetchHarnessSyncPlan(signal),
				fetchInstructionsSyncPlan(signal),
			]);
			setSyncPlan(hPlan.plan);
			setSelectedSyncIds(hPlan.plan.map((item) => item.harnessId));
			setInstrTargets(iPlan.targets);
			setInstrSources(iPlan.sources ?? null);
			setSelectedInstrSyncIds(iPlan.targets.map((t) => t.id));
		} catch (err) {
			if (isAbortError(err)) return;
			setSyncNotice(`Failed to load sync plan: ${toErrorMessage(err)}`);
		}
	};

	createEffect(
		() => true,
		() => {
			const controller = new AbortController();
			void fetchHarnesses(controller.signal)
				.then((res) => setHarnesses(res.harnesses))
				.catch((err) => {
					if (isAbortError(err)) return;
					setSyncNotice(`Failed to load harnesses: ${toErrorMessage(err)}`);
				});
			void loadSyncPlans(controller.signal);
			return () => controller.abort();
		},
	);

	const selectedHarness = createMemo(
		() => harnesses().find((h) => h.id === selectedId()) ?? harnesses()[0] ?? null,
	);

	const selectedInstr = createMemo(
		() => instrTargets().find((t) => t.id === selectedInstrId()) ?? instrTargets()[0] ?? null,
	);

	const selectedTemplate = createMemo<PromptTemplateItem | null>(
		() =>
			props.data.promptTemplates.find((t) => t.id === selectedTplId())
			?? props.data.promptTemplates[0]
			?? null,
	);

	const handleCopy = async (id: string, text: string) => {
		try {
			await navigator.clipboard.writeText(text);
			setCopiedId(id);
			if (copyTimer) clearTimeout(copyTimer);
			copyTimer = setTimeout(() => setCopiedId(null), 1800);
		} catch {
			// ignore clipboard errors
		}
	};

	const toggleSyncSelection = (id: string) => {
		setSelectedSyncIds((prev) =>
			prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
		);
	};

	const handleApplyHarnessSync = async () => {
		const ids = selectedSyncIds();
		if (ids.length === 0) return;
		setSyncLoading(true);
		setSyncNotice(null);
		try {
			const res = await applyHarnessSyncFiles(ids);
			setSyncPlan(res.plan);
			setSyncNotice(
				`Sync complete: ${res.written.length} files written, ${res.unchanged.length} unchanged.`,
			);
			await props.onRefresh();
		} catch (err) {
			setSyncNotice(`Sync error: ${toErrorMessage(err)}`);
		} finally {
			setSyncLoading(false);
		}
	};

	const toggleInstrSelection = (id: string) => {
		setSelectedInstrSyncIds((prev) =>
			prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
		);
	};

	const handleApplyInstructionsSync = async () => {
		const ids = selectedInstrSyncIds();
		if (ids.length === 0) return;
		setInstrLoading(true);
		setInstrNotice(null);
		try {
			const res = await applyInstructionsSyncFiles(ids);
			setInstrTargets(res.targets);
			setInstrSources(res.sources ?? null);
			setInstrNotice(
				`Instructions synced: ${res.written.length} files written (${res.written.join(', ') || 'no new changes'}), ${res.unchanged.length} unchanged.`,
			);
			await props.onRefresh();
		} catch (err) {
			setInstrNotice(`Instruction sync error: ${toErrorMessage(err)}`);
		} finally {
			setInstrLoading(false);
		}
	};

	const handleRenderTemplate = async () => {
		const tpl = selectedTemplate();
		if (!tpl) return;
		setTplLoading(true);
		setTplError(null);
		try {
			const res = await renderPromptTemplate(tpl.id, tplArgValues());
			setRenderedTpl(res.renderedPrompt);
		} catch (err) {
			setTplError(toErrorMessage(err));
		} finally {
			setTplLoading(false);
		}
	};

	const runMcpProbe = async (method: string, params: Record<string, unknown> = {}) => {
		setMcpLoading(true);
		setMcpError(null);
		try {
			const res = await callMcpJsonRpc(method, params);
			setMcpOutput(JSON.stringify(res, null, 2));
		} catch (err) {
			setMcpError(toErrorMessage(err));
		} finally {
			setMcpLoading(false);
		}
	};

	const handleSaveJob = async (e: SubmitEvent) => {
		e.preventDefault();
		if (jobName().trim().length < 2 || jobPrompt().trim().length < 3) return;
		setJobBusy(true);
		setJobNotice(null);
		try {
			await saveScheduledJobApi({
				name: jobName().trim(),
				enabled: false,
				triggerType: jobTrigger(),
				cronExpr: jobTrigger() === 'cron' ? jobCron().trim() : null,
				gitHook: jobTrigger() === 'git-hook' ? jobHook() : null,
				role: jobRole(),
				prompt: jobPrompt().trim(),
				isolate: jobRole() === 'implementer',
			});
			setJobName('');
			setJobPrompt('');
			setJobNotice('Scheduled job saved to SQLite (default state: paused).');
			await props.onRefresh();
		} catch (err) {
			setJobNotice(toErrorMessage(err));
		} finally {
			setJobBusy(false);
		}
	};

	const handleToggleJob = async (id: string, enabled: boolean) => {
		setJobBusy(true);
		setJobNotice(null);
		try {
			await toggleScheduledJobApi(id, enabled);
			await props.onRefresh();
		} catch (err) {
			setJobNotice(toErrorMessage(err));
		} finally {
			setJobBusy(false);
		}
	};

	const handleRunJobNow = async (id: string) => {
		setJobBusy(true);
		setJobNotice(null);
		try {
			const res = await runScheduledJobNowApi(id);
			setJobNotice(`Job executed (${res.ok ? 'OK' : 'ERROR'}): ${res.text.slice(0, 140)}`);
			await props.onRefresh();
		} catch (err) {
			setJobNotice(toErrorMessage(err));
		} finally {
			setJobBusy(false);
		}
	};

	const handlePreviewHook = async (id: string) => {
		setJobNotice(null);
		try {
			const res = await fetchGitHookScriptApi(id);
			setHookPreview(res);
		} catch (err) {
			setJobNotice(toErrorMessage(err));
		}
	};

	const handleDeleteJob = async (id: string) => {
		setJobNotice(null);
		try {
			await deleteScheduledJobApi(id);
			await props.onRefresh();
		} catch (err) {
			setJobNotice(toErrorMessage(err));
		}
	};

	const handleReloadPlugins = async () => {
		setPluginBusy(true);
		setPluginNotice(null);
		try {
			const snap = await reloadPluginsApi();
			setPluginNotice(
				`Plugin registry reloaded: ${snap.plugins.length} valid manifests, ${snap.errors.length} errors.`,
			);
			await props.onRefresh();
		} catch (err) {
			setPluginNotice(`Plugin load error: ${toErrorMessage(err)}`);
		} finally {
			setPluginBusy(false);
		}
	};

	const handleRunTosAudit = async () => {
		setTosAuditBusy(true);
		setTosAuditNotice(null);
		try {
			const report = await fetchTosAudit();
			setTosAuditNotice(
				`ToS audit complete (${report.coordinationMode}): ${report.summary.compliant} compliant, ${report.summary.warning} warnings, ${report.summary.violation} violation risks.`,
			);
			await props.onRefresh();
		} catch (err) {
			setTosAuditNotice(`ToS audit error: ${toErrorMessage(err)}`);
		} finally {
			setTosAuditBusy(false);
		}
	};

	const handleChangeTosMode = async (mode: TosCoordinationMode) => {
		if (props.data.tosCompliance.coordinationMode === mode) return;
		setTosAuditBusy(true);
		setTosAuditNotice(null);
		try {
			const res = await updateTosCoordinationModeApi(mode);
			setTosAuditNotice(
				mode === 'cross-harness-official-cli'
					? `Active mode: cross-harness official CLI (1 concurrent call / vendor + FIFO queue). Audit: ${res.audit.summary.compliant} compliant, ${res.audit.summary.violation} violations.`
					: `Active mode: strict API-only (parallel race/council/DAG require an API key or local layer). Audit: ${res.audit.summary.compliant} compliant, ${res.audit.summary.violation} violations.`,
			);
			await props.onRefresh();
		} catch (err) {
			setTosAuditNotice(`Failed to switch ToS mode: ${toErrorMessage(err)}`);
		} finally {
			setTosAuditBusy(false);
		}
	};

	return (
		<div class="space-y-8">
			{/* Multi-Harness Selector & Config Generator */}
			<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
				<div class="px-6 py-4 border-b border-slate-200">
					<h2 class="text-base font-semibold text-slate-900">
						Flexible Harness Integration (Claude Code, Antigravity, OpenCode, Pi Agent, GitHub
						Copilot, ACP)
					</h2>
					<p class="text-xs text-slate-500 mt-0.5">
						Single central HTTP daemon (PID{' '}
						<code class="font-mono text-slate-700">{props.data.runtime.pid ?? '—'}</code> ·{' '}
						<code class="font-mono text-slate-700">{props.data.runtime.mcpEndpoint}</code>) shared
						across all harnesses (incl. thin ACP/stdio bridge for shared FIFO queue)
					</p>
				</div>

				<div class="px-6 pt-4 pb-2 border-b border-slate-100 flex flex-wrap gap-1.5">
					<For each={harnesses()} keyed={(h) => h.id}>
						{(h) => (
							<button
								type="button"
								onClick={() => setSelectedId(h().id)}
								class={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
									selectedId() === h().id
										? 'bg-blue-700 text-white'
										: 'bg-slate-100 text-slate-700 hover:bg-slate-200'
								}`}
							>
								{h().name}
							</button>
						)}
					</For>
				</div>

				<Show when={selectedHarness()}>
					{(h) => (
						<div class="p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
							<div class="lg:col-span-5 space-y-3 text-sm">
								<div>
									<div class="text-xs text-slate-500">Vendor &amp; Protocols</div>
									<div class="mt-0.5 font-medium text-slate-900">{h().vendor}</div>
									<div class="text-xs font-mono text-slate-600 mt-0.5">
										{h().protocols.join(' · ')}
									</div>
								</div>

								<div>
									<div class="text-xs text-slate-500">Configuration Path</div>
									<div class="mt-0.5 font-mono text-xs text-slate-800">{h().configPath}</div>
								</div>

								<div>
									<div class="text-xs text-slate-500">Context Transfer (Handoff)</div>
									<p class="mt-0.5 text-xs text-slate-700 leading-relaxed">{h().handoffSupport}</p>
								</div>

								<div>
									<div class="text-xs text-slate-500">Fallback Layer Role</div>
									<p class="mt-0.5 text-xs text-slate-700 leading-relaxed">{h().fallbackRole}</p>
								</div>

								<div class="pt-2 border-t border-slate-100 space-y-1.5">
									<div class="flex items-center justify-between gap-2 text-xs">
										<span class="text-slate-500">ToS &amp; Account Protection</span>
										<span class={TOS_RISK_LABELS[h().tosPolicy.riskLevel].cls}>
											{TOS_RISK_LABELS[h().tosPolicy.riskLevel].label}
										</span>
									</div>
									<p class="text-xs text-slate-700 leading-relaxed">
										{h().tosPolicy.officialAccessRule}
									</p>
									<div class="text-[11px] font-mono text-slate-600">
										Cron:{' '}
										{h().tosPolicy.guardrails.allowUnattendedCron
											? 'allowed'
											: 'blocked without API key'}{' '}
										· Race/Council:{' '}
										{h().tosPolicy.guardrails.allowParallelRace
											? 'allowed'
											: props.data.tosCompliance.coordinationMode === 'cross-harness-official-cli'
												? '1/vendor (FIFO queue)'
												: 'blocked without API'}{' '}
										· Max concurrent: {h().tosPolicy.guardrails.maxConcurrentCalls}
									</div>
								</div>
							</div>

							<div class="lg:col-span-7">
								<div class="flex items-center justify-between mb-2">
									<span class="text-xs font-medium text-slate-600 font-mono">
										{h().snippetLabel}
									</span>
									<button
										type="button"
										onClick={() => handleCopy(h().id, h().snippet)}
										class="px-3 py-1 text-xs font-medium text-blue-700 bg-white border border-blue-200 hover:bg-blue-50 rounded-md cursor-pointer"
									>
										{copiedId() === h().id ? 'Copied' : 'Copy configuration'}
									</button>
								</div>
								<pre class="p-4 text-xs font-mono bg-slate-900 text-slate-100 rounded-md overflow-x-auto leading-relaxed whitespace-pre-wrap break-all">
									{h().snippet}
								</pre>
							</div>
						</div>
					)}
				</Show>
			</section>

			{/* Per-Harness ToS Compliance Audit Matrix & Per-Vendor FIFO Queue */}
			<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
				<div class="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
					<div>
						<h2 class="text-base font-semibold text-slate-900">
							ToS Compliance, Multi-Harness Coordination &amp; FIFO Queue (
							{props.data.tosCompliance.harnesses.length})
						</h2>
						<p class="text-xs text-slate-500 mt-0.5">
							Official CLI binaries can be coordinated in parallel across different vendors (max 1
							concurrent call / vendor via FIFO queue); concurrent sessions on the same harness wait
							safely instead of failing, while unattended cron without an API key stays blocked
						</p>
					</div>
					<div class="flex flex-wrap items-center gap-3">
						<span class="text-xs font-mono text-slate-700 tabular-nums">
							{props.data.tosCompliance.summary.compliant} compliant ·{' '}
							{props.data.tosCompliance.summary.warning} warnings ·{' '}
							{props.data.tosCompliance.summary.violation} violations
						</span>
						<button
							type="button"
							disabled={tosAuditBusy()}
							onClick={() => void handleRunTosAudit()}
							class="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md whitespace-nowrap cursor-pointer"
						>
							{tosAuditBusy() ? 'Auditing...' : 'Run ToS audit'}
						</button>
					</div>
				</div>

				{/* Explicit Coordination Mode Switch & Per-Vendor FIFO Queue Strip */}
				<div class="px-6 py-3.5 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
					<div class="space-y-1">
						<div class="text-xs font-medium text-slate-800">Multi-harness coordination mode</div>
						<div class="inline-flex rounded-md border border-slate-300 bg-white overflow-hidden">
							<button
								type="button"
								disabled={tosAuditBusy()}
								onClick={() => void handleChangeTosMode('cross-harness-official-cli')}
								class={`px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
									props.data.tosCompliance.coordinationMode === 'cross-harness-official-cli'
										? 'bg-blue-700 text-white'
										: 'text-slate-700 hover:bg-slate-100'
								}`}
							>
								Official CLI cross-harness (1/vendor + FIFO)
							</button>
							<button
								type="button"
								disabled={tosAuditBusy()}
								onClick={() => void handleChangeTosMode('strict-api-only')}
								class={`px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer border-l border-slate-300 transition-colors ${
									props.data.tosCompliance.coordinationMode === 'strict-api-only'
										? 'bg-slate-900 text-white'
										: 'text-slate-700 hover:bg-slate-100'
								}`}
							>
								Strict (API / local only for race &amp; council)
							</button>
						</div>
					</div>

					<div class="text-xs text-slate-600 max-w-xl">
						<div class="font-medium text-slate-800">Per-vendor FIFO session queue</div>
						<Show
							when={props.data.harnessQueue.length > 0}
							fallback={
								<p class="text-[11px] text-slate-500 mt-0.5">
									All queues are idle (max depth{' '}
									{props.data.defaults.harnessQueue?.maxQueueDepth ?? 16}, timeout{' '}
									{Math.round((props.data.defaults.harnessQueue?.maxQueueWaitMs ?? 120000) / 1000)}
									s). Concurrent sessions on the same harness queue in FIFO order with pacing;
									distinct harnesses run in parallel.
								</p>
							}
						>
							<div class="flex flex-wrap gap-3 mt-1 font-mono text-[11px] text-slate-700">
								<For each={props.data.harnessQueue} keyed={(lane) => lane.harness}>
									{(lane) => (
										<span>
											{lane().harness}: active {lane().activeCount}/{lane().maxConcurrent} · queued{' '}
											{lane().queuedCount} · completed {lane().totalCompleted}
										</span>
									)}
								</For>
							</div>
						</Show>
					</div>
				</div>

				<Show when={tosAuditNotice()}>
					<div
						role="status"
						class="mx-6 mt-4 p-2.5 text-xs text-slate-800 bg-slate-50 border border-slate-200 rounded-md"
					>
						{tosAuditNotice()}
					</div>
				</Show>

				<div class="overflow-x-auto">
					<table class="w-full text-left border-collapse text-xs">
						<thead>
							<tr class="border-b border-slate-200 bg-slate-50 font-medium text-slate-500">
								<th class="py-2.5 px-4">Harness / Vendor</th>
								<th class="py-2.5 px-4">Account Mode</th>
								<th class="py-2.5 px-4">Enforced Guardrails</th>
								<th class="py-2.5 px-4">Audit Result &amp; Recommendation</th>
								<th class="py-2.5 px-4 text-right">Status</th>
							</tr>
						</thead>
						<tbody class="divide-y divide-slate-100">
							<For each={props.data.tosCompliance.harnesses} keyed={(row) => row.harness}>
								{(row) => {
									const st = () => TOS_STATUS_LABELS[row().status];
									const rk = () => TOS_RISK_LABELS[row().riskLevel];
									const primaryFinding = () => row().findings[0];
									return (
										<tr class="hover:bg-slate-50 align-top">
											<td class="py-3 px-4">
												<div class="font-semibold text-slate-900">{row().name}</div>
												<div class="text-[11px] text-slate-500">{row().vendor}</div>
												<div class={`text-[11px] mt-0.5 ${rk().cls}`}>{rk().label}</div>
											</td>
											<td class="py-3 px-4 font-mono text-slate-700 whitespace-nowrap">
												<div>{TOS_BILLING_LABELS[row().billingDetected]}</div>
												<Show when={row().configuredAgents.length > 0}>
													<div class="text-[11px] text-slate-500 mt-0.5">
														{row().configuredAgents.join(', ')}
													</div>
												</Show>
											</td>
											<td class="py-3 px-4 font-mono text-[11px] text-slate-700 space-y-0.5">
												<div>
													Cron/Hook:{' '}
													{row().guardrails.allowUnattendedCron ? 'allowed' : 'blocked without API'}
												</div>
												<div>
													Race/Council:{' '}
													{row().guardrails.allowParallelRace
														? 'allowed'
														: props.data.tosCompliance.coordinationMode
															  === 'cross-harness-official-cli'
															? '1/vendor (FIFO queue)'
															: 'blocked without API'}
												</div>
												<div>
													Max concurrent {row().guardrails.maxConcurrentCalls} · spacing{' '}
													{row().guardrails.minIntervalMs}ms · force:{' '}
													{row().guardrails.allowForceBypassQuota ? 'local' : 'forbidden'}
												</div>
											</td>
											<td class="py-3 px-4 text-slate-700 max-w-md space-y-1">
												<div>{primaryFinding()?.message ?? row().officialAccessRule}</div>
												<Show when={primaryFinding()?.remediation}>
													<div class="text-[11px] text-amber-800">
														{primaryFinding()?.remediation}
													</div>
												</Show>
											</td>
											<td class={`py-3 px-4 text-right whitespace-nowrap ${st().cls}`}>
												{st().label}
											</td>
										</tr>
									);
								}}
							</For>
						</tbody>
					</table>
				</div>
			</section>

			{/* Automated CLI Sync + Canonical Project Instructions Sync */}
			<div class="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
				{/* Automated 6-Harness Config Sync */}
				<section class="xl:col-span-6 bg-white border border-slate-200 rounded-lg overflow-hidden">
					<div class="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
						<div>
							<h2 class="text-base font-semibold text-slate-900">
								CLI Sync for 6 Harnesses (Dry-Run &amp; Write)
							</h2>
							<p class="text-xs text-slate-500 mt-0.5">
								Safe writes confined to the repository root (equivalent to{' '}
								<code class="font-mono text-slate-700">
									npm run hub -- --sync-harnesses --write
								</code>
								)
							</p>
						</div>
						<div class="flex items-center gap-2">
							<button
								type="button"
								onClick={() => void loadSyncPlans()}
								class="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
							>
								Refresh
							</button>
							<button
								type="button"
								disabled={syncLoading() || selectedSyncIds().length === 0}
								onClick={() => void handleApplyHarnessSync()}
								class="px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md cursor-pointer"
							>
								{syncLoading() ? 'Writing...' : 'Write selected'}
							</button>
						</div>
					</div>

					<Show when={syncNotice()}>
						<div class="mx-6 mt-4 p-2.5 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md">
							{syncNotice()}
						</div>
					</Show>

					<div class="overflow-x-auto">
						<table class="w-full text-left border-collapse">
							<thead>
								<tr class="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
									<th class="py-2.5 px-4 w-10">Select</th>
									<th class="py-2.5 px-4">Harness</th>
									<th class="py-2.5 px-4">Target File</th>
									<th class="py-2.5 px-4 text-right">Dry-Run Status</th>
								</tr>
							</thead>
							<tbody class="divide-y divide-slate-100 text-xs">
								<For each={syncPlan()} keyed={(item) => item.harnessId}>
									{(item) => {
										const st = () => SYNC_STATUS_LABELS[item().status];
										return (
											<tr class="hover:bg-slate-50">
												<td class="py-2.5 px-4">
													<input
														type="checkbox"
														checked={selectedSyncIds().includes(item().harnessId)}
														onChange={() => toggleSyncSelection(item().harnessId)}
														aria-label={`Select ${item().name}`}
														class="h-4 w-4 rounded border-slate-300 text-blue-700"
													/>
												</td>
												<td class="py-2.5 px-4 font-medium text-slate-900">{item().name}</td>
												<td class="py-2.5 px-4 font-mono text-slate-600">{item().targetFile}</td>
												<td class={`py-2.5 px-4 text-right whitespace-nowrap ${st().cls}`}>
													<div>{st().label}</div>
													<Show when={item().error}>
														{(errText) => (
															<div class="text-[11px] text-red-700 font-normal whitespace-normal max-w-xs ml-auto">
																{errText()}
															</div>
														)}
													</Show>
												</td>
											</tr>
										);
									}}
								</For>
							</tbody>
						</table>
					</div>
				</section>

				{/* Canonical Project Instructions Sync */}
				<section class="xl:col-span-6 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
					<div class="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-100">
						<div>
							<h2 class="text-base font-semibold text-slate-900">Project Instructions Sync</h2>
							<p class="text-xs text-slate-500 mt-0.5">
								Reads canonical <code class="font-mono text-slate-700">AGENTS.md</code> and{' '}
								<code class="font-mono text-slate-700">.agents/</code> plus pinned SQLite memory to
								update managed blocks in <code class="font-mono text-slate-700">AGENTS.md</code>,
								Copilot, and OpenCode instructions
							</p>
						</div>
						<button
							type="button"
							disabled={instrLoading() || selectedInstrSyncIds().length === 0}
							onClick={() => void handleApplyInstructionsSync()}
							class="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
						>
							{instrLoading() ? 'Syncing...' : 'Sync selected'}
						</button>
					</div>

					<Show when={instrSources()}>
						{(src) => (
							<div class="p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-md space-y-1 text-slate-700">
								<div class="flex flex-wrap gap-x-4 gap-y-1">
									<span>
										<span class="font-medium">AGENTS.md:</span>{' '}
										{src().agentsMdPresent ? 'present' : 'not yet created'}
									</span>
									<span>
										<span class="font-medium">.agents/ rules:</span> {src().ruleCount}
									</span>
									<span>
										<span class="font-medium">.agents/ skills:</span> {src().skillCount}
									</span>
									<span>
										<span class="font-medium">Pinned memories:</span> {src().memoryCount}
									</span>
									<Show when={src().dlpRedactions > 0}>
										<span class="text-amber-700 font-medium">
											DLP redactions: {src().dlpRedactions}
										</span>
									</Show>
								</div>
								<Show when={src().warnings.length > 0}>
									<ul class="list-disc pl-4 text-amber-800 space-y-0.5">
										<For each={src().warnings}>{(w) => <li>{w}</li>}</For>
									</ul>
								</Show>
							</div>
						)}
					</Show>

					<Show when={instrNotice()}>
						<div class="p-2.5 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md">
							{instrNotice()}
						</div>
					</Show>

					<div class="flex flex-wrap gap-2">
						<For each={instrTargets()} keyed={(t) => t.id}>
							{(t) => (
								<div class="inline-flex items-center gap-1.5 bg-slate-100 rounded-md pr-1">
									<input
										type="checkbox"
										checked={selectedInstrSyncIds().includes(t().id)}
										onChange={() => toggleInstrSelection(t().id)}
										aria-label={`Select ${t().targetFile} for sync`}
										class="ml-2 h-3.5 w-3.5 rounded border-slate-300 text-blue-700"
									/>
									<button
										type="button"
										onClick={() => setSelectedInstrId(t().id)}
										class={`px-2.5 py-1.5 text-xs font-mono rounded-md transition-colors cursor-pointer ${
											selectedInstrId() === t().id
												? 'bg-blue-700 text-white'
												: 'text-slate-700 hover:bg-slate-200'
										}`}
									>
										{t().targetFile}
									</button>
								</div>
							)}
						</For>
					</div>

					<Show when={selectedInstr()}>
						{(t) => {
							const st = () => SYNC_STATUS_LABELS[t().status];
							return (
								<div class="space-y-2">
									<div class="flex items-center justify-between text-xs">
										<span class="text-slate-600">{t().label}</span>
										<span class={st().cls}>{st().label}</span>
									</div>
									<Show when={t().error}>
										{(errText) => (
											<div class="p-2 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md">
												{errText()}
											</div>
										)}
									</Show>
									<pre class="p-3.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md text-slate-800 overflow-auto max-h-60 whitespace-pre-wrap">
										{t().content}
									</pre>
								</div>
							);
						}}
					</Show>
				</section>
			</div>

			{/* Reusable Prompt & Workflow Templates Library (MCP Prompts) */}
			<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
				<div class="pb-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
					<div>
						<h2 class="text-base font-semibold text-slate-900">
							MCP Prompt Templates Library ({props.data.promptTemplates.length})
						</h2>
						<p class="text-xs text-slate-500 mt-0.5">
							Shared workflow prompts registered on the MCP server (
							<code class="font-mono text-slate-700">prompts/list</code>) and runnable directly from
							Overview
						</p>
					</div>
					<span class="text-xs font-mono text-slate-500">MCP Prompts v1</span>
				</div>

				<div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
					<div class="lg:col-span-5 divide-y divide-slate-100 border border-slate-200 rounded-md overflow-hidden">
						<For each={props.data.promptTemplates} keyed={(t) => t.id}>
							{(tpl) => (
								<button
									type="button"
									onClick={() => {
										setSelectedTplId(tpl().id);
										setTplArgValues({});
										setRenderedTpl('');
									}}
									class={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
										selectedTplId() === tpl().id
											? 'bg-blue-50/80 text-blue-900'
											: 'bg-white hover:bg-slate-50 text-slate-800'
									}`}
								>
									<div class="flex items-center justify-between gap-2">
										<span class="text-sm font-semibold">{tpl().title}</span>
										<span class="text-xs font-mono text-slate-500">{tpl().recommendedRole}</span>
									</div>
									<div class="text-xs text-slate-500 mt-0.5">
										{tpl().category} · {tpl().id}
									</div>
								</button>
							)}
						</For>
					</div>

					<Show when={selectedTemplate()}>
						{(tpl) => (
							<div class="lg:col-span-7 space-y-3.5">
								<div>
									<div class="text-sm font-semibold text-slate-900">{tpl().title}</div>
									<p class="text-xs text-slate-600 mt-0.5">{tpl().description}</p>
								</div>

								<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
									<For each={tpl().arguments} keyed={(a) => a.name}>
										{(arg) => (
											<div>
												<label
													for={`tpl-arg-${arg().name}`}
													class="block text-xs font-medium text-slate-700 mb-1"
												>
													{arg().label}
												</label>
												<input
													id={`tpl-arg-${arg().name}`}
													type="text"
													value={tplArgValues()[arg().name] ?? ''}
													onInput={(e) =>
														setTplArgValues((prev) => ({
															...prev,
															[arg().name]: e.currentTarget.value,
														}))
													}
													placeholder={arg().placeholder}
													class="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900"
												/>
											</div>
										)}
									</For>
								</div>

								<button
									type="button"
									disabled={tplLoading()}
									onClick={() => void handleRenderTemplate()}
									class="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md cursor-pointer"
								>
									{tplLoading() ? 'Rendering prompt...' : 'Preview prompt'}
								</button>

								<Show when={tplError()}>
									<div
										role="alert"
										class="p-2.5 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md"
									>
										{tplError()}
									</div>
								</Show>

								<Show when={renderedTpl()}>
									<pre class="p-3.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md text-slate-800 whitespace-pre-wrap">
										{renderedTpl()}
									</pre>
								</Show>
							</div>
						)}
					</Show>
				</div>
			</section>

			{/* Live MCP Streamable HTTP & MCP App Section */}
			<div class="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
				{/* Live MCP JSON-RPC Inspector */}
				<section class="xl:col-span-6 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
					<div class="pb-3 border-b border-slate-100">
						<h2 class="text-base font-semibold text-slate-900">
							Live MCP Streamable HTTP Test (/mcp)
						</h2>
						<p class="text-xs text-slate-500 mt-0.5">
							Verifies the live{' '}
							<code class="font-mono text-slate-700">@modelcontextprotocol/sdk</code> server with
							tools, prompts, and MCP App resource
						</p>
					</div>

					<div class="flex flex-wrap gap-2">
						<button
							type="button"
							disabled={mcpLoading()}
							onClick={() => runMcpProbe('tools/list')}
							class="px-3 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md cursor-pointer"
						>
							MCP tools/list
						</button>
						<button
							type="button"
							disabled={mcpLoading()}
							onClick={() => runMcpProbe('prompts/list')}
							class="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
						>
							MCP prompts/list
						</button>
						<button
							type="button"
							disabled={mcpLoading()}
							onClick={() => runMcpProbe('resources/list')}
							class="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
						>
							MCP resources/list
						</button>
						<button
							type="button"
							disabled={mcpLoading()}
							onClick={() =>
								runMcpProbe('tools/call', { name: 'verify_audit_chain', arguments: {} })
							}
							class="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
						>
							Call verify_audit_chain
						</button>
					</div>

					<Show when={mcpError()}>
						<div
							role="alert"
							class="p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md"
						>
							{mcpError()}
						</div>
					</Show>

					<pre class="p-3.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md text-slate-800 overflow-auto max-h-96 whitespace-pre-wrap">
						{mcpOutput() || 'Click a button above to run a live JSON-RPC call over /mcp.'}
					</pre>
				</section>

				{/* Live MCP App Preview (@modelcontextprotocol/ext-apps + SolidJS 2.x) */}
				<section class="xl:col-span-6 bg-white border border-slate-200 rounded-lg overflow-hidden">
					<div class="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
						<div>
							<h2 class="text-base font-semibold text-slate-900">MCP App Preview (SolidJS 2.x)</h2>
							<p class="text-xs text-slate-500 font-mono mt-0.5">{props.data.runtime.mcpAppUri}</p>
						</div>
						<a
							href="/mcp-app.html"
							target="_blank"
							rel="noreferrer"
							class="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0"
						>
							Open standalone
						</a>
					</div>
					<iframe
						src="/mcp-app.html"
						title="Agent Hub MCP App preview"
						class="w-full h-[460px] border-0 bg-white"
					/>
				</section>
			</div>

			{/* MCP Resource Subscriptions Live Status */}
			<section class="bg-white border border-slate-200 rounded-lg p-6 space-y-3">
				<div class="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
					<div>
						<h2 class="text-base font-semibold text-slate-900">
							MCP Resource Subscriptions (Live Push Notifications)
						</h2>
						<p class="text-xs text-slate-500 mt-0.5">
							Bidirectional synchronization via{' '}
							<code class="font-mono text-slate-700">resources/subscribe</code> and{' '}
							<code class="font-mono text-slate-700">notifications/resources/updated</code>
						</p>
					</div>
					<div class="text-xs font-mono text-slate-700 tabular-nums">
						Active sessions: {props.data.mcpSubscriptions.activeSessions} · Push notifications:{' '}
						{props.data.mcpSubscriptions.totalNotificationsPushed}
					</div>
				</div>
				<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs font-mono">
					<For each={props.data.mcpSubscriptions.subscribableResources}>
						{(uri) => (
							<div class="px-3 py-2 bg-slate-50 border border-slate-200 rounded-md text-slate-800 truncate">
								{uri}
							</div>
						)}
					</For>
				</div>
			</section>

			{/* Autonomous Cron & Git Hook Scheduler + Plugin SDK Registry */}
			<div class="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
				{/* Scheduler */}
				<section class="xl:col-span-7 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
					<div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
						<div>
							<h2 class="text-base font-semibold text-slate-900">
								Autonomous Task Scheduler (Cron &amp; Git Hooks)
							</h2>
							<p class="text-xs text-slate-500 mt-0.5">
								Explicit scheduler lifecycle (
								{props.data.schedulerActive ? 'active loop' : 'stopped'}) · triggered locally and
								via <code class="font-mono">--run-job</code>
							</p>
						</div>
						<span class="text-xs font-mono text-slate-600 tabular-nums">
							{props.data.scheduledJobs.length} jobs
						</span>
					</div>

					<Show when={jobNotice()}>
						<div
							role="status"
							class="p-2.5 text-xs bg-emerald-50 border border-emerald-200 rounded-md text-emerald-900"
						>
							{jobNotice()}
						</div>
					</Show>

					<div class="overflow-x-auto border border-slate-200 rounded-md">
						<table class="w-full text-left border-collapse text-xs">
							<thead>
								<tr class="border-b border-slate-200 bg-slate-50 font-medium text-slate-500">
									<th class="py-2 px-3">Job</th>
									<th class="py-2 px-3">Trigger</th>
									<th class="py-2 px-3">Last Run</th>
									<th class="py-2 px-3 text-right">Actions</th>
								</tr>
							</thead>
							<tbody class="divide-y divide-slate-100">
								<For each={props.data.scheduledJobs} keyed={(j) => j.id}>
									{(job) => (
										<tr class="hover:bg-slate-50">
											<td class="py-2 px-3">
												<div class="font-medium text-slate-900">{job().name}</div>
												<div class="font-mono text-[11px] text-slate-500">
													role={job().role} · {job().enabled ? 'active' : 'paused'}
												</div>
											</td>
											<td class="py-2 px-3 font-mono text-slate-700">
												{job().triggerType === 'cron' ? job().cronExpr : `git:${job().gitHook}`}
											</td>
											<td class="py-2 px-3 font-mono text-[11px] text-slate-600">
												{job().lastStatus
													? `${job().lastStatus.toUpperCase()} (${job().lastRunAt?.slice(11, 19) ?? ''})`
													: 'never run'}
											</td>
											<td class="py-2 px-3 text-right whitespace-nowrap space-x-2">
												<button
													type="button"
													disabled={jobBusy()}
													onClick={() => void handleToggleJob(job().id, !job().enabled)}
													class="text-slate-700 hover:text-blue-700 font-medium cursor-pointer"
												>
													{job().enabled ? 'Pause' : 'Enable'}
												</button>
												<button
													type="button"
													disabled={jobBusy()}
													onClick={() => void handleRunJobNow(job().id)}
													class="text-blue-700 hover:underline font-medium cursor-pointer"
												>
													Run now
												</button>
												<Show when={job().triggerType === 'git-hook'}>
													<button
														type="button"
														onClick={() => void handlePreviewHook(job().id)}
														class="text-slate-600 hover:underline cursor-pointer"
													>
														Hook
													</button>
												</Show>
												<button
													type="button"
													onClick={() => void handleDeleteJob(job().id)}
													class="text-red-700 hover:underline cursor-pointer"
												>
													Delete
												</button>
											</td>
										</tr>
									)}
								</For>
							</tbody>
						</table>
					</div>

					<Show when={hookPreview()}>
						{(hp) => (
							<div class="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-1.5 text-xs">
								<div class="font-mono font-semibold text-slate-800">{hp().hookFile}</div>
								<pre class="p-2 text-[11px] font-mono bg-slate-900 text-slate-100 rounded overflow-x-auto">
									{hp().script}
								</pre>
							</div>
						)}
					</Show>

					<form
						onSubmit={handleSaveJob}
						class="pt-2 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end text-xs"
					>
						<div class="sm:col-span-4">
							<label for="job-name" class="block font-medium text-slate-700 mb-1">
								Job name
							</label>
							<input
								id="job-name"
								type="text"
								value={jobName()}
								onInput={(e) => setJobName(e.currentTarget.value)}
								placeholder="Nightly test check"
								class="w-full h-8 px-2.5 bg-white border border-slate-300 rounded-md"
							/>
						</div>
						<div class="sm:col-span-2">
							<label for="job-trigger" class="block font-medium text-slate-700 mb-1">
								Type
							</label>
							<select
								id="job-trigger"
								value={jobTrigger()}
								onChange={(e) => setJobTrigger(e.currentTarget.value as 'cron' | 'git-hook')}
								class="w-full h-8 px-2 bg-white border border-slate-300 rounded-md"
							>
								<option value="cron">cron</option>
								<option value="git-hook">git-hook</option>
							</select>
						</div>
						<div class="sm:col-span-3">
							<Show
								when={jobTrigger() === 'cron'}
								fallback={
									<>
										<label for="job-hook" class="block font-medium text-slate-700 mb-1">
											Git Hook
										</label>
										<select
											id="job-hook"
											value={jobHook()}
											onChange={(e) =>
												setJobHook(
													e.currentTarget.value as 'pre-commit' | 'pre-push' | 'post-merge',
												)
											}
											class="w-full h-8 px-2 font-mono bg-white border border-slate-300 rounded-md"
										>
											<option value="pre-commit">pre-commit</option>
											<option value="pre-push">pre-push</option>
											<option value="post-merge">post-merge</option>
										</select>
									</>
								}
							>
								<label for="job-cron" class="block font-medium text-slate-700 mb-1">
									Cron expression
								</label>
								<input
									id="job-cron"
									type="text"
									value={jobCron()}
									onInput={(e) => setJobCron(e.currentTarget.value)}
									class="w-full h-8 px-2.5 font-mono bg-white border border-slate-300 rounded-md"
								/>
							</Show>
						</div>
						<div class="sm:col-span-3">
							<label for="job-role" class="block font-medium text-slate-700 mb-1">
								Role
							</label>
							<select
								id="job-role"
								value={jobRole()}
								onChange={(e) => setJobRole(e.currentTarget.value)}
								class="w-full h-8 px-2 bg-white border border-slate-300 rounded-md"
							>
								<option value="scout">scout</option>
								<option value="architect">architect</option>
								<option value="implementer">implementer</option>
								<option value="reviewer">reviewer</option>
							</select>
						</div>
						<div class="sm:col-span-9">
							<label for="job-prompt" class="block font-medium text-slate-700 mb-1">
								Agent prompt
							</label>
							<input
								id="job-prompt"
								type="text"
								value={jobPrompt()}
								onInput={(e) => setJobPrompt(e.currentTarget.value)}
								placeholder="Check outdated dependencies and suggest fixes..."
								class="w-full h-8 px-2.5 bg-white border border-slate-300 rounded-md"
							/>
						</div>
						<div class="sm:col-span-3">
							<button
								type="submit"
								disabled={jobBusy() || !jobName().trim() || !jobPrompt().trim()}
								class="w-full h-8 px-3 font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md cursor-pointer"
							>
								Add job
							</button>
						</div>
					</form>
				</section>

				{/* Typed Plugin SDK Registry */}
				<section class="xl:col-span-5 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
					<div class="flex items-start justify-between gap-3 pb-3 border-b border-slate-100">
						<div>
							<h2 class="text-base font-semibold text-slate-900">
								Plugin SDK Registry ({props.data.plugins.plugins.length})
							</h2>
							<p class="text-xs text-slate-500 mt-0.5">
								Safe manifest loading from{' '}
								<code class="font-mono text-slate-700">plugins/*.plugin.json</code> (Zod validation
								+ confinePath)
							</p>
						</div>
						<button
							type="button"
							disabled={pluginBusy()}
							onClick={() => void handleReloadPlugins()}
							class="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md whitespace-nowrap cursor-pointer"
						>
							{pluginBusy() ? 'Loading...' : 'Reload'}
						</button>
					</div>

					<Show when={pluginNotice()}>
						<div
							role="status"
							class="p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-md text-slate-800"
						>
							{pluginNotice()}
						</div>
					</Show>

					<Show
						when={props.data.plugins.plugins.length > 0}
						fallback={
							<div class="text-xs text-slate-500">No plugin manifests found in plugins/.</div>
						}
					>
						<div class="space-y-2.5">
							<For each={props.data.plugins.plugins} keyed={(p) => p.id}>
								{(plugin) => (
									<div class="p-3 border border-slate-200 rounded-md space-y-1">
										<div class="flex items-center justify-between gap-2 text-xs">
											<span class="font-semibold text-slate-900">{plugin().name}</span>
											<span class="font-mono text-slate-500">
												v{plugin().version} · {plugin().kind}
											</span>
										</div>
										<p class="text-xs text-slate-600">{plugin().description}</p>
										<div class="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-500 pt-1">
											<span>{plugin().capabilities.join(' · ')}</span>
											<span>{plugin().sourceFile}</span>
										</div>
									</div>
								)}
							</For>
						</div>
					</Show>

					<Show when={props.data.plugins.errors.length > 0}>
						<div
							role="alert"
							class="p-2.5 text-xs bg-red-50 border border-red-200 rounded-md text-red-900 space-y-1"
						>
							<div class="font-semibold">Plugin validation errors:</div>
							<For each={props.data.plugins.errors}>
								{(err) => (
									<div class="font-mono text-[11px]">
										{err.file}: {err.message}
									</div>
								)}
							</For>
						</div>
					</Show>
				</section>
			</div>
		</div>
	);
}
