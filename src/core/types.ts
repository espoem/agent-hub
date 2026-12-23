import type { RunStatus } from './execution/submit';
import type { QuotaBandThresholds } from './finops';
import type { BackendPlaces, UnattendedConfig, VmBackendConfig } from './vmAgent';

export type StrategyType = 'fallback' | 'race' | 'council';

export type RuntimeId =
	| 'antigravity'
	| 'claude-code'
	| 'opencode'
	| 'pi'
	| 'copilot'
	| 'amp'
	| 'codex'
	| 'openrouter'
	| 'local-llm'
	| 'hub-simulator';

export type HarnessId = RuntimeId | 'mcp' | 'a2a' | 'acp' | 'ui';

export type RoleType =
	| 'dispatcher'
	| 'orchestrator'
	| 'scout'
	| 'researcher'
	| 'planner'
	| 'architect'
	| 'implementer'
	| 'verifier'
	| 'reviewer'
	| 'juror'
	| 'challenger'
	| 'integrator'
	| 'advisor'
	| 'designer';

export type ModelTier = 'cheap' | 'standard' | 'capable';

export type DomainLabel =
	| 'security'
	| 'ui'
	| 'data-migration'
	| 'backend-api'
	| 'research-docs'
	| 'testing';

export type DomainSource = 'caller' | 'local-classifier' | 'model-classifier' | 'default';

export type OrchestrationPattern =
	| 'single'
	| 'builder-verifier'
	| 'lanes'
	| 'best-of-n'
	| 'council'
	| 'team-review';

export interface RoutingDecisionInfo {
	domain: DomainLabel | null;
	domainSource: DomainSource;
	domainConfidence: number | null;
	pattern: OrchestrationPattern;
	tier: ModelTier | null;
	highRiskTriggers: string[];
	reasons: string[];
}

export type EffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type ExecutionRoute = 'inline' | 'ephemeral' | 'durable';

export type ContextMode =
	| 'minimal_handoff'
	| 'decision_context'
	| 'independent_review'
	| 'blind_eval';

export type OwnershipMode = 'root_owned' | 'worker_owned' | 'subtree_owned' | 'review_only';

export type ArtifactMode =
	| 'none'
	| 'findings'
	| 'plan'
	| 'architecture'
	| 'implementation'
	| 'review'
	| 'design'
	| 'integration';

export interface ModelCandidateSpec {
	runtime?: RuntimeId;
	model: string;
	effort?: EffortLevel;
}

export type ModelCandidateEntry = string | ModelCandidateSpec;

export interface RoleRoutingConfig {
	routes: ExecutionRoute[];
	default_route: ExecutionRoute;
	context_mode: ContextMode;
	ownership: OwnershipMode;
	artifact_mode: ArtifactMode;
	can_nest: boolean;
	allowed_artifact_modes: ArtifactMode[];
}

export interface RuntimeCatalogModelEntry {
	id: string;
	rawId?: string;
	provider?: string;
	capabilities?: string[];
	contextWindow?: number;
}

export interface RuntimeCatalogSnapshot {
	runtimeId: RuntimeId;
	models: string[];
	entries: RuntimeCatalogModelEntry[];
	fetchedAt: string;
	ttlMs: number;
	source: 'cli' | 'cache' | 'static' | 'override';
	stale?: boolean;
	error?: string | null;
}

export type AgentType = 'cli' | 'openrouter' | 'local-llm' | 'simulator';

export type SandboxBackendId = 'srt' | 'microsandbox' | 'docker' | 'podman' | 'seatbelt' | 'bwrap';

export type SandboxMode = 'auto' | SandboxBackendId | 'none';

export interface SrtSandboxConfig {
	enabled: boolean;
	binaryPath: string;
	allowedDomains: string[];
	deniedDomains: string[];
	denyRead: string[];
	denyWrite: string[];
	extraAllowWrite: string[];
}

export interface MicrosandboxConfig {
	enabled: boolean;
	binaryPath: string;
	image: string;
	cpus: number;
	memoryMb: number;
	guestWorkdir: string;
	serverUrl?: string;
}

export interface ContainerSandboxConfig {
	enabled: boolean;
	runtime: 'docker' | 'podman';
	image: string;
	cpus: number;
	memoryMb: number;
	readOnlyRootFs: boolean;
	dropAllCapabilities: boolean;
}

export interface SandboxRuntimeConfig {
	defaultMode: SandboxMode;
	autoPreference: SandboxBackendId[];
	srt: SrtSandboxConfig;
	microsandbox: MicrosandboxConfig;
	container: ContainerSandboxConfig;
	updatedAt?: string;
}

export interface SandboxBackendProbe {
	id: SandboxBackendId;
	name: string;
	binary: string;
	enabled: boolean;
	available: boolean;
	resolvedPath: string | null;
	supportedOnPlatform: boolean;
	isolationLevel: 'microvm' | 'os-sandbox' | 'container';
	notes: string;
}

