import type {
	Council5Agent,
	Council5Decision,
	Council7Agent,
	UserStoryItem,
} from '../core/council5Data';
import type { HubDocumentationBundle } from '../core/docsData';
import type { FinOpsBudgetStatus, OtlpExportPayload, PreHandoffAssessment } from '../core/finops';
import type { ChainVerificationReport, EncryptedMemoryBundle } from '../core/security';
import type {
	HarnessSyncPlanItem,
	HealthProbeItem,
	InstructionSourceSummary,
	InstructionTarget,
} from '../core/sync';
import type { ProdCouncilIdea } from '../core/thinkTankRound2Data';
import type { HarnessTosPolicy, HubTosAuditReport } from '../core/tosCompliance';
import type {
	AdaptiveAgentScore,
	CheckpointRecord,
	CheckpointReplayResult,
	CouncilIdea,
	DagNodeSpec,
	DagPlan,
	DagRunRecord,
	DomainLabel,
	FederationDispatchResult,
	FederationPeerHealth,
	FederationPeerRecord,
	HandoffCapsule,
	HarnessId,
	HarnessQueueLaneSnapshot,
	HubDefaults,
	HybridMemoryResult,
	MemoryEntry,
	MemoryKind,
	ModelTier,
	MemoryScope,
	ParsedPatchFile,
	PluginRegistrySnapshot,
	QuotaCheck,
	RoleProfileConfig,
	RoutingPolicyDecision,
	RoutingPolicyRule,
	SandboxBackendProbe,
	SandboxMode,
	SandboxNetworkPolicy,
	SandboxPreviewResult,
	SandboxRuntimeConfig,
	ScheduledJobRecord,
	ShadowBenchmarkResult,
	TaskRecord,
	TelemetrySummaryRow,
	TosCoordinationMode,
	UnifiedEvent,
	VerificationGateReport,
	WorktreeConflict,
} from '../core/types';

export interface PromptTemplateItem {
	id: string;
	title: string;
	category: 'Audit' | 'Migration' | 'Review' | 'Handoff' | 'Refactoring';
	recommendedRole: 'architect' | 'implementer' | 'scout' | 'reviewer';
	description: string;
	arguments: Array<{ name: string; label: string; placeholder: string; required: boolean }>;
}

export interface BackendOverviewItem {
	id: string;
	type: 'cli' | 'openrouter' | 'local-llm' | 'simulator';
	harness: HarnessId;
	layer: string;
	description: string;
	cmd?: string;
	baseUrl?: string;
	models?: string[];
	estimatedCostPerCallUsd?: number;
	quota?: { maxCalls: number; windowMinutes: number };
	quotaStatus: QuotaCheck;
	preHandoff: PreHandoffAssessment;
	breaker: {
		status: 'closed' | 'open' | 'half-open';
		failures: number;
		trips: number;
		remainingSec: number;
		lastError: string;
	};
}

export interface OverviewResponse {
	runtime: {
		nodeVersion: string;
		platform: string;
		pid?: number;
		singleton?: boolean;
		hubHome?: string;
		dbPath: string;
		mcpEndpoint: string;
		a2aEndpoint: string;
		mcpAppUri: string;
		mcpAppUrl: string;
	};
	defaults: HubDefaults;
	roleProfiles: Record<string, RoleProfileConfig>;
	backends: BackendOverviewItem[];
	warmPool: Array<{ agentId: string; active: boolean; pid?: number }>;
	telemetry: TelemetrySummaryRow[];
	tasks: TaskRecord[];
	pendingApprovals: TaskRecord[];
	events: UnifiedEvent[];
	memories: MemoryEntry[];
	handoffs: HandoffCapsule[];
	contexts: Array<{
		contextId: string;
		lastHarness: HarnessId | null;
		turnCount: number;
		updatedAt: string;
	}>;
	budgets: FinOpsBudgetStatus[];
	chainSummary: ChainVerificationReport;
	dlpSummary: { totalRedactedSecrets: number; eventsWithRedactions: number };
	scoutCache: { entries: number; totalHits: number };
	preHandoffAlerts: PreHandoffAssessment[];
	promptTemplates: PromptTemplateItem[];
	checkpoints: CheckpointRecord[];
	routingPolicies: RoutingPolicyRule[];
	adaptiveScores: Record<string, AdaptiveAgentScore[]>;
	roleNetworkPolicies: Record<string, SandboxNetworkPolicy>;
	scheduledJobs: ScheduledJobRecord[];
	schedulerActive: boolean;
	benchmarks: ShadowBenchmarkResult[];
	plugins: PluginRegistrySnapshot;
	mcpSubscriptions: {
		subscribableResources: string[];
		activeSessions: number;
		activeSubscriptions: Array<{ sessionId: string; uris: string[] }>;
		totalNotificationsPushed: number;
	};
	tosCompliance: HubTosAuditReport;
	harnessQueue: HarnessQueueLaneSnapshot[];
	sandboxConfig: SandboxRuntimeConfig;
	sandboxProbes: SandboxBackendProbe[];
	dagRuns: DagRunRecord[];
	federationPeers: FederationPeerRecord[];
}

