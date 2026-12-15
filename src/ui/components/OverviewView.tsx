import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type {
	DomainLabel,
	HarnessId,
	ModelTier,
	ParsedPatchFile,
	RoutingPolicyDecision,
	TaskRecord,
	WorktreeConflict,
} from '../../core/types';
import {
	clearScoutCache,
	dispatchTask,
	fetchTaskHunks,
	isAbortError,
	type OverviewResponse,
	renderPromptTemplate,
	reviewPatch,
	toErrorMessage,
} from '../api';
import { DagOrchestratorPanel } from './DagOrchestratorPanel';

interface OverviewViewProps {
	data: OverviewResponse;
	onRefresh: () => Promise<void>;
	onNavigate: (tab: string) => void;
}

const HARNESS_OPTIONS: Array<{ id: HarnessId; label: string }> = [
	{ id: 'claude-code', label: 'Claude Code' },
	{ id: 'antigravity', label: 'Google Antigravity (agy)' },
	{ id: 'opencode', label: 'OpenCode' },
	{ id: 'pi', label: 'Pi Agent' },
	{ id: 'copilot', label: 'GitHub Copilot' },
	{ id: 'amp', label: 'Amp' },
	{ id: 'codex', label: 'Codex' },
	{ id: 'local-llm', label: 'Local LLM (Ollama / LM Studio)' },
	{ id: 'ui', label: 'Agent Hub UI' },
];

const STATE_LABELS: Record<string, { text: string; tone: string }> = {
	completed: { text: 'Completed', tone: 'text-emerald-700' },
	'input-required': { text: 'Awaiting Approval', tone: 'text-amber-700' },
	working: { text: 'Running', tone: 'text-blue-700' },
	failed: { text: 'Failed', tone: 'text-red-700' },
	canceled: { text: 'Canceled', tone: 'text-slate-500' },
	submitted: { text: 'Submitted', tone: 'text-slate-600' },
};