export interface SandboxPreviewResult {
	requestedMode: SandboxMode;
	effectiveBackend: SandboxBackendId | 'none';
	commandPreview: string;
	argv: string[];
	networkQuarantine: string;
	configArtifactLabel: string;
	configArtifactContent: string;
	warnings: string[];
}

export type LaneTaskType = 'feature' | 'refactor' | 'bugfix' | 'sequential_plan';

export type HighRiskTriggerId =
	| 'security_sensitive'
	| 'public_contract'
	| 'migration'
	| 'architectural'
	| 'broad_scope'
	| 'unresolved_disagreement'
	| 'diff_lines_exceeded'
	| 'modified_files_exceeded'
	| 'ui_cli_behavior_change';

export interface HighRiskTriggerMatch {
	id: HighRiskTriggerId;
	source: 'explicit' | 'path' | 'diff_threshold' | 'review';
	detail: string;
}

export interface HighRiskEvaluation {
	triggered: boolean;
	triggers: HighRiskTriggerMatch[];
	diffLines: number;
	fileCount: number;
	recommendedPattern: 'team_of_reviewers' | 'none';
}

export interface LanePlanResult {
	ok: boolean;
	errors: string[];
	lanes: number;
}

export interface LaneAuditResult {
	ok: boolean;
	lane: string;
	violations: string[];
	checked: number;
}

export interface LaneWriteCheckResult {
	ok: boolean;
	relativePath: string | null;
	message?: string;
}

export interface StopCheckResult {
	ok: boolean;
	required: boolean;
	verifierFresh: boolean;
	fileCount: number;
	lineCount: number;
	reason?: string;
}

export interface BestOfNCandidateScore {
	rank: number;
	id: string;
	agentId: string;
	workDir: string;
	passed: boolean;
	exitCode: number | null;
	metric: number | null;
	diffLines: number;
	durationMs: number;
	error?: string;
}

export interface BestOfNResult {
	ok: boolean;
	taskId: string;
	evalCmd: string;
	n: number;
	winner: BestOfNCandidateScore | null;
	candidates: BestOfNCandidateScore[];
	escalationReason?: EscalationReason;
	summary: string;
}

export interface DagNodeSpec {
	id: string;
	title: string;
	role: string;
	prompt: string;
	dependsOn: string[];
	owns?: string[];
	tier?: ModelTier;
	domain?: DomainLabel;
	isolate?: boolean;
	requireApproval?: boolean;
	sandbox?: SandboxMode;
	isIntegrator?: boolean;
}

export interface DagPlan {
	nodes: DagNodeSpec[];
	waves: string[][];
	integratorNodeId: string | null;
}

export interface DagNodeResult {
	nodeId: string;
	title: string;
	role: string;
	waveIndex: number;
	status: 'completed' | 'failed' | 'rolled-back' | 'skipped';
	handledBy: string | null;
	handledHarness: HarnessId | null;
	durationMs: number;
	outputPreview: string;
	changedFiles: string[];
	owns?: string[];
	laneViolations?: string[];
	escalationReason?: EscalationReason;
	error?: string;
	/** Git ref with this node's changes. The hub does not apply them. */
	ref?: string;
	/** Folder with the changes, only when they could not be saved under a ref. */
	workDir?: string;
}

export interface DagRunRecord {
	id: string;
	objective: string;
	contextId: string;
	taskType?: LaneTaskType;
	status: 'completed' | 'partial-failed' | 'rolled-back' | 'failed';
	abortOnFailure: boolean;
	waves: string[][];
	nodeResults: DagNodeResult[];
	synthesizedOutput: string;
	escalationReason?: EscalationReason | null;
	highRiskEvaluation?: HighRiskEvaluation;
	totalDurationMs: number;
	createdAt: string;
}

export interface FederationPeerRecord {
	id: string;
	name: string;
	url: string;
	roles: string[];
	authMode: 'none' | 'bearer' | 'mtls';
	authEnvVar: string | null;
	enabled: boolean;
	timeoutMs: number;
	lastHealthStatus: 'unknown' | 'healthy' | 'degraded' | 'unreachable';
	lastLatencyMs: number | null;
	lastAgentCardName: string | null;
	lastCheckedAt: string | null;
	lastError: string | null;
	updatedAt: string;
}

export interface FederationPeerHealth {
	peerId: string;
	status: 'healthy' | 'degraded' | 'unreachable';
	latencyMs: number;
	agentCardName: string | null;
	skillsCount: number;
	error: string | null;
	checkedAt: string;
}

export interface FederationDispatchResult {
	ok: boolean;
	delegatedTo: 'remote-peer' | 'local-fallback';
	peerId: string;
	peerName: string;
	remoteTaskId: string | null;
	latencyMs: number;
	outputText: string;
	fallbackReason?: string;
}

export type IsolationMode = 'worktree' | 'cow';

export type TaskState =
	| 'submitted'
	| 'working'
	| 'input-required'
	| 'completed'
	| 'failed'
	| 'canceled';