export interface HarnessConfigItem {
	id: HarnessId;
	name: string;
	vendor: string;
	protocols: string[];
	cliBinary: string;
	configPath: string;
	handoffSupport: string;
	fallbackRole: string;
	snippetLabel: string;
	snippetLanguage: 'json' | 'bash' | 'toml';
	snippet: string;
	tosPolicy: HarnessTosPolicy;
}

export interface RoadmapResponse {
	council: Array<{ id: string; name: string; focus: string }>;
	ideas: CouncilIdea[];
	file: string;
}

export interface ThinkTankRound2Response {
	council: Array<{ id: string; name: string; focus: string }>;
	ideas: ProdCouncilIdea[];
	file: string;
}

export type DocsBundleResponse = HubDocumentationBundle;

export interface Council5Response {
	agents: Council5Agent[];
	decisions: Council5Decision[];
	userStories: UserStoryItem[];
	council7Agents?: Council7Agent[];
	council7Decisions?: Council5Decision[];
	council7Stories?: UserStoryItem[];
	file: string;
}

export function toErrorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	if (typeof err === 'string') return err;
	return String(err);
}

export function isAbortError(err: unknown): boolean {
	return (
		(err instanceof DOMException && err.name === 'AbortError')
		|| (err instanceof Error && err.name === 'AbortError')
	);
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
	const headers = new Headers(init?.headers);
	if (init?.body !== undefined && !headers.has('Content-Type')) {
		headers.set('Content-Type', 'application/json');
	}
	const res = await fetch(url, {
		...init,
		headers,
	});
	const raw = await res.text();
	let data: (T & { error?: string }) | null = null;
	if (raw.trim()) {
		try {
			data = JSON.parse(raw) as T & { error?: string };
		} catch {
			data = null;
		}
	}
	if (!res.ok) {
		throw new Error(data?.error || raw.trim().slice(0, 180) || `HTTP ${res.status}`);
	}
	if (data === null) {
		throw new Error(`Unexpected non-JSON server response (HTTP ${res.status}).`);
	}
	return data;
}

let cachedOverviewEtag: string | null = null;
let cachedOverviewData: OverviewResponse | null = null;

export async function fetchOverview(signal?: AbortSignal): Promise<OverviewResponse> {
	const headers = new Headers();
	if (cachedOverviewEtag && cachedOverviewData) {
		headers.set('If-None-Match', cachedOverviewEtag);
	}
	const res = await fetch('/api/overview', { signal, headers });
	if (res.status === 304 && cachedOverviewData) {
		return cachedOverviewData;
	}
	const raw = await res.text();
	let data: (OverviewResponse & { error?: string }) | null = null;
	try {
		data = raw ? (JSON.parse(raw) as OverviewResponse & { error?: string }) : null;
	} catch {
		data = null;
	}
	if (!res.ok) {
		throw new Error(data?.error || raw.trim().slice(0, 180) || `HTTP ${res.status}`);
	}
	if (data === null) {
		throw new Error(`Unexpected non-JSON server response (HTTP ${res.status}).`);
	}
	const etag = res.headers.get('etag');
	if (etag) {
		cachedOverviewEtag = etag;
		cachedOverviewData = data;
	}
	return data;
}