export function OverviewView(props: OverviewViewProps) {
	const [role, setRole] = createSignal('implementer');
	const [tier, setTier] = createSignal<ModelTier | ''>('');
	const [domain, setDomain] = createSignal<DomainLabel | ''>('');
	const [sourceHarness, setSourceHarness] = createSignal<HarnessId>('ui');
	const [contextId, setContextId] = createSignal('');
	const [selectedTemplateId, setSelectedTemplateId] = createSignal('');
	const [prompt, setPrompt] = createSignal('');
	const [targetFilesRaw, setTargetFilesRaw] = createSignal('');
	const [isolate, setIsolate] = createSignal(true);
	const [requireApproval, setRequireApproval] = createSignal(true);
	const [runGate, setRunGate] = createSignal(true);
	const [simulateLimitPrimary, setSimulateLimitPrimary] = createSignal(false);
	const [bypassCache, setBypassCache] = createSignal(false);
	const [submitting, setSubmitting] = createSignal(false);
	const [formError, setFormError] = createSignal<string | null>(null);
	const [lastFeedback, setLastFeedback] = createSignal<string | null>(null);
	const [lastPolicyDecision, setLastPolicyDecision] = createSignal<RoutingPolicyDecision | null>(
		null,
	);
	const [selectedTaskId, setSelectedTaskId] = createSignal<string | null>(null);
	const [revisionNote, setRevisionNote] = createSignal('');
	const [reviewBusy, setReviewBusy] = createSignal(false);

	// Parsed hunks & live worktree conflicts for active task
	const [parsedFiles, setParsedFiles] = createSignal<ParsedPatchFile[]>([]);
	const [selectedHunkIds, setSelectedHunkIds] = createSignal<string[]>([]);
	const [liveConflicts, setLiveConflicts] = createSignal<WorktreeConflict[]>([]);

	const roleEntries = createMemo(() => Object.entries(props.data.roleProfiles));

	const healthyAgentsCount = createMemo(
		() =>
			props.data.backends.filter((a) => a.breaker.status !== 'open' && a.quotaStatus.allowed)
				.length,
	);

	const activeTask = createMemo<TaskRecord | null>(() => {
		const id = selectedTaskId();
		if (id) {
			return (
				props.data.tasks.find((t) => t.id === id)
				?? props.data.pendingApprovals[0]
				?? props.data.tasks[0]
				?? null
			);
		}
		return props.data.pendingApprovals[0] ?? props.data.tasks[0] ?? null;
	});

	createEffect(
		() => {
			const t = activeTask();
			return t ? { id: t.id, updatedAt: t.updatedAt, hasDiff: Boolean(t.diffText) } : null;
		},
		(info) => {
			if (!info?.hasDiff) {
				setParsedFiles([]);
				setSelectedHunkIds([]);
				setLiveConflicts([]);
				return;
			}
			const controller = new AbortController();
			void fetchTaskHunks(info.id, controller.signal)
				.then((res) => {
					setParsedFiles(res.files);
					setSelectedHunkIds(res.files.flatMap((f) => f.hunks.map((h) => h.id)));
					setLiveConflicts(res.conflicts);
				})
				.catch((err) => {
					if (isAbortError(err)) return;
					setParsedFiles([]);
					setSelectedHunkIds([]);
					setLiveConflicts([]);
				});
			return () => controller.abort();
		},
	);

	const totalHunksCount = createMemo(() =>
		parsedFiles().reduce((sum, f) => sum + f.hunks.length, 0),
	);

	const toggleHunkId = (hunkId: string) => {
		setSelectedHunkIds((prev) =>
			prev.includes(hunkId) ? prev.filter((id) => id !== hunkId) : [...prev, hunkId],
		);
	};

	const handleRoleChange = (nextRole: string) => {
		setRole(nextRole);
		const cfg = props.data.roleProfiles[nextRole];
		if (cfg) {
			setIsolate(Boolean(cfg.isolate));
			setRequireApproval(Boolean(cfg.requireApproval));
			if (nextRole === 'scout') {
				setSimulateLimitPrimary(false);
			}
		}
	};

	const handleApplyTemplate = async (templateId: string) => {
		setSelectedTemplateId(templateId);
		if (!templateId) return;
		const tpl = props.data.promptTemplates.find((t) => t.id === templateId);
		if (!tpl) return;
		const defaultArgs: Record<string, string> = {};
		for (const arg of tpl.arguments) {
			defaultArgs[arg.name] = arg.placeholder;
		}
		try {
			const rendered = await renderPromptTemplate(templateId, defaultArgs);
			handleRoleChange(rendered.recommendedRole);
			setPrompt(rendered.renderedPrompt);
			setLastFeedback(
				`Loaded MCP template "${rendered.title}" for role ${rendered.recommendedRole}.`,
			);
		} catch (err) {
			setFormError(toErrorMessage(err));
		}
	};

	const handleClearCache = async () => {
		try {
			const res = await clearScoutCache();
			setLastFeedback(`Scout cache cleared (${res.cleared} entries).`);
			await props.onRefresh();
		} catch (err) {
			setFormError(toErrorMessage(err));
		}
	};

	const handleDispatch = async (e: SubmitEvent) => {
		e.preventDefault();
		setFormError(null);
		setLastFeedback(null);

		if (!prompt().trim()) {
			setFormError('Enter a task description for the selected role.');
			return;
		}

		setSubmitting(true);
		setLastPolicyDecision(null);
		try {
			const targetFiles = targetFilesRaw()
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean);
			const res = await dispatchTask({
				role: role(),
				tier: tier() || undefined,
				domain: domain() || undefined,
				prompt: prompt().trim(),
				contextId: contextId().trim() || undefined,
				sourceHarness: sourceHarness(),
				isolate: isolate(),
				requireApproval: requireApproval(),
				runGate: runGate(),
				targetFiles: targetFiles.length > 0 ? targetFiles : undefined,
				simulateLimitPrimary: simulateLimitPrimary(),
				bypassCache: bypassCache(),
			});
			setSelectedTaskId(res.task.id);
			if (res.result?.policyDecision) {
				setLastPolicyDecision(res.result.policyDecision);
			}
			if (res.result?.cacheHit) {
				setLastFeedback(
					`Scout Cache HIT (${res.result.durationMs ?? 1} ms) — returned without consuming quotas.`,
				);
			} else if (res.task.state === 'input-required') {
				const gateNote = res.result?.gateReport
					? ` · Test & Lint Gate: ${res.result.gateReport.passed ? 'PASS' : 'FAIL'}`
					: '';
				setLastFeedback(
					`Task ${res.task.id.slice(0, 8)} generated a diff via ${res.task.handledBy ?? 'fallback'}${gateNote} and is awaiting approval.`,
				);
			} else {
				setLastFeedback(
					`Task completed via ${res.task.handledBy ?? 'router'}${res.result?.preHandoffTriggered ? ' (predictive 85% pre-handoff triggered)' : ''}.`,
				);
			}
			await props.onRefresh();
		} catch (err) {
			setFormError(toErrorMessage(err));
		} finally {
			setSubmitting(false);
		}
	};

	const handleReviewAction = async (
		taskId: string,
		action: 'approve' | 'reject' | 'revise',
		useSelectedHunks = false,
	) => {
		setReviewBusy(true);
		setFormError(null);
		setLastFeedback(null);
		try {
			const chosen =
				useSelectedHunks && selectedHunkIds().length > 0 ? selectedHunkIds() : undefined;
			const res = await reviewPatch(
				taskId,
				action,
				action === 'revise' ? revisionNote() : undefined,
				chosen,
			);
			setRevisionNote('');
			setLastFeedback(
				res.message
					|| (action === 'approve'
						? 'Patch approved.'
						: action === 'reject'
							? 'Patch rejected.'
							: 'Diff revision completed.'),
			);
			await props.onRefresh();
		} catch (err) {
			setFormError(toErrorMessage(err));
		} finally {
			setReviewBusy(false);
		}
	};

	return (
		<div class="space-y-8">
			{/* Predictive Pre-Handoff Inline Alert */}
			<Show when={props.data.preHandoffAlerts.length > 0}>
				<div
					role="status"
					class="bg-amber-50 border border-amber-200 rounded-lg px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-900"
				>
					<div>
						<strong class="font-semibold">Predictive pre-handoff (&ge; 85% quota):</strong>{' '}
						{props.data.preHandoffAlerts
							.map((a) => `${a.agentId} (${a.used}/${a.max}, ${Math.round(a.utilization * 100)}%)`)
							.join(', ')}{' '}
						— a compacted handoff capsule is ready for seamless takeover by the next harness.
					</div>
					<button
						type="button"
						onClick={() => props.onNavigate('memory')}
						class="font-medium text-amber-950 underline whitespace-nowrap shrink-0 cursor-pointer"
					>
						Open handoff capsules
					</button>
				</div>
			</Show>

			{/* KPI Summary Strip */}
			<section aria-label="Overview metrics" class="grid grid-cols-2 lg:grid-cols-4 gap-4">
				<div class="bg-white border border-slate-200 rounded-lg p-5">
					<div class="text-xs font-medium text-slate-500">Healthy Agent Layers</div>
					<div class="mt-2 flex items-baseline gap-2">
						<span class="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
							{healthyAgentsCount()}/{props.data.backends.length}
						</span>
						<span class="text-xs text-emerald-700">active</span>
					</div>
					<div class="mt-1 text-xs text-slate-500">incl. local LLM · WAL SQLite</div>
				</div>

				<div class="bg-white border border-slate-200 rounded-lg p-5">
					<div class="text-xs font-medium text-slate-500">Awaiting Approval (INPUT_REQUIRED)</div>
					<div class="mt-2 flex items-baseline gap-2">
						<span class="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
							{props.data.pendingApprovals.length}
						</span>
						<span
							class={`text-xs ${props.data.pendingApprovals.length > 0 ? 'text-amber-700' : 'text-slate-500'}`}
						>
							{props.data.pendingApprovals.length > 0 ? 'needs review' : 'clean queue'}
						</span>
					</div>
					<div class="mt-1 text-xs text-slate-500">git worktree · OS sandbox</div>
				</div>

				<div class="bg-white border border-slate-200 rounded-lg p-5">
					<div class="text-xs font-medium text-slate-500">Scout Semantic Cache</div>
					<div class="mt-2 flex items-baseline gap-2">
						<span class="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
							{props.data.scoutCache.totalHits}
						</span>
						<span class="text-xs text-emerald-700">hits</span>
					</div>
					<div class="mt-1 flex items-center justify-between text-xs text-slate-500">
						<span class="tabular-nums">{props.data.scoutCache.entries} cached queries</span>
						<Show when={props.data.scoutCache.entries > 0}>
							<button
								type="button"
								onClick={handleClearCache}
								class="text-blue-700 hover:underline cursor-pointer"
							>
								Clear
							</button>
						</Show>
					</div>
				</div>

				<div class="bg-white border border-slate-200 rounded-lg p-5">
					<div class="text-xs font-medium text-slate-500">Log Integrity &amp; DLP</div>
					<div class="mt-2 flex items-baseline gap-2">
						<span class="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
							{props.data.chainSummary.checkedCount}
						</span>
						<span
							class={`text-xs ${props.data.chainSummary.valid ? 'text-emerald-700' : 'text-red-700'}`}
						>
							{props.data.chainSummary.valid ? 'SHA-256 OK' : 'broken'}
						</span>
					</div>
					<div class="mt-1 text-xs text-slate-500 font-mono tabular-nums">
						DLP redactions: {props.data.dlpSummary.totalRedactedSecrets} · Node{' '}
						{props.data.runtime.nodeVersion}
					</div>
				</div>
			</section>

			{/* Main 2-column Workspace: Task Dispatcher + Diff/Output Inspector */}
			<div class="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
				{/* Left: Task Dispatcher */}
				<section class="xl:col-span-5 bg-white border border-slate-200 rounded-lg p-6">
					<div class="flex items-center justify-between gap-4 pb-4 border-b border-slate-100">
						<div>
							<h2 class="text-base font-semibold text-slate-900">Delegate Task to Agent Layer</h2>
							<p class="text-xs text-slate-500 mt-0.5">
								Automatic fallback, Scout cache, MCP templates, and write isolation
							</p>
						</div>
					</div>

					<form onSubmit={handleDispatch} class="mt-5 space-y-4">
						{/* Reusable MCP Prompt Template Picker */}
						<div>
							<label
								for="dispatch-template"
								class="block text-xs font-medium text-slate-700 mb-1.5"
							>
								Workflow Template (MCP Prompts)
							</label>
							<select
								id="dispatch-template"
								value={selectedTemplateId()}
								onChange={(e) => void handleApplyTemplate(e.currentTarget.value)}
								class="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
							>
								<option value="">Custom prompt (no template)</option>
								<For each={props.data.promptTemplates} keyed={(t) => t.id}>
									{(tpl) => (
										<option value={tpl().id} selected={selectedTemplateId() === tpl().id}>
											[{tpl().category}] {tpl().title} -&gt; {tpl().recommendedRole}
										</option>
									)}
								</For>
							</select>
						</div>

						<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
							<div>
								<label for="dispatch-role" class="block text-xs font-medium text-slate-700 mb-1.5">
									Role &amp; Strategy
								</label>
								<select
									id="dispatch-role"
									value={role()}
									onChange={(e) => handleRoleChange(e.currentTarget.value)}
									class="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
								>
									<For each={roleEntries()} keyed={([roleId]) => roleId}>
										{(entry) => (
											<option value={entry()[0]} selected={role() === entry()[0]}>
												{entry()[0]} ({entry()[1].strategy})
											</option>
										)}
									</For>
								</select>
							</div>

							<div>
								<label
									for="dispatch-harness"
									class="block text-xs font-medium text-slate-700 mb-1.5"
								>
									Source Harness
								</label>
								<select
									id="dispatch-harness"
									value={sourceHarness()}
									onChange={(e) => setSourceHarness(e.currentTarget.value as HarnessId)}
									class="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
								>
									<For each={HARNESS_OPTIONS}>
										{(opt) => <option value={opt.id}>{opt.label}</option>}
									</For>
								</select>
							</div>
						</div>

						<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
							<div>
								<label for="dispatch-tier" class="block text-xs font-medium text-slate-700 mb-1.5">
									Tier Override (ADR-0007)
								</label>
								<select
									id="dispatch-tier"
									value={tier()}
									onChange={(e) => setTier(e.currentTarget.value as ModelTier | '')}
									class="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
								>
									<option value="">Auto (role profile default)</option>
									<option value="cheap">cheap</option>
									<option value="standard">standard</option>
									<option value="capable">capable</option>
								</select>
							</div>

							<div>
								<label
									for="dispatch-domain"
									class="block text-xs font-medium text-slate-700 mb-1.5"
								>
									Domain Label (ADR-0007)
								</label>
								<select
									id="dispatch-domain"
									value={domain()}
									onChange={(e) => setDomain(e.currentTarget.value as DomainLabel | '')}
									class="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
								>
									<option value="">Auto (classifier branch)</option>
									<option value="security">security</option>
									<option value="ui">ui</option>
									<option value="data-migration">data-migration</option>
									<option value="backend-api">backend-api</option>
									<option value="research-docs">research-docs</option>
									<option value="testing">testing</option>
								</select>
							</div>
						</div>

						<div>
							<label for="dispatch-context" class="block text-xs font-medium text-slate-700 mb-1.5">
								Shared Context (session / contextId)
							</label>
							<input
								id="dispatch-context"
								type="text"
								value={contextId()}
								onInput={(e) => setContextId(e.currentTarget.value)}
								placeholder="ctx-auth-migration"
								class="w-full h-10 px-3 text-sm font-mono bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
							/>
						</div>

						<div>
							<label for="dispatch-prompt" class="block text-xs font-medium text-slate-700 mb-1.5">
								Task Prompt
							</label>
							<textarea
								id="dispatch-prompt"
								rows={4}
								value={prompt()}
								onInput={(e) => setPrompt(e.currentTarget.value)}
								placeholder="e.g., Add TTL validation to shared memory or run a fast read-only query in scout role..."
								class="w-full p-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
							/>
						</div>

						<div>
							<label for="dispatch-files" class="block text-xs font-medium text-slate-700 mb-1.5">
								Target Files for Routing Policy DSL (optional, comma-separated)
							</label>
							<input
								id="dispatch-files"
								type="text"
								value={targetFilesRaw()}
								onInput={(e) => setTargetFilesRaw(e.currentTarget.value)}
								placeholder="e.g., src/core/security.ts, src/auth/oauth.ts"
								class="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
							/>
						</div>

						<div class="space-y-2.5 pt-1">
							<label class="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer">
								<input
									type="checkbox"
									checked={isolate()}
									onChange={(e) => setIsolate(e.currentTarget.checked)}
									class="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
								/>
								<span>
									Isolated git worktree + OS sandbox
									<span class="block text-xs text-slate-500">
										Writes never modify the main branch directly.
									</span>
								</span>
							</label>

							<label class="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer">
								<input
									type="checkbox"
									checked={requireApproval()}
									onChange={(e) => setRequireApproval(e.currentTarget.checked)}
									class="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
								/>
								<span>Require human diff approval (INPUT_REQUIRED)</span>
							</label>

							<Show when={isolate()}>
								<label class="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer">
									<input
										type="checkbox"
										checked={runGate()}
										onChange={(e) => setRunGate(e.currentTarget.checked)}
										class="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
									/>
									<span>
										Automatic Test &amp; Lint Gate before review
										<span class="block text-xs text-slate-500">
											Runs lint/test inside the isolated worktree (1 auto-fix retry on failure).
										</span>
									</span>
								</label>
							</Show>

							<label class="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer">
								<input
									type="checkbox"
									checked={simulateLimitPrimary()}
									onChange={(e) => setSimulateLimitPrimary(e.currentTarget.checked)}
									class="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
								/>
								<span>
									Simulate primary agent rate limit (429)
									<span class="block text-xs text-slate-500">
										Verifies automatic fallback chain, breaker trip, and compacted handoff capsule.
									</span>
								</span>
							</label>

							<Show when={role() === 'scout'}>
								<label class="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer">
									<input
										type="checkbox"
										checked={bypassCache()}
										onChange={(e) => setBypassCache(e.currentTarget.checked)}
										class="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
									/>
									<span>
										Refresh without Scout Semantic Cache
										<span class="block text-xs text-slate-500">
											Default mode serves repeated read-only queries on the same git tree under 10
											ms.
										</span>
									</span>
								</label>
							</Show>
						</div>

						<Show when={formError()}>
							<div
								role="alert"
								class="p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md"
							>
								{formError()}
							</div>
						</Show>

						<Show when={lastFeedback()}>
							<div
								role="status"
								class="p-3 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md space-y-1"
							>
								<div>{lastFeedback()}</div>
								<Show when={lastPolicyDecision()}>
									{(pd) => (
										<div class="font-mono text-[11px] text-emerald-900">
											Policy: {pd().matchedRuleName ?? 'default'} · role={pd().effectiveRole} · net=
											{pd().networkPolicy.mode}
										</div>
									)}
								</Show>
							</div>
						</Show>

						<div class="pt-2 flex items-center justify-between gap-3">
							<span class="text-xs text-slate-500 truncate">
								Chain:{' '}
								<span class="font-mono text-slate-700">
									{(
										props.data.roleProfiles[role()]?.backends
										?? props.data.roleProfiles[role()]?.members
										?? []
									)
										.slice(0, 4)
										.join(' -> ')}
								</span>
							</span>
							<button
								type="submit"
								disabled={submitting()}
								class="px-4 py-2.5 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
							>
								{submitting() ? 'Dispatching...' : 'Run Task'}
							</button>
						</div>
					</form>
				</section>

				{/* Right: Active Task / Pending Patch Inspector */}
				<section class="xl:col-span-7 bg-white border border-slate-200 rounded-lg p-6">
					<div class="flex items-center justify-between gap-4 pb-4 border-b border-slate-100">
						<div>
							<h2 class="text-base font-semibold text-slate-900">Task Detail &amp; Patch Review</h2>
							<p class="text-xs text-slate-500 mt-0.5">
								Human approval of isolated diff (A2A TASK_STATE_INPUT_REQUIRED / MCP review_patch)
							</p>
						</div>
						<Show when={activeTask()}>
							{(task) => {
								const st = () =>
									STATE_LABELS[task().state] ?? { text: task().state, tone: 'text-slate-700' };
								return (
									<div class="text-xs font-medium whitespace-nowrap shrink-0">
										<span class={st().tone}>{st().text}</span>
										<span class="text-slate-300 mx-1.5">·</span>
										<span class="font-mono text-slate-500">{task().id.slice(0, 12)}</span>
									</div>
								);
							}}
						</Show>
					</div>

					<Show when={props.data.pendingApprovals.length > 0}>
						<div class="mt-3 flex flex-wrap items-center gap-1.5 pb-3 border-b border-slate-100">
							<span class="text-xs font-medium text-amber-800 mr-1">
								Approval Inbox ({props.data.pendingApprovals.length}):
							</span>
							<For each={props.data.pendingApprovals}>
								{(pendingTask) => {
									const isSelected = () => activeTask()?.id === pendingTask.id;
									return (
										<button
											type="button"
											onClick={() => setSelectedTaskId(pendingTask.id)}
											class={`px-2 py-1 rounded text-xs font-mono border transition-colors ${
												isSelected()
													? 'bg-amber-100 border-amber-400 text-amber-950 font-semibold'
													: 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
											}`}
										>
											{pendingTask.role ?? 'task'} · {pendingTask.id.slice(0, 8)}
										</button>
									);
								}}
							</For>
						</div>
					</Show>

					<Show
						when={activeTask()}
						fallback={
							<div class="py-12 text-center text-sm text-slate-500">
								No tasks dispatched yet. Fill out the prompt on the left to start agent
								coordination.
							</div>
						}
					>
						{(task) => (
							<div class="mt-4 space-y-4">
								<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600">
									<span>
										Role: <strong class="font-medium text-slate-900">{task().role ?? '-'}</strong>
									</span>
									<span aria-hidden="true" class="text-slate-300">
										·
									</span>
									<span>
										Source: <strong class="font-mono text-slate-800">{task().sourceHarness}</strong>
									</span>
									<span aria-hidden="true" class="text-slate-300">
										·
									</span>
									<span>
										Handled by:{' '}
										<strong class="font-mono text-slate-800">
											{task().handledBy ?? 'pending'}
										</strong>
									</span>
									<span aria-hidden="true" class="text-slate-300">
										·
									</span>
									<span>
										Context: <strong class="font-mono text-slate-800">{task().contextId}</strong>
									</span>
								</div>

								<Show when={task().outputText}>
									<div>
										<div class="text-xs font-medium text-slate-500 mb-1.5">Agent Output</div>
										<pre class="p-3.5 text-xs leading-relaxed bg-slate-50 border border-slate-200 rounded-md text-slate-800 whitespace-pre-wrap overflow-x-auto max-h-48">
											{task().outputText}
										</pre>
									</div>
								</Show>

								{/* Test & Lint Gate Report */}
								<Show when={task().pending?.gateReport}>
									{(gate) => (
										<div
											class={`p-3 rounded-md border text-xs space-y-1.5 ${
												gate().passed
													? 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
													: 'bg-red-50 border-red-200 text-red-950'
											}`}
										>
											<div class="flex items-center justify-between gap-2 font-medium">
												<span>
													Verification Gate (Test &amp; Lint Gate):{' '}
													<strong class="font-mono">{gate().passed ? 'PASS' : 'FAIL'}</strong>
													<Show when={gate().retried}> · after auto-fix retry</Show>
												</span>
												<Show when={task().pending?.networkPolicy}>
													{(np) => <span class="font-mono text-[11px]">Net: {np().mode}</span>}
												</Show>
											</div>
											<div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 font-mono text-[11px]">
												<For each={gate().checks}>
													{(chk) => (
														<div class="flex items-center justify-between gap-2 bg-white/80 px-2.5 py-1 rounded border border-slate-200/70">
															<span>
																{chk.ok ? 'OK' : 'FAIL'} · {chk.name}
															</span>
															<span class="text-slate-500 tabular-nums">{chk.durationMs} ms</span>
														</div>
													)}
												</For>
											</div>
										</div>
									)}
								</Show>

								{/* Worktree Conflict Detection Banner */}
								<Show
									when={
										(liveConflicts().length > 0
											? liveConflicts()
											: (task().pending?.conflicts ?? [])
										).length > 0
									}
								>
									<div
										role="alert"
										class="p-3 text-xs bg-amber-50 border border-amber-300 rounded-md text-amber-950 space-y-1"
									>
										<div class="font-semibold">Concurrent git worktree collision detected</div>
										<For
											each={
												liveConflicts().length > 0
													? liveConflicts()
													: (task().pending?.conflicts ?? [])
											}
										>
											{(c) => (
												<div class="text-[11px]">
													<span class="font-mono font-medium">{c.overlappingFiles.join(', ')}</span>{' '}
													— {c.mergePreview}
												</div>
											)}
										</For>
									</div>
								</Show>

								<Show when={task().diffText}>
									<div>
										<div class="flex items-center justify-between mb-1.5">
											<span class="text-xs font-medium text-slate-500">
												Proposed Git Diff (Hunk-Level Review)
											</span>
											<Show when={totalHunksCount() > 0}>
												<span class="text-xs font-mono text-slate-600 tabular-nums">
													Selected {selectedHunkIds().length}/{totalHunksCount()} hunks
												</span>
											</Show>
										</div>

										<Show
											when={parsedFiles().length > 0 && task().state === 'input-required'}
											fallback={
												<pre class="p-3.5 text-xs leading-relaxed bg-slate-900 text-slate-100 rounded-md overflow-x-auto max-h-60 font-mono">
													{task().diffText}
												</pre>
											}
										>
											<div class="space-y-2.5 max-h-72 overflow-y-auto pr-1">
												<For each={parsedFiles()}>
													{(file) => (
														<div class="border border-slate-200 rounded-md overflow-hidden">
															<div class="px-3 py-1.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-mono">
																<span class="font-semibold text-slate-900">{file.filePath}</span>
																<span class="tabular-nums">
																	<span class="text-emerald-700">+{file.additions}</span>{' '}
																	<span class="text-red-700">-{file.deletions}</span>
																</span>
															</div>
															<div class="divide-y divide-slate-100">
																<For each={file.hunks}>
																	{(hunk) => (
																		<div class="p-2.5 space-y-1.5">
																			<label class="flex items-center gap-2 text-xs font-mono text-slate-700 cursor-pointer">
																				<input
																					type="checkbox"
																					checked={selectedHunkIds().includes(hunk.id)}
																					onChange={() => toggleHunkId(hunk.id)}
																					class="h-4 w-4 rounded border-slate-300 text-blue-700"
																				/>
																				<span class="font-semibold text-blue-800">
																					{hunk.header}
																				</span>
																				<span class="text-slate-500 tabular-nums">
																					(+{hunk.additions}/-{hunk.deletions})
																				</span>
																			</label>
																			<pre class="p-2.5 text-[11px] leading-relaxed bg-slate-900 text-slate-100 rounded overflow-x-auto max-h-40 font-mono">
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
									</div>
								</Show>

								<Show when={task().state === 'input-required' && task().pending}>
									<div class="pt-3 border-t border-slate-100 space-y-3">
										<div class="flex flex-col sm:flex-row gap-2">
											<label for="patch-revision-input" class="sr-only">
												Patch revision feedback
											</label>
											<input
												id="patch-revision-input"
												type="text"
												value={revisionNote()}
												onInput={(e) => setRevisionNote(e.currentTarget.value)}
												placeholder="Optional revision feedback in the same worktree..."
												class="flex-1 h-10 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
											/>
											<button
												type="button"
												disabled={reviewBusy()}
												onClick={() => handleReviewAction(task().id, 'revise')}
												class="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
											>
												Revise diff
											</button>
										</div>

										<div class="flex flex-wrap items-center gap-2.5">
											<button
												type="button"
												disabled={
													reviewBusy() || (totalHunksCount() > 0 && selectedHunkIds().length === 0)
												}
												onClick={() => handleReviewAction(task().id, 'approve', true)}
												class="px-4 py-2 text-sm font-medium text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
											>
												{totalHunksCount() > 0
													? `Approve selected hunks (${selectedHunkIds().length}/${totalHunksCount()})`
													: 'Approve patch'}
											</button>
											<button
												type="button"
												disabled={reviewBusy()}
												onClick={() => handleReviewAction(task().id, 'reject')}
												class="px-4 py-2 text-sm font-medium text-red-700 bg-white border border-red-300 hover:bg-red-50 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
											>
												Reject &amp; clean up
											</button>
										</div>
									</div>
								</Show>
							</div>
						)}
					</Show>
				</section>
			</div>

			{/* Recent Tasks Table */}
			<section class="bg-white border border-slate-200 rounded-lg overflow-hidden">
				<div class="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
					<h2 class="text-base font-semibold text-slate-900">Task History</h2>
					<button
						type="button"
						onClick={() => props.onNavigate('events')}
						class="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
					>
						Open unified log
					</button>
				</div>
				<div class="overflow-x-auto">
					<table class="w-full text-left border-collapse">
						<thead>
							<tr class="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
								<th class="py-2.5 px-4">Task ID</th>
								<th class="py-2.5 px-4">Role</th>
								<th class="py-2.5 px-4">Source / Handled by</th>
								<th class="py-2.5 px-4">Context</th>
								<th class="py-2.5 px-4">Status</th>
								<th class="py-2.5 px-4 text-right">Actions</th>
							</tr>
						</thead>
						<tbody class="divide-y divide-slate-100 text-sm">
							<For each={props.data.tasks} keyed={(t) => t.id}>
								{(task) => {
									const st = () =>
										STATE_LABELS[task().state] ?? { text: task().state, tone: 'text-slate-700' };
									const isSelected = () => activeTask()?.id === task().id;
									return (
										<tr class={isSelected() ? 'bg-blue-50/50' : 'hover:bg-slate-50'}>
											<td class="py-2.5 px-4 font-mono text-xs text-slate-700 tabular-nums">
												{task().id.slice(0, 14)}
											</td>
											<td class="py-2.5 px-4 text-slate-900 font-medium">{task().role ?? '-'}</td>
											<td class="py-2.5 px-4 text-xs text-slate-600 font-mono">
												{task().sourceHarness} -&gt; {task().handledBy ?? '-'}
											</td>
											<td class="py-2.5 px-4 text-xs font-mono text-slate-500">
												{task().contextId}
											</td>
											<td class={`py-2.5 px-4 text-xs font-medium ${st().tone}`}>{st().text}</td>
											<td class="py-2.5 px-4 text-right">
												<button
													type="button"
													onClick={() => setSelectedTaskId(task().id)}
													class="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap cursor-pointer"
												>
													View detail
												</button>
											</td>
										</tr>
									);
								}}
							</For>
						</tbody>
					</table>
				</div>
			</section>

			<DagOrchestratorPanel runs={props.data.dagRuns} onRefresh={props.onRefresh} />
		</div>
	);
}