export type EventSeverity = 'info' | 'success' | 'warn' | 'error';

export type MemoryScope = 'global' | 'project' | 'session' | 'harness';

export type MemoryKind = 'fact' | 'decision' | 'handoff_summary' | 'constraint' | 'code_pattern';

export interface QuotaConfig {
	maxCalls: number;
	windowMinutes: number;
}

export interface WarmDaemonConfig {
	cmd: string;
	args?: string[];
	healthUrl: string;
	attachArgs?: string[];
	idleShutdownMs?: number;
}

export interface ExecutorBackendConfig {
	type: AgentType;
	harness: HarnessId;
	layer: string;
	description: string;
	streamFormat?: 'raw' | 'claude-stream-json';
	cmd?: string;
	/** Always passed. `{prompt}` is replaced; the other flags go before `--` when there is one. */
	args?: string[];
	/** Must place `{model}`. May place `{effort}` too, for a CLI that takes both in one value. */
	modelArgs?: string[];
	/** Must place `{effort}`, unless `modelArgs` does. */
	effortArgs?: string[];
	modelPrefix?: string;
	/** Where the CLI works when it only reads and when it writes. Required for `type: 'cli'`. */
	place?: BackendPlaces;
	/** Required when `place` names a VM. */
	vm?: VmBackendConfig;
	/** What a run that must not change anything may do. */
	readOnlyArgs?: string[];
	readOnlyEnv?: Record<string, string>;
	/** What a run that writes may do. Such a run always works in an isolated workspace. */
	writeArgs?: string[];
	disableMcpArgs?: string[];
	/** Names the session with an id chosen by the hub. */
	sessionArgs?: string[];
	/** Continues that session, when the CLI needs another flag for it than `sessionArgs`. */
	resumeArgs?: string[];
	/**
	 * How a session continues in another folder than it last ran in, which every new worktree is. Either flags,
	 * where a new `{sessionId}` may be a copy of `{previousSessionId}`, or a command that runs before the agent.
	 * A CLI with neither would go on working in the old folder, so it starts a new session instead.
	 */
	moveSessionArgs?: string[];
	moveSessionCommand?: string[];
	/** What the CLI prints when the session to move does not exist. The hub then starts a new one. */
	sessionMissingText?: string;
	sessionIdFormat?: 'uuid' | 'opencode';
	/** For a CLI that only accepts ids it made itself: prints a new empty session as `"conversation_id"`. */
	sessionReserveArgs?: string[];
	stdinPrompt?: boolean;
	unsetEnv?: string[];
	env?: Record<string, string>;
	allowWriteDirs?: string[];
	/** Preferred OS sandbox backend when the requested sandbox mode is "auto" (falls back to autoPreference when unavailable). */
	sandboxPreference?: SandboxBackendId;
	allowLocalBinding?: boolean;
	/** Lets srt reach trustd so Go/Security-framework CLIs can verify its MITM CA (macOS). */
	enableWeakerNetworkIsolation?: boolean;
	allowedDomains?: string[];
	warm?: WarmDaemonConfig;
	models?: string[];
	baseUrl?: string;
	systemPrompt?: string;
	maxTokens?: number;
	estimatedCostPerCallUsd?: number;
	quota?: QuotaConfig;
	timeoutMs?: number;
	failureThreshold?: number;
	baseCooldownMs?: number;
	maxCooldownMs?: number;
}

export interface RoleProfileConfig {
	strategy: StrategyType;
	description?: string;
	backends?: string[];
	members?: string[];
	synthesizer?: string[];
	hedgeDelayMs?: number;
	isolate?: boolean;
	isolationMode?: IsolationMode;
	requireApproval?: boolean;
	roleType?: RoleType;
	modelTier?: ModelTier;
	effort?: EffortLevel;
	readOnly?: boolean;
	capabilities?: string[];
	routing?: RoleRoutingConfig;
	models?: ModelCandidateEntry[];
}

export type TosCoordinationMode = 'cross-harness-official-cli' | 'strict-api-only';

export interface HarnessQueueConfig {
	maxQueueDepth?: number;
	maxQueueWaitMs?: number;
}

export interface HarnessQueueEntryInfo {
	agentId: string;
	contextId: string;
	origin: ExecutionOrigin;
	since: string;
}

export interface HarnessQueueLaneSnapshot {
	harness: HarnessId;
	activeCount: number;
	maxConcurrent: number;
	queuedCount: number;
	minIntervalMs: number;
	totalCompleted: number;
	totalQueued: number;
	totalTimedOut: number;
	totalAborted: number;
	lastCompletedAt: string | null;
	activeEntries: HarnessQueueEntryInfo[];
	queuedEntries: HarnessQueueEntryInfo[];
}