export function coordinateTaskApi(payload: {
	prompt: string;
	mode?: 'auto' | 'single' | 'dag' | 'best_of_n' | 'review';
	role?: string;
	contextId?: string;
	isolate?: boolean;
	requireApproval?: boolean;
	autoVerify?: boolean;
	owns?: string[];
	evalCmd?: string;
	n?: number;
}) {
	return requestJson<{
		ok: boolean;
		resolvedMode: 'single' | 'dag' | 'best_of_n';
		resolvedRole: string;
		envelope: Record<string, unknown>;
	}>('/api/coordinate', {
		method: 'POST',
		body: JSON.stringify({ ...payload, sourceHarness: 'ui' }),
	});
}

export function dispatchTask(payload: {
	role?: string;
	agent?: string;
	tier?: ModelTier;
	domain?: DomainLabel;
	prompt: string;
	contextId?: string;
	sourceHarness?: HarnessId;
	isolate?: boolean;
	requireApproval?: boolean;
	runGate?: boolean;
	targetFiles?: string[];
	simulateLimitPrimary?: boolean;
	bypassCache?: boolean;
}) {
	return requestJson<{
		ok: boolean;
		task: TaskRecord;
		result?: {
			cacheHit?: boolean;
			durationMs?: number;
			preHandoffTriggered?: boolean;
			gateReport?: VerificationGateReport;
			policyDecision?: RoutingPolicyDecision;
		};
	}>('/api/tasks/dispatch', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function fetchTaskHunks(taskId: string, signal?: AbortSignal) {
	return requestJson<{
		taskId: string;
		files: ParsedPatchFile[];
		conflicts: WorktreeConflict[];
		gateReport: VerificationGateReport | null;
		networkPolicy: SandboxNetworkPolicy | null;
	}>(`/api/tasks/${encodeURIComponent(taskId)}/hunks`, { signal });
}

export function reviewPatch(
	taskId: string,
	action: 'approve' | 'reject' | 'revise',
	feedback?: string,
	selectedHunks?: string[],
) {
	return requestJson<{ ok: boolean; message?: string; task: TaskRecord }>(
		`/api/tasks/${encodeURIComponent(taskId)}/review`,
		{
			method: 'POST',
			body: JSON.stringify({ action, feedback, selectedHunks }),
		},
	);
}

export function tripBreaker(target: string, reason?: string) {
	return requestJson<{ ok: boolean; message: string }>('/api/breakers/trip', {
		method: 'POST',
		body: JSON.stringify({ target, reason, cooldownSec: 180 }),
	});
}

export function resetBreaker(target = 'all') {
	return requestJson<{ ok: boolean; message: string }>('/api/breakers/reset', {
		method: 'POST',
		body: JSON.stringify({ target }),
	});
}

export function createMemory(payload: {
	title: string;
	content: string;
	scope: MemoryScope;
	kind: MemoryKind;
	contextId?: string | null;
	sourceHarness: HarnessId;
	tags: string[];
	pinned: boolean;
	ttlSeconds?: number | null;
	boundFiles?: string[];
}) {
	return requestJson<{ memory: MemoryEntry & { dlpRedactedCount?: number } }>('/api/memories', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function togglePinMemory(id: string) {
	return requestJson<{ memory: MemoryEntry }>(`/api/memories/${encodeURIComponent(id)}/pin`, {
		method: 'POST',
	});
}

export function deleteMemory(id: string) {
	return requestJson<{ ok: boolean }>(`/api/memories/${encodeURIComponent(id)}`, {
		method: 'DELETE',
	});
}

export function hybridSearchMemoriesApi(query: string, scope = 'all', includeStale = true) {
	const params = new URLSearchParams({
		q: query,
		scope,
		includeStale: String(includeStale),
	});
	return requestJson<{ query: string; results: HybridMemoryResult[] }>(
		`/api/memories/hybrid?${params.toString()}`,
	);
}

export function detectStaleMemoriesApi() {
	return requestJson<{ checked: number; newlyStale: number; staleIds: string[] }>(
		'/api/memories/detect-stale',
		{ method: 'POST', body: JSON.stringify({}) },
	);
}

export function revalidateMemoryApi(id: string, ttlSeconds?: number) {
	return requestJson<{ memory: MemoryEntry }>(
		`/api/memories/${encodeURIComponent(id)}/revalidate`,
		{ method: 'POST', body: JSON.stringify({ ttlSeconds }) },
	);
}

export function createCheckpointApi(payload: {
	contextId: string;
	label: string;
	sourceHarness?: HarnessId;
	note?: string;
}) {
	return requestJson<{ checkpoint: CheckpointRecord }>('/api/checkpoints', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function replayCheckpointApi(
	checkpointId: string,
	payload: { targetHarness: HarnessId; newContextId?: string },
) {
	return requestJson<{ replay: CheckpointReplayResult }>(
		`/api/checkpoints/${encodeURIComponent(checkpointId)}/replay`,
		{ method: 'POST', body: JSON.stringify(payload) },
	);
}

export function saveRoutingPolicyApi(rule: {
	id?: string;
	name: string;
	enabled: boolean;
	priority: number;
	fileGlobs: string[];
	promptPattern?: string;
	targetRole?: string;
	isolate?: boolean;
	requireApproval?: boolean;
	runGate?: boolean;
	sandbox?: 'auto' | 'seatbelt' | 'bwrap' | 'none';
	networkPolicy?: SandboxNetworkPolicy;
	reason: string;
}) {
	return requestJson<{ policy: RoutingPolicyRule; policies: RoutingPolicyRule[] }>(
		'/api/policies',
		{
			method: 'POST',
			body: JSON.stringify(rule),
		},
	);
}

export function deleteRoutingPolicyApi(id: string) {
	return requestJson<{ ok: boolean; policies: RoutingPolicyRule[] }>(
		`/api/policies/${encodeURIComponent(id)}`,
		{ method: 'DELETE' },
	);
}

export function evaluateRoutingPolicyApi(payload: {
	prompt: string;
	role?: string;
	targetFiles?: string[];
}) {
	return requestJson<{ decision: RoutingPolicyDecision }>('/api/policies/evaluate', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function runShadowBenchmarkApi(payload: {
	prompt: string;
	agentA: string;
	agentB: string;
	isolate?: boolean;
}) {
	return requestJson<{ benchmark: ShadowBenchmarkResult }>('/api/benchmarks/run', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function saveScheduledJobApi(payload: {
	id?: string;
	name: string;
	enabled: boolean;
	triggerType: 'cron' | 'git-hook';
	cronExpr?: string | null;
	gitHook?: 'pre-commit' | 'pre-push' | 'post-merge' | null;
	role: string;
	prompt: string;
	isolate: boolean;
}) {
	return requestJson<{ job: ScheduledJobRecord; jobs: ScheduledJobRecord[] }>(
		'/api/scheduler/jobs',
		{ method: 'POST', body: JSON.stringify(payload) },
	);
}

export function toggleScheduledJobApi(id: string, enabled: boolean) {
	return requestJson<{ job: ScheduledJobRecord; jobs: ScheduledJobRecord[] }>(
		`/api/scheduler/jobs/${encodeURIComponent(id)}/toggle`,
		{ method: 'POST', body: JSON.stringify({ enabled }) },
	);
}

export function runScheduledJobNowApi(id: string) {
	return requestJson<{
		ok: boolean;
		text: string;
		nextRunAt: string | null;
		job: ScheduledJobRecord;
	}>(`/api/scheduler/jobs/${encodeURIComponent(id)}/run`, {
		method: 'POST',
		body: JSON.stringify({}),
	});
}

export function fetchGitHookScriptApi(id: string) {
	return requestJson<{ hookFile: string; script: string }>(
		`/api/scheduler/jobs/${encodeURIComponent(id)}/hook-script`,
	);
}

export function deleteScheduledJobApi(id: string) {
	return requestJson<{ ok: boolean; jobs: ScheduledJobRecord[] }>(
		`/api/scheduler/jobs/${encodeURIComponent(id)}`,
		{ method: 'DELETE' },
	);
}

export function reloadPluginsApi() {
	return requestJson<PluginRegistrySnapshot>('/api/plugins/reload', {
		method: 'POST',
		body: JSON.stringify({}),
	});
}

export function createHandoff(payload: {
	contextId: string;
	fromHarness: HarnessId;
	toHarness: HarnessId;
	reason: string;
	note?: string;
	compact?: boolean;
}) {
	return requestJson<{ handoff: HandoffCapsule }>('/api/handoffs', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function verifyAuditChain() {
	return requestJson<ChainVerificationReport>('/api/events/verify-chain');
}

export function fetchOtlpExport(limit = 80) {
	return requestJson<OtlpExportPayload>(`/api/events/otlp?limit=${limit}`);
}

export function saveFinOpsBudget(payload: {
	harness: HarnessId;
	dailyLimitUsd: number;
	weeklyLimitUsd: number;
	softWarnRatio?: number;
	hardFallbackToFree?: boolean;
}) {
	return requestJson<{ ok: boolean; budgets: FinOpsBudgetStatus[] }>('/api/finops/budgets', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function runHealthProbe() {
	return requestJson<{ probedAt: string; results: HealthProbeItem[] }>('/api/health-probe', {
		method: 'POST',
		body: JSON.stringify({}),
	});
}

export function exportEncryptedBundle(passphrase: string, scope = 'all') {
	return requestJson<{ ok: boolean; filename: string; bundle: EncryptedMemoryBundle }>(
		'/api/memory/bundle/export',
		{
			method: 'POST',
			body: JSON.stringify({ passphrase, scope }),
		},
	);
}

export function importEncryptedBundle(bundle: Record<string, unknown>, passphrase: string) {
	return requestJson<{
		ok: boolean;
		imported: number;
		skippedDuplicates: number;
		verifiedSha256: boolean;
		exportedAt: string;
	}>('/api/memory/bundle/import', {
		method: 'POST',
		body: JSON.stringify({ bundle, passphrase }),
	});
}

export function fetchHarnessSyncPlan(signal?: AbortSignal) {
	return requestJson<{ plan: HarnessSyncPlanItem[] }>('/api/sync/harnesses', { signal });
}

export function applyHarnessSyncFiles(ids?: string[]) {
	return requestJson<{
		ok: boolean;
		written: string[];
		unchanged: string[];
		plan: HarnessSyncPlanItem[];
	}>('/api/sync/harnesses', {
		method: 'POST',
		body: JSON.stringify({ ids }),
	});
}

export function fetchInstructionsSyncPlan(signal?: AbortSignal) {
	return requestJson<{ targets: InstructionTarget[]; sources?: InstructionSourceSummary }>(
		'/api/sync/instructions',
		{ signal },
	);
}

export function applyInstructionsSyncFiles(ids?: string[]) {
	return requestJson<{
		ok: boolean;
		written: string[];
		unchanged: string[];
		targets: InstructionTarget[];
		sources?: InstructionSourceSummary;
	}>('/api/sync/instructions', {
		method: 'POST',
		body: JSON.stringify({ ids }),
	});
}

export function renderPromptTemplate(templateId: string, args: Record<string, string>) {
	return requestJson<{
		id: string;
		title: string;
		recommendedRole: string;
		renderedPrompt: string;
	}>('/api/prompts/render', {
		method: 'POST',
		body: JSON.stringify({ templateId, args }),
	});
}

export function clearScoutCache() {
	return requestJson<{ ok: boolean; cleared: number }>('/api/cache/scout', {
		method: 'DELETE',
	});
}

export function fetchHarnesses(signal?: AbortSignal) {
	return requestJson<{ hubUrl: string; harnesses: HarnessConfigItem[] }>('/api/harnesses', {
		signal,
	});
}

export function fetchTosAudit(signal?: AbortSignal) {
	return requestJson<HubTosAuditReport>('/api/tos/audit', { signal });
}

export function updateTosCoordinationModeApi(mode: TosCoordinationMode) {
	return requestJson<{ ok: boolean; mode: TosCoordinationMode; audit: HubTosAuditReport }>(
		'/api/tos/mode',
		{
			method: 'PUT',
			body: JSON.stringify({ mode }),
		},
	);
}

export function fetchRoadmap(signal?: AbortSignal) {
	return requestJson<RoadmapResponse>('/api/roadmap', { signal });
}

export function fetchThinkTankRound2(signal?: AbortSignal) {
	return requestJson<ThinkTankRound2Response>('/api/think-tank-r2', { signal });
}

export function fetchDocsBundle(signal?: AbortSignal) {
	return requestJson<DocsBundleResponse>('/api/docs', { signal });
}

export function fetchCouncil5(signal?: AbortSignal) {
	return requestJson<Council5Response>('/api/council5', { signal });
}

// --- Configurable Sandbox (srt / microsandbox), DAG Orchestrator, and A2A Federation APIs ---

export function saveSandboxConfigApi(config: SandboxRuntimeConfig) {
	return requestJson<{
		ok: boolean;
		sandboxConfig: SandboxRuntimeConfig;
		probes: SandboxBackendProbe[];
	}>('/api/sandbox/config', {
		method: 'PUT',
		body: JSON.stringify(config),
	});
}

export function probeSandboxBackendsApi() {
	return requestJson<{ ok: boolean; probes: SandboxBackendProbe[]; checkedAt: string }>(
		'/api/sandbox/probe',
		{ method: 'POST' },
	);
}

export function previewSandboxApi(payload: {
	mode: SandboxMode;
	networkPolicy?: SandboxNetworkPolicy;
	sandboxConfig?: SandboxRuntimeConfig;
	sampleCmd?: string;
}) {
	return requestJson<SandboxPreviewResult>('/api/sandbox/preview', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function validateDagApi(payload: { objective?: string; nodes?: DagNodeSpec[] }) {
	return requestJson<{ ok: boolean; plan: DagPlan }>('/api/dag/validate', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function runDagApi(payload: {
	objective: string;
	contextId?: string;
	abortOnFailure?: boolean;
	nodes?: DagNodeSpec[];
}) {
	return requestJson<{ ok: boolean; run: DagRunRecord }>('/api/dag/run', {
		method: 'POST',
		body: JSON.stringify(payload),
	});
}

export function saveFederationPeerApi(payload: {
	id?: string;
	name: string;
	url: string;
	roles: string[];
	authMode: 'none' | 'bearer' | 'mtls';
	authEnvVar?: string | null;
	enabled?: boolean;
	timeoutMs?: number;
}) {
	return requestJson<{ ok: boolean; peer: FederationPeerRecord; peers: FederationPeerRecord[] }>(
		'/api/federation/peers',
		{
			method: 'POST',
			body: JSON.stringify(payload),
		},
	);
}

export function deleteFederationPeerApi(peerId: string) {
	return requestJson<{ ok: boolean; peers: FederationPeerRecord[] }>(
		`/api/federation/peers/${encodeURIComponent(peerId)}`,
		{ method: 'DELETE' },
	);
}

export function probeFederationPeerApi(peerId: string) {
	return requestJson<{
		ok: boolean;
		health: FederationPeerHealth;
		peer: FederationPeerRecord | null;
	}>(`/api/federation/peers/${encodeURIComponent(peerId)}/probe`, {
		method: 'POST',
	});
}

export function dispatchFederationPeerApi(
	peerId: string,
	payload: { role: string; prompt: string; contextId?: string; fallbackToLocal?: boolean },
) {
	return requestJson<FederationDispatchResult>(
		`/api/federation/peers/${encodeURIComponent(peerId)}/dispatch`,
		{
			method: 'POST',
			body: JSON.stringify(payload),
		},
	);
}

export async function callMcpJsonRpc(method: string, params: Record<string, unknown> = {}) {
	const res = await fetch('/mcp', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: Date.now(),
			method,
			params,
		}),
	});
	const text = await res.text();
	if (!res.ok) {
		throw new Error(text.trim().slice(0, 180) || `MCP HTTP ${res.status}`);
	}
	if (text.trim().startsWith('event:') || text.trim().startsWith('data:')) {
		const dataLines = text
			.split(/\r?\n/)
			.filter((l) => l.startsWith('data:'))
			.map((l) => l.slice(5).trim())
			.filter(Boolean);
		const last = dataLines[dataLines.length - 1];
		return last ? JSON.parse(last) : { raw: text };
	}
	return JSON.parse(text);
}

export function subscribeEventStream(
	onEvent: (event: UnifiedEvent) => void,
	onStatusChange?: (connected: boolean) => void,
): () => void {
	const es = new EventSource('/api/events/stream');
	es.addEventListener('connected', () => onStatusChange?.(true));
	es.addEventListener('hub-event', (e) => {
		try {
			const parsed = JSON.parse((e as MessageEvent).data) as UnifiedEvent;
			onEvent(parsed);
		} catch {
			// ignore malformed event
		}
	});
	es.addEventListener('error', () => onStatusChange?.(false));
	return () => {
		es.close();
		onStatusChange?.(false);
	};
}