export interface HubDefaults {
	timeoutMs: number;
	failureThreshold: number;
	baseCooldownMs: number;
	maxCooldownMs: number;
	maxDepth: number;
	maxNestedRunsPerTask?: number;
	runtimeProbeTimeoutMs?: number;
	runtimeProbeTtlMs?: number;
	allowSimulator?: boolean;
	defaultRole: string;
	maxHistoryMessages: number;
	sandbox: SandboxMode;
	autoHandoffOnFallback: boolean;
	preHandoffThreshold: number;
	/** Quota band thresholds; validated at load (0 < yellow < orange < red <= 1, hysteresis narrower than YELLOW and ORANGE; orange defaults to preHandoffThreshold). */
	quotaBands?: QuotaBandThresholds;
	dlpEnabled: boolean;
	scoutCacheTtlSec: number;
	tosCoordinationMode?: TosCoordinationMode;
	harnessQueue?: HarnessQueueConfig;
	adaptiveRouting?: boolean;
	autoGateOnIsolate?: boolean;
	autoRetryOnGateFail?: boolean;
	sandboxConfig?: SandboxRuntimeConfig;
	allowedRoots?: string[];
	/** Limits of all runs in VMs. Required when a CLI works in one. */
	unattended?: UnattendedConfig;
}

export interface HubConfig {
	defaults: HubDefaults;
	roleProfiles: Record<string, RoleProfileConfig>;
	backends: Record<string, ExecutorBackendConfig>;
}

export interface BreakerRecord {
	key: string;
	failures: number;
	trips: number;
	open_until: number;
	last_error: string;
	updated_at: number;
}

export type BreakerCheck =
	| { allowed: true; status: 'closed' }
	| { allowed: true; status: 'half-open'; lastError?: string }
	| { allowed: false; status: 'open'; remainingSec: number; lastError: string };

export interface QuotaCheck {
	allowed: boolean;
	used: number;
	max: number;
	windowMinutes: number;
}

export interface TelemetrySummaryRow {
	agent_id: string;
	model: string;
	total: number;
	ok_count: number;
	avg_ttft_ms: number | null;
	avg_dur_ms: number;
}

export interface ChatTurn {
	role: 'user' | 'assistant' | 'system';
	content: string;
	harness?: HarnessId;
	agentId?: string;
	timestamp?: string;
}

export interface SessionState {
	nativeSessionId: string | null;
	history: ChatTurn[];
	lastHarness?: HarnessId | null;
}

export type NetworkPolicyMode = 'deny-all' | 'localhost-only' | 'allowlist' | 'unrestricted';

export interface SandboxNetworkPolicy {
	mode: NetworkPolicyMode;
	allowedHosts?: string[];
	/** false = strict deny-all with no harness inference exception (default true). */
	allowInferenceEgress?: boolean;
}

export interface VerificationCheckResult {
	name: 'lint' | 'test';
	ok: boolean;
	durationMs: number;
	summary: string;
	outputTail: string;
}

export interface VerificationGateReport {
	passed: boolean;
	retried: boolean;
	ranAt: string;
	checks: VerificationCheckResult[];
}

export interface PatchHunk {
	id: string;
	filePath: string;
	header: string;
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	additions: number;
	deletions: number;
	lines: string[];
}

export interface ParsedPatchFile {
	filePath: string;
	oldFileName: string;
	newFileName: string;
	additions: number;
	deletions: number;
	hunks: PatchHunk[];
}

export interface WorktreeConflict {
	otherTaskId: string;
	otherContextId: string;
	otherState: TaskState;
	overlappingFiles: string[];
	severity: 'warn' | 'high';
	mergePreview: string;
}

export interface RoutingPolicyRule {
	id: string;
	name: string;
	enabled: boolean;
	priority: number;
	fileGlobs: string[];
	promptPattern?: string;
	targetRole?: string;
	isolate?: boolean;
	requireApproval?: boolean;
	runGate?: boolean;
	sandbox?: SandboxMode;
	networkPolicy?: SandboxNetworkPolicy;
	reason: string;
	updatedAt: string;
}

export interface RoutingPolicyDecision {
	matchedRuleId: string | null;
	matchedRuleName: string | null;
	effectiveRole: string;
	isolate: boolean;
	requireApproval: boolean;
	runGate: boolean;
	sandbox: SandboxMode;
	networkPolicy: SandboxNetworkPolicy;
	reasons: string[];
	highRiskTriggers?: HighRiskTriggerId[];
}

export interface AdaptiveAgentScore {
	agentId: string;
	score: number;
	ewmaSuccessRate: number;
	medianTtftMs: number | null;
	quotaRemainingRatio: number;
	sampleCount: number;
	pinnedLast?: boolean;
}

export interface CheckpointRecord {
	id: string;
	contextId: string;
	sourceHarness: HarnessId;
	eventCursorId: number;
	memoryCount: number;
	memorySnapshot: MemoryEntry[];
	gitPatch: string;
	changedFiles: string[];
	gitHead: string | null;
	note: string;
	createdAt: string;
}

export interface CheckpointReplayResult {
	checkpoint: CheckpointRecord;
	targetHarness: HarnessId;
	restoredMemories: number;
	skippedMemories: number;
	eventsSinceCursor: number;
	replayEnvelope: string;
}

export interface HybridMemoryResult {
	entry: MemoryEntry;
	bm25Score: number;
	vectorScore: number;
	hybridScore: number;
}

interface ScheduledJobRecordBase {
	id: string;
	name: string;
	role: string;
	prompt: string;
	enabled: boolean;
	lastRunAt: string | null;
	lastStatus: 'idle' | 'ok' | 'error';
	lastOutput: string;
	updatedAt: string;
}

export type ScheduledJobRecord =
	| (ScheduledJobRecordBase & {
			triggerType: 'cron';
			cronExpr: string;
			gitHook: null;
			nextRunAt: string | null;
	  })
	| (ScheduledJobRecordBase & {
			triggerType: 'git-hook';
			cronExpr: null;
			gitHook: 'pre-commit' | 'pre-push' | 'post-merge';
			nextRunAt: null;
	  });

export interface ShadowRunBranch {
	agentId: string;
	harness: HarnessId;
	ok: boolean;
	ttftMs: number | null;
	durationMs: number;
	estimatedCostUsd: number;
	diffLines: number;
	changedFiles: string[];
	gatePassed: boolean | null;
	outputPreview: string;
}

export interface ShadowBenchmarkResult {
	id: string;
	prompt: string;
	contextId: string;
	isolate: boolean;
	branchA: ShadowRunBranch;
	branchB: ShadowRunBranch;
	winner: 'A' | 'B' | 'tie';
	verdict: string;
	createdAt: string;
}

export interface HarnessPluginManifest {
	id: string;
	name: string;
	version: string;
	kind: 'harness' | 'strategy';
	description: string;
	harness?: HarnessId;
	roleDefaults?: {
		strategy?: StrategyType;
		isolate?: boolean;
		requireApproval?: boolean;
	};
	capabilities: string[];
	sourceFile: string;
	enabled: boolean;
}

export interface PluginRegistrySnapshot {
	pluginsDir: string;
	loadedAt: string;
	plugins: HarnessPluginManifest[];
	errors: Array<{ file: string; message: string }>;
}

export type WorkspaceHandle =
	| {
			workDir: string;
			repoDir: string;
			mode: IsolationMode;
			isGit: boolean;
			baseCommit?: string | null;
	  }
	| {
			workDir: string;
			repoDir: string;
			mode: 'virtual';
			isGit: false;
			baseCommit?: null;
	  };

export type PendingPatch = WorkspaceHandle & {
	allowedOwns?: string[];
	diff: string;
	changedFiles: string[];
	req: ExecutionRequest;
	gateReport?: VerificationGateReport;
	highRiskEvaluation?: HighRiskEvaluation;
	conflicts?: WorktreeConflict[];
	networkPolicy?: SandboxNetworkPolicy;
};

export interface TaskHistoryMessage {
	messageId: string;
	role: 'user' | 'agent';
	text: string;
}

export type TaskId = string & { readonly __brand: 'TaskId' };
export type ContextId = string & { readonly __brand: 'ContextId' };
export type WorkerRunId = string & { readonly __brand: 'WorkerRunId' };
export type AgentId = string & { readonly __brand: 'AgentId' };

export const asTaskId = (id: string): TaskId => id as TaskId;
export const asContextId = (id: string): ContextId => id as ContextId;
export const asWorkerRunId = (id: string): WorkerRunId => id as WorkerRunId;
export const asAgentId = (id: string): AgentId => id as AgentId;

export interface TaskRecordBase {
	id: string;
	contextId: string;
	role: string | null;
	sourceHarness: HarnessId;
	handledBy: string | null;
	outputText: string;
	diffText: string;
	statusText: string;
	history: TaskHistoryMessage[];
	updatedAt: string;
}

export type ActiveTaskStateRecord = TaskRecordBase & {
	state: 'submitted' | 'working';
	pending: null;
};

export type InputRequiredTaskRecord = TaskRecordBase & {
	state: 'input-required';
	pending: PendingPatch;
};

export type TerminalTaskRecord = TaskRecordBase & {
	state: 'completed' | 'failed' | 'canceled';
	pending: null;
};

export type TaskRecord = ActiveTaskStateRecord | InputRequiredTaskRecord | TerminalTaskRecord;

export type TaskTransitionEvent =
	| { type: 'start'; statusText?: string; handledBy?: string | null }
	| {
			type: 'stage_patch';
			pending: PendingPatch;
			outputText: string;
			diffText: string;
			statusText: string;
			handledBy?: string | null;
	  }
	| {
			type: 'complete';
			outputText: string;
			diffText?: string;
			statusText: string;
			handledBy?: string | null;
	  }
	| { type: 'fail'; outputText: string; statusText: string; handledBy?: string | null }
	| { type: 'cancel'; statusText: string };

export interface UnifiedEvent {
	id: number;
	timestamp: string;
	traceId: string;
	taskId: string | null;
	contextId: string | null;
	harness: HarnessId;
	agentId: string | null;
	eventType: string;
	severity: EventSeverity;
	message: string;
	durationMs: number | null;
	metadata: Record<string, unknown>;
	prevHash?: string;
	eventHash?: string;
	dlpRedactions?: number;
}

export interface MemoryEntry {
	id: string;
	scope: MemoryScope;
	kind: MemoryKind;
	contextId: string | null;
	sourceHarness: HarnessId;
	sourceAgent: string | null;
	title: string;
	content: string;
	tags: string[];
	pinned: boolean;
	confidence: number;
	version: number;
	ttlSeconds: number | null;
	expiresAt: string | null;
	boundFiles: string[];
	boundCommit: string | null;
	stale: boolean;
	staleReason: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface HandoffCapsule {
	id: string;
	contextId: string;
	fromHarness: HarnessId;
	toHarness: HarnessId;
	reason: string;
	summary: string;
	memoryCount: number;
	recentTurns: number;
	promptEnvelope: string;
	compacted?: boolean;
	savedTokensPercent?: number;
	estimatedTokens?: number;
	createdAt: string;
}

export type ExecutionOrigin =
	| 'interactive'
	| 'cron'
	| 'git-hook'
	| 'race'
	| 'council-member'
	| 'council-synth'
	| 'shadow-benchmark'
	| 'dag-node'
	| 'dag-integrator';

export interface ResolvedDispatchCandidate {
	backendId: string;
	runtime: RuntimeId;
	harness: HarnessId;
	model: string;
	family: string;
	tier: ModelTier;
	requestedEffort: EffortLevel;
	effort: EffortLevel;
	runtimeEffort: string;
	clamped: 'none' | 'down' | 'up-to-min';
	capabilities: string[];
	stage: 'role_profile' | 'runtime_fallback' | 'cross_runtime' | 'direct_backend';
}

export interface ExecutionRequest {
	taskId?: string;
	dagRunId?: string;
	parentRunId?: string;
	workerRunId?: string;
	traceId?: string;
	role?: string;
	agent?: string;
	strategy?: string;
	route?: ExecutionRoute;
	contextMode?: ContextMode;
	effort?: EffortLevel;
	tier?: ModelTier;
	domain?: DomainLabel;
	routingDecision?: RoutingDecisionInfo;
	reviewTargetTaskId?: string;
	allowSimulator?: boolean;
	resolvedCandidate?: ResolvedDispatchCandidate;
	readOnly?: boolean;
	canNest?: boolean;
	nestingToken?: string;
	highRiskTriggers?: string[];
	allowedOwns?: string[];
	depth?: number;
	attemptHop?: number;
	attemptFallbackChain?: string[];
	executionOrigin?: ExecutionOrigin;
	/** Another candidate can do the work, so do not wait for a login, a consent or a quota. */
	skipIfBlocked?: boolean;
	prompt: string;
	cwd?: string;
	contextId: string;
	sourceHarness?: HarnessId;
	isolate?: boolean;
	isolationMode?: IsolationMode;
	requireApproval?: boolean;
	sandbox?: SandboxMode;
	networkPolicy?: SandboxNetworkPolicy;
	targetFiles?: string[];
	runGate?: boolean;
	force?: boolean;
	bypassCache?: boolean;
	exclude_agents?: string[];
	simulateLimitAgents?: string[];
	existingWorkspace?: WorkspaceHandle | null;
}

export interface ProgressEvent {
	phase: string;
	role?: string;
	agent?: string;
	model?: string;
	strategy?: string;
	from?: string;
	to?: string;
	reason?: string;
	sandbox?: string;
	resumed?: boolean;
	rateLimited?: boolean;
	ttftMs?: number | null;
	durationMs?: number;
	opinionsCount?: number;
	members?: string[];
	mode?: string;
	error?: string;
	message: string;
}

export interface ExecutionHooks {
	signal?: AbortSignal;
	onProgress?: (evt: ProgressEvent) => void;
	onChunk?: (text: string, meta?: { agent?: string; model?: string }) => void;
	/** Each change of what a run in a VM does or waits for. */
	onRun?: (status: RunStatus & { taskId: string; dagRunId: string | null }) => void;
}

export type WorkerRunStatus = 'running' | 'completed' | 'failed' | 'canceled' | 'skipped';

export type NestingDecisionReason =
	| 'allowed'
	| 'denied_role_type'
	| 'denied_route'
	| 'denied_depth_limit'
	| 'denied_read_only'
	| 'denied_fanout_limit';

export interface NestingDecisionInfo {
	allowed: boolean;
	reason: NestingDecisionReason;
	depth: number;
	maxDepth: number;
	roleType: string | null;
	route: ExecutionRoute;
	readOnly: boolean;
	activeDescendants?: number;
	maxNestedRunsPerTask?: number;
}

export interface WorkingTreeInvarianceResult {
	checked: boolean;
	passed: boolean;
	dirtyPaths: string[];
	errorCode?: 'read_only_invariance_violation';
}

export interface JurorVoteResult {
	jurorId: string;
	runtime: RuntimeId;
	model: string;
	family: string;
	tier: ModelTier;
	candidateLabel: string;
	score: number;
	passed: boolean;
	notes: string;
}

interface ExecutionResultBase {
	cacheHit?: boolean;
	preHandoffTriggered?: boolean;
	workerRunId?: string;
	handledBy?: string;
	handledHarness?: HarnessId;
	runtime?: RuntimeId;
	model?: string;
	modelFamily?: string;
	modelTier?: ModelTier;
	effort?: EffortLevel;
	runtimeEffort?: string;
	effortClamped?: 'none' | 'down' | 'up-to-min';
	escalationReason?: EscalationReason;
	nestingDecision?: NestingDecisionInfo;
	workingTreeInvariance?: WorkingTreeInvarianceResult;
	reviewRoundId?: string;
	jurorVotes?: JurorVoteResult[];
	exitCode?: number | null;
	rawStdout?: string;
	rawStderr?: string;
	toolSummaries?: string[];
	artifactPaths?: string[];
	text: string;
	ttftMs?: number | null;
	durationMs?: number;
	hops?: number;
	fallbackTrace?: string[];
	handoffUsed?: boolean;
	workspace?: WorkspaceHandle | null;
	diff?: string;
	changedFiles?: string[];
	gateReport?: VerificationGateReport;
	highRiskEvaluation?: HighRiskEvaluation;
	stopCheck?: StopCheckResult;
	policyDecision?: RoutingPolicyDecision;
}

export type ExecutionResult =
	| (ExecutionResultBase & { ok: true; canceled?: false; skipped?: false })
	| (ExecutionResultBase & { ok: false; canceled: true; skipped?: false })
	/** `blocked`: only the user or time can remove the reason, see `skipIfBlocked`. */
	| (ExecutionResultBase & { ok: false; skipped: true; blocked?: true; canceled?: false })
	| (ExecutionResultBase & { ok: false; canceled?: false; skipped?: false });

export interface WorkerRunRecord {
	id: string;
	taskId: string;
	dagRunId: string | null;
	parentRunId: string | null;
	contextId: string;
	role: string | null;
	agentId: string;
	route: ExecutionRoute;
	contextMode: ContextMode;
	depth: number;
	hop: number;
	status: WorkerRunStatus;
	prompt: string;
	stdout: string;
	stderr: string;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
	dlpRedactions: number;
	toolSummaries: string[];
	exitCode: number | null;
	durationMs: number;
	artifactPaths: string[];
	createdAt: string;
}

export interface RecordWorkerRunInput {
	id?: string;
	taskId: string;
	dagRunId?: string | null;
	parentRunId?: string | null;
	contextId: string;
	role?: string | null;
	agentId: string;
	route?: ExecutionRoute;
	contextMode?: ContextMode;
	depth?: number;
	hop?: number;
	status: WorkerRunStatus;
	prompt: string;
	stdout?: string;
	stderr?: string;
	toolSummaries?: string[];
	exitCode?: number | null;
	durationMs?: number;
	artifactPaths?: string[];
}

export interface ProvenanceLedgerRecord {
	id: string;
	workerRunId: string;
	taskId: string;
	dagRunId: string | null;
	artifactRef: string | null;
	model: string;
	family: string;
	tier: ModelTier;
	effort: EffortLevel;
	runtime: RuntimeId;
	harness: HarnessId;
	agentId: string;
	hop: number;
	fallbackChain: string[];
	createdAt: string;
}

export interface RecordProvenanceInput {
	id?: string;
	workerRunId: string;
	taskId: string;
	dagRunId?: string | null;
	artifactRef?: string | null;
	model: string;
	family: string;
	tier: ModelTier;
	effort: EffortLevel;
	runtime: RuntimeId;
	harness: HarnessId;
	agentId: string;
	hop?: number;
	fallbackChain?: string[];
}

export type ReviewRoundStatus = 'in_progress' | 'completed' | 'escalated' | 'aborted';
export type ReviewRoundPattern = 'independent_review' | 'blind_eval';

export interface ReviewRoundJurorScore {
	jurorId?: string;
	candidateLabel: string;
	score: number;
	passed: boolean;
	notes?: string;
}

export interface ReviewRoundRecord {
	id: string;
	taskId: string;
	dagRunId: string | null;
	roundIndex: 1 | 2;
	pattern: ReviewRoundPattern;
	status: ReviewRoundStatus;
	anonymizationMap: Record<string, string> | null;
	jurorScores: ReviewRoundJurorScore[];
	evidence: Array<{ filePath?: string; line?: number; finding: string }>;
	unresolvedDisagreement: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface CreateReviewRoundInput {
	id?: string;
	taskId: string;
	dagRunId?: string | null;
	roundIndex: 1 | 2;
	pattern: ReviewRoundPattern;
	status?: ReviewRoundStatus;
	anonymizationMap?: Record<string, string>;
	jurorScores?: ReviewRoundJurorScore[];
	evidence?: Array<{ filePath?: string; line?: number; finding: string }>;
	unresolvedDisagreement?: boolean;
}

export interface UpdateReviewRoundInput {
	status?: ReviewRoundStatus;
	jurorScores?: ReviewRoundJurorScore[];
	evidence?: Array<{ filePath?: string; line?: number; finding: string }>;
	unresolvedDisagreement?: boolean;
}

export type EscalationReason =
	| 'patch_approval'
	| 'high_risk_gate'
	| 'unresolved_disagreement'
	| 'budget_tos_hard_stop'
	| 'no_valid_model_available'
	| 'read_only_invariance_violation'
	| 'nesting_denied'
	| 'lane_ownership_violation'
	| 'verifier_required'
	| 'eval_sandbox_unavailable';

export interface EnvelopeVerificationSummary {
	status: 'passed' | 'failed' | 'skipped';
	checks: Array<{
		name: string;
		passed: boolean;
		exitCode: number | null;
	}>;
}

export interface CompactResultEnvelope {
	kind: 'compact_result';
	schemaVersion: number;
	taskId: string;
	contextId: string;
	dagRunId?: string | null;
	/** `working`: the call ended before the work. */
	status: 'completed' | 'failed' | 'canceled' | 'working';
	route: ExecutionRoute;
	roleType: string | null;
	summary: string;
	truncated: boolean;
	changedFiles: string[];
	verification: EnvelopeVerificationSummary;
	artifactRefs: string[];
}

interface EscalationPayloadBase {
	kind: 'escalation';
	schemaVersion: number;
	taskId: string;
	contextId: string;
	dagRunId?: string | null;
	route: ExecutionRoute;
	roleType: string | null;
	summary: string;
	changedFiles: string[];
	options: Array<{ action: string; label: string; recommended?: boolean }>;
	recommendation: string;
	rollbackNote: string;
	conflictSummary: string | null;
	gateSummary: string | null;
	artifactRefs: string[];
}

export type EscalationPayload =
	| (EscalationPayloadBase & {
			status: 'input-required';
			reason: 'patch_approval' | 'high_risk_gate';
	  })
	| (EscalationPayloadBase & {
			status: 'failed';
			reason: Exclude<EscalationReason, 'patch_approval'>;
	  });

export type RootTaskEnvelope = CompactResultEnvelope | EscalationPayload;

export interface ContextEnvelopeAudit {
	strippedFields: string[];
	redactionsCount: number;
	leakCheckPassed: boolean;
}

export interface ContextEnvelope {
	mode: ContextMode;
	schemaVersion: number;
	payload: Record<string, unknown>;
	renderedPrompt: string;
	audit: ContextEnvelopeAudit;
}

export interface TaskInspectOptions {
	taskId?: string;
	runId?: string;
	dagRunId?: string;
	includeRuns?: boolean;
	includeTranscript?: boolean;
	transcriptOffset?: number;
	transcriptLimit?: number;
	includeDiff?: boolean;
	filePath?: string;
	includeProvenance?: boolean;
	includeReviews?: boolean;
	enforceBlindLock?: boolean;
}

export interface TaskInspectResult {
	taskId: string;
	contextId: string;
	dagRunId: string | null;
	state: TaskState;
	role: string | null;
	statusText: string;
	changedFiles: string[];
	updatedAt: string;
	blindReviewActive: boolean;
	provenanceRedacted: boolean;
	runs?: Array<
		Omit<WorkerRunRecord, 'stdout' | 'stderr' | 'toolSummaries'> & {
			transcript?: {
				stdoutSlice: string;
				stderrSlice: string;
				totalStdoutBytes: number;
				totalStderrBytes: number;
				offset: number;
				limit: number;
				hasMore: boolean;
				toolSummaries: string[];
			};
		}
	>;
	diff?: {
		filePathFilter: string | null;
		rawDiff: string;
		files: ParsedPatchFile[];
	};
	provenance?: ProvenanceLedgerRecord[];
	reviews?: ReviewRoundRecord[];
}

export interface TaskListItem {
	taskId: string;
	contextId: string;
	state: TaskState;
	role: string | null;
	escalationReason: EscalationReason | null;
	changedFilesCount: number;
	runsCount: number;
	blindReviewActive: boolean;
	updatedAt: string;
}

export interface CouncilIdea {
	rank: number;
	id: string;
	title: string;
	category:
		| 'Handoff & Memory'
		| 'Routing & Fallback'
		| 'Security & Sandbox'
		| 'MCP & Harnesses'
		| 'Observability & FinOps'
		| 'Collaboration & Workflow';
	description: string;
	importance: number;
	feasibility: number;
	compositeScore: number;
	effort: 'S' | 'M' | 'L';
	implemented?: boolean;
	councilVotes: {
		architect: { importance: number; feasibility: number };
		security: { importance: number; feasibility: number };
		dx: { importance: number; feasibility: number };
		finops: { importance: number; feasibility: number };
	};
	verdict: string;
}
