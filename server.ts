import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { runBestOfN } from './src/core/bestOfN';
import { buildDagRootEnvelope } from './src/core/contextFirewall';
import {
	COUNCIL_5_AGENTS,
	COUNCIL_5_UI_DECISIONS,
	COUNCIL_5_USER_STORIES,
	COUNCIL_7_AGENTS,
	COUNCIL_7_GROUP_L_DECISIONS,
	COUNCIL_7_GROUP_L_STORIES,
} from './src/core/council5Data';
import {
	buildDefaultDagTemplate,
	DagExecuteInputSchema,
	DagNodeSpecSchema,
	executeDagPlan,
	validateAndPlanDag,
} from './src/core/dag';
import {
	acquireDaemonLock,
	resolveCliEntryPath,
	resolveDefaultBindHost,
	resolveDefaultPort,
	resolveHubPaths,
	resolveLocalDaemonUrl,
} from './src/core/daemon';
import {
	BundleValidationError,
	HarnessIdSchema,
	HttpError,
	toErrorMessage,
} from './src/core/errors';
import {
	dispatchToFederationPeer,
	FederationPeerInputSchema,
	probeFederationPeer,
} from './src/core/federation';
import { buildOtlpTraceExport, evaluatePredictiveQuota } from './src/core/finops';
import { guardLedgerSummary } from './src/core/guardLedger';
import { listHarnessConfigs } from './src/core/harnesses';
import { loadMcpToolLock } from './src/core/mcpToolLock';
import { defaultLeaseRegistry } from './src/core/nestingLease';
import {
	createLocalCorsMiddleware,
	createLocalPerimeterGuard,
	createLocalPerimeterPolicy,
	isWildcardBindHost,
	parseAllowedHosts,
	parseAllowedOrigins,
} from './src/core/perimeter';
import {
	ContextModeSchema,
	EffortLevelSchema,
	ExecutionRouteSchema,
} from './src/core/orchestrationConfig';
import { detectWorktreeConflicts, parseUnifiedDiffHunks } from './src/core/patchReview';
import { discoverPlugins, invalidatePluginDiscoveryCache } from './src/core/plugins';
import { createGracefulShutdown } from './src/core/shutdown';
import {
	defaultNetworkPolicyForRole,
	evaluateRoutingPolicy,
	RoutingPolicyRuleSchema,
	SandboxNetworkPolicySchema,
} from './src/core/policies';
import { recoverTasks } from './src/core/taskRecovery';
import { ensureDriver, stopDriver } from './src/core/vmAgent';
import { buildHubDocumentationBundle } from './src/core/docsData';
import { COUNCIL_MEMBERS, ROADMAP_IDEAS } from './src/core/roadmapData';
import { PROD_COUNCIL_MEMBERS, THINK_TANK_ROUND_2_IDEAS } from './src/core/thinkTankRound2Data';
import {
	getHarnessQueueSnapshot,
	rankAllRolesAdaptive,
	runShadowBenchmark,
	runTaskWithIsolation,
	warmPool,
} from './src/core/runner';
import {
	invalidateSandboxProbeCache,
	previewSandboxInvocation,
	probeSandboxBackends,
	SandboxModeSchema,
	SandboxRuntimeConfigSchema,
} from './src/core/sandbox';
import { buildGitHookScript, CronScheduler, validateCronExpression } from './src/core/scheduler';
import {
	decryptMemoryBundle,
	type EncryptedMemoryBundle,
	encryptMemoryBundle,
	redactSecrets,
} from './src/core/security';
import { getConfigVersionStamp, loadConfig, store } from './src/core/store';
import { HUB_API_VERSION } from './src/core/daemon';
import {
	applyHarnessSync,
	applyProjectInstructionsSync,
	buildHarnessSyncPlan,
	buildProjectInstructionsPlan,
	PROMPT_TEMPLATES,
	runActiveHealthProbes,
} from './src/core/sync';
import {
	CoordinateInputSchema,
	coordinateTask,
	dispatchAndPersistTask,
	reviewPendingTaskPatch,
} from './src/core/taskService';
import { auditHubConfigTosCompliance } from './src/core/tosCompliance';
import { mountA2aRoutes, verifyBearerToken } from './src/transports/a2aHttp';
import {
	getMcpSubscriptionSnapshot,
	handleMcpHttpRequest,
	MCP_APP_RESOURCE_URI,
} from './src/transports/mcpServer';

const DispatchSchema = z.object({
	role: z.string().min(1).max(64).optional(),
	agent: z.string().min(1).max(64).optional(),
	prompt: z.string().trim().min(1, 'Prompt must not be empty.').max(8000),
	contextId: z.string().trim().min(1).max(120).optional(),
	sourceHarness: HarnessIdSchema.optional(),
	cwd: z.string().max(512).optional(),
	route: ExecutionRouteSchema.optional(),
	contextMode: ContextModeSchema.optional(),
	effort: EffortLevelSchema.optional(),
	tier: z.enum(['cheap', 'standard', 'capable']).optional(),
	domain: z
		.enum(['security', 'ui', 'data-migration', 'backend-api', 'research-docs', 'testing'])
		.optional(),
	reviewTargetTaskId: z.string().trim().min(1).max(120).optional(),
	highRiskTriggers: z.array(z.string().max(64)).max(20).optional(),
	constraints: z.array(z.string().max(500)).max(20).optional(),
	deliverable: z.string().max(500).optional(),
	decisionIds: z.array(z.string().max(120)).max(30).optional(),
	excludeAgents: z.array(z.string().max(64)).max(20).optional(),
	isolate: z.boolean().optional(),
	requireApproval: z.boolean().optional(),
	runGate: z.boolean().optional(),
	targetFiles: z.array(z.string().max(260)).max(20).optional(),
	simulateLimitPrimary: z.boolean().optional(),
	force: z.boolean().optional(),
	bypassCache: z.boolean().optional(),
});

const BestOfNSchema = z.object({
	prompt: z.string().trim().min(3).max(4000),
	evalCmd: z.string().trim().min(1).max(1000),
	n: z.number().int().min(1).max(100).optional(),
	allowLarge: z.boolean().optional(),
	cwd: z.string().max(512).optional(),
	role: z.string().max(64).optional(),
	contextId: z.string().trim().min(1).max(120).optional(),
	metricRegex: z.string().max(240).optional(),
	higherIsBetter: z.boolean().optional(),
	evalTimeoutMs: z.number().int().min(100).max(600_000).optional(),
	requireApproval: z.boolean().optional(),
});

const ReviewPatchSchema = z.object({
	action: z.enum(['approve', 'reject', 'revise']),
	feedback: z.string().max(4000).optional(),
	selectedHunks: z.array(z.string().max(32)).max(200).optional(),
});

const TosModeSchema = z.object({
	mode: z.enum(['cross-harness-official-cli', 'strict-api-only']),
});

const CreateMemorySchema = z.object({
	title: z.string().trim().min(2, 'Title must be at least 2 characters.').max(160),
	content: z.string().trim().min(2, 'Content must be at least 2 characters.').max(4000),
	scope: z.enum(['global', 'project', 'session', 'harness']).default('project'),
	kind: z
		.enum(['fact', 'decision', 'handoff_summary', 'constraint', 'code_pattern'])
		.default('fact'),
	contextId: z.string().trim().max(120).nullable().optional(),
	sourceHarness: HarnessIdSchema.default('ui'),
	sourceAgent: z.string().max(64).nullable().optional(),
	tags: z.array(z.string().max(40)).max(12).default([]),
	pinned: z.boolean().default(false),
	ttlSeconds: z.number().int().min(60).max(31_536_000).nullable().optional(),
	boundFiles: z.array(z.string().max(260)).max(15).optional(),
});

const CreateCheckpointSchema = z.object({
	contextId: z.string().trim().min(1, 'Context ID is required.').max(120),
	label: z.string().trim().min(2, 'Checkpoint label is required.').max(140),
	sourceHarness: HarnessIdSchema.default('ui'),
	note: z.string().max(1000).optional(),
});

const ReplayCheckpointSchema = z.object({
	targetHarness: HarnessIdSchema,
	newContextId: z.string().trim().min(1).max(120).optional(),
});

const EvaluatePolicySchema = z.object({
	prompt: z.string().trim().min(1).max(4000),
	role: z.string().max(64).optional(),
	targetFiles: z.array(z.string().max(260)).max(20).optional(),
});

const ShadowBenchmarkSchema = z.object({
	prompt: z.string().trim().min(3, 'Enter a prompt for A/B comparison.').max(4000),
	agentA: z.string().min(1).max(64),
	agentB: z.string().min(1).max(64),
	isolate: z.boolean().optional(),
});

const SandboxPreviewSchema = z.object({
	mode: SandboxModeSchema,
	agentId: z.string().trim().min(1).max(64).optional(),
	networkPolicy: SandboxNetworkPolicySchema.optional(),
	sandboxConfig: SandboxRuntimeConfigSchema.optional(),
	sampleCmd: z
		.string()
		.trim()
		.regex(/^[a-zA-Z0-9._/-]{1,64}$/)
		.optional(),
});

const DagValidateSchema = z.object({
	objective: z.string().trim().min(3).max(2000).optional(),
	nodes: z.array(DagNodeSpecSchema).min(1).max(16).optional(),
});

const FederationDispatchSchema = z.object({
	role: z.string().trim().min(1).max(64).default('scout'),
	prompt: z.string().trim().min(2).max(4000),
	contextId: z.string().trim().min(1).max(120).optional(),
	fallbackToLocal: z.boolean().default(true),
});

const UpsertJobSchema = z.object({
	id: z.string().trim().min(2).max(64).optional(),
	name: z.string().trim().min(2).max(140),
	enabled: z.boolean().default(false),
	triggerType: z.enum(['cron', 'git-hook']).default('cron'),
	cronExpr: z.string().max(80).nullable().optional(),
	gitHook: z.enum(['pre-commit', 'pre-push', 'post-merge']).nullable().optional(),
	role: z.string().min(1).max(64),
	prompt: z.string().trim().min(3).max(4000),
	isolate: z.boolean().default(false),
});

const ToggleJobSchema = z.object({
	enabled: z.boolean(),
});

const CreateHandoffSchema = z.object({
	contextId: z.string().trim().min(1, 'Context ID is required.').max(120),
	fromHarness: HarnessIdSchema,
	toHarness: HarnessIdSchema,
	reason: z.string().trim().min(2).max(240),
	note: z.string().max(1000).optional(),
	compact: z.boolean().optional(),
});

const BreakerActionSchema = z.object({
	target: z.string().max(120).optional(),
	reason: z.string().max(240).optional(),
	cooldownSec: z.number().int().min(10).max(3600).optional(),
});

const BudgetUpdateSchema = z.object({
	harness: HarnessIdSchema,
	dailyLimitUsd: z.number().min(0).max(10_000),
	weeklyLimitUsd: z.number().min(0).max(50_000),
	softWarnRatio: z.number().min(0.5).max(0.95).optional(),
	hardFallbackToFree: z.boolean().optional(),
});

const BundleExportSchema = z.object({
	passphrase: z.string().min(6, 'Passphrase must be at least 6 characters.').max(128),
	scope: z.string().max(32).optional(),
});

const BundleImportSchema = z.object({
	passphrase: z.string().min(6, 'Passphrase must be at least 6 characters.').max(128),
	bundle: z.record(z.string(), z.unknown()),
});

const SyncApplySchema = z.object({
	ids: z.array(z.string().max(64)).max(20).optional(),
});

const PromptRenderSchema = z.object({
	templateId: z.string().min(1).max(64),
	args: z.record(z.string(), z.string().max(600)).default({}),
});

const DlpScanSchema = z.object({
	text: z.string().max(16_000),
});

function parseBody<T extends z.ZodType>(
	schema: T,
	body: unknown,
	fallbackMessage: string,
): z.infer<T> {
	const parsed = schema.safeParse(body);
	if (!parsed.success) {
		throw new HttpError(400, parsed.error.issues[0]?.message || fallbackMessage);
	}
	return parsed.data;
}

function parseLimit(raw: unknown, fallback: number, min = 1, max = 300): number {
	if (typeof raw !== 'string' || raw.trim() === '') return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(Math.max(Math.trunc(n), min), max);
}

function parseQueryText(val: unknown): string | undefined {
	return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function parseQueryFlag(val: unknown): boolean {
	return val === '1' || val === 'true';
}

const requireAuth: express.RequestHandler = (req, res, next) => {
	if (!verifyBearerToken(req)) {
		res.setHeader('WWW-Authenticate', 'Bearer realm="local-agent-hub"');
		res.status(401).json({ error: 'Unauthorized.' });
		return;
	}
	next();
};

async function startServer() {
	// Node.js >= 21.7 / 26 native .env loader before lazy SQLite store initialization
	if (existsSync('.env') && typeof process.loadEnvFile === 'function') {
		process.loadEnvFile('.env');
	}

	const port = resolveDefaultPort(process.env);
	const bindHost = resolveDefaultBindHost(process.env);
	const localDaemonUrl = resolveLocalDaemonUrl(port, process.env);
	const publicUrl = (process.env.APP_URL || localDaemonUrl).replace(/\/+$/, '');
	const isProd = process.env.NODE_ENV === 'production';
	const hubPaths = resolveHubPaths({ env: process.env });

	// Validate the MCP tool lockfile eagerly; a drifted/missing manifest must fail
	// startup instead of surfacing only on the first /mcp request.
	let toolLock: ReturnType<typeof loadMcpToolLock>;
	try {
		toolLock = loadMcpToolLock();
	} catch (err) {
		process.stderr.write(
			`[agent-hub] MCP tool lock check failed: ${err instanceof Error ? err.message : String(err)}\n`,
		);
		process.exit(1);
	}

	// Enforce at most ONE central server instance per Agent Hub home via atomic PID lockfile
	const daemonLock = acquireDaemonLock(hubPaths.lockPath, {
		pid: process.pid,
		host: bindHost,
		port,
		url: localDaemonUrl,
	});
	if (!daemonLock.acquired) {
		process.stderr.write(
			`[agent-hub] Central server is already running (PID ${daemonLock.existing.pid}, URL ${daemonLock.existing.url}, lock ${daemonLock.lockPath}). Connect harnesses to the running instance instead of spawning a duplicate.\n`,
		);
		process.exit(0);
	}

	store.recoverStaleRunningWorkerRuns();
	ensureDriver(store, loadConfig);
	void recoverTasks(store, loadConfig()).catch((err: unknown) => {
		process.stderr.write(`[agent-hub] Tasks of the last hub: ${toErrorMessage(err)}\n`);
	});
	// Initialize SQLite WAL store & seed deterministic demo data if empty
	store.seedInitialDataIfEmpty();

	const app = express();

	// Local perimeter gate runs before body parsing, rate limiting and any store access.
	// Rejects DNS-rebinding Host headers and non-allowlisted browser Origins.
	const localPerimeter = createLocalPerimeterPolicy({
		port,
		bindHost,
		publicUrl,
		allowedOrigins: parseAllowedOrigins(process.env.AGENT_HUB_ALLOWED_ORIGINS),
		allowedHosts: parseAllowedHosts(process.env.AGENT_HUB_ALLOWED_HOSTS),
	});
	if (isWildcardBindHost(bindHost) && !localPerimeter.allowsExternalHost) {
		console.warn(
			'[agent-hub] Bound to a wildcard address without APP_URL or AGENT_HUB_ALLOWED_HOSTS; remote requests will be rejected with 403 until an explicit Host is configured.',
		);
	}
	app.use(createLocalPerimeterGuard(localPerimeter));
	app.use(createLocalCorsMiddleware(localPerimeter));

	app.use(express.json({ limit: '2mb' }));

	const httpRateLimit = rateLimit({
		windowMs: 60_000,
		limit: 1200,
		standardHeaders: 'draft-8',
		legacyHeaders: false,
		message: { error: 'Rate limit exceeded. Retry shortly.' },
	});
	const apiRateLimit = rateLimit({
		windowMs: 60_000,
		limit: 600,
		standardHeaders: 'draft-8',
		legacyHeaders: false,
		message: { error: 'Rate limit exceeded. Retry shortly.' },
	});
	app.use(httpRateLimit);

	// Explicit-lifecycle background Cron scheduler (started below, stopped on shutdown)
	const scheduler = new CronScheduler(
		store,
		async (job) => {
			const cfg = loadConfig();
			// Scheduled jobs run in place, where only a read-only role may run. Nobody would approve the
			// diff of a writing role, so such a job ends with the reason instead of losing its work.
			const res = await runTaskWithIsolation(cfg, {
				role: job.role,
				prompt: job.prompt,
				contextId: `job-${job.id}`,
				sourceHarness: 'ui',
				executionOrigin: job.triggerType === 'git-hook' ? 'git-hook' : 'cron',
				isolate: false,
				requireApproval: false,
			});
			return { ok: res.ok, text: res.text };
		},
		30_000,
	);

	// Auth middleware protecting all /api/* routes (except liveness /api/health), /mcp, and /a2a
	// whenever AGENT_HUB_TOKEN is configured.
	// --- Health & Runtime Status (lightweight liveness probe for singleton daemon discovery) ---
	app.get('/api/health', (_req, res) => {
		const authConfigured = Boolean((process.env.AGENT_HUB_TOKEN || '').trim());
		res.json({
			ok: true,
			apiVersion: HUB_API_VERSION,
			node: process.version,
			pid: process.pid,
			port,
			singleton: true,
			mcpResourceUri: MCP_APP_RESOURCE_URI,
			...(authConfigured ? {} : { dbPath: store.dbPath, lockPath: daemonLock.lockPath }),
		});
	});

	// Enforce rate limiting & Bearer authentication across all remaining /api/* read & mutation endpoints when configured
	app.use('/api', apiRateLimit, (req, res, next) => {
		if (req.path === '/health') {
			next();
			return;
		}
		requireAuth(req, res, next);
	});

	let cachedOverview: {
		key: string;
		etag: string;
		body: Buffer;
		hasOpenBreaker: boolean;
		builtAt: number;
	} | null = null;
	let cachedTosAudit: {
		key: string;
		value: ReturnType<typeof auditHubConfigTosCompliance>;
	} | null = null;

	app.get('/api/overview', (req, res) => {
		const now = Date.now();
		const cfgStamp = getConfigVersionStamp();
		const dbRev = store.getOverviewRevision();
		const warmStatus = warmPool.getStatus();
		const queueSnap = getHarnessQueueSnapshot();
		const subsSnap = getMcpSubscriptionSnapshot();
		const breakerBucket = cachedOverview?.hasOpenBreaker ? Math.floor(now / 1000) : 0;
		const cacheKey = `${dbRev}|${cfgStamp}|${scheduler.isRunning ? 1 : 0}|${warmStatus.length}|${queueSnap.length}|${subsSnap.activeSubscriptions.length}|${breakerBucket}`;

		if (cachedOverview && cachedOverview.key === cacheKey) {
			res.setHeader('ETag', cachedOverview.etag);
			res.setHeader('Cache-Control', 'no-cache');
			if (req.headers['if-none-match'] === cachedOverview.etag) {
				res.status(304).end();
				return;
			}
			res.setHeader('Content-Type', 'application/json; charset=utf-8');
			res.status(200).send(cachedOverview.body);
			return;
		}

		const cfg = loadConfig();
		const breakers = store.listBreakers();
		const breakerMap = new Map(breakers.map((b) => [b.key, b]));
		const threshold = cfg.defaults.preHandoffThreshold ?? 0.85;
		const quotaMap = new Map<string, ReturnType<typeof store.checkQuota>>();
		let hasOpenBreaker = false;

		const backends = Object.entries(cfg.backends).map(([id, a]) => {
			const quota = store.checkQuota(id, a.quota);
			quotaMap.set(id, quota);
			const preHandoff = evaluatePredictiveQuota(id, quota, threshold);
			const br = breakerMap.get(id);
			const breakerStatus = !br
				? 'closed'
				: br.open_until > now
					? 'open'
					: br.open_until > 0
						? 'half-open'
						: 'closed';
			if (breakerStatus === 'open') hasOpenBreaker = true;
			return {
				id,
				...a,
				quotaStatus: quota,
				preHandoff,
				breaker: {
					status: breakerStatus,
					failures: br?.failures ?? 0,
					trips: br?.trips ?? 0,
					remainingSec: br && br.open_until > now ? Math.ceil((br.open_until - now) / 1000) : 0,
					lastError: br?.last_error ?? '',
				},
			};
		});

		const tasks = store.listTasks(30);
		const telemetry = store.getTelemetrySummary(24);
		const events = store.queryEvents({ limit: 40 });
		const memories = store.queryMemories({ limit: 50 });
		const handoffs = store.listHandoffs(15);
		const contexts = store.listActiveContexts(20);
		const budgets = store.getBudgetStatuses(cfg);
		const chainSummary = store.verifyEventChain();
		const dlpSummary = store.getDlpSummary();
		const scoutCache = store.getScoutCacheStats();
		const preHandoffAlerts = backends
			.filter((a) => a.preHandoff.level !== 'nominal')
			.map((a) => a.preHandoff);

		const routingPolicies = store.listRoutingPolicies();
		const adaptiveScores = rankAllRolesAdaptive(cfg, store, quotaMap);
		const roleNetworkPolicies: Record<string, ReturnType<typeof defaultNetworkPolicyForRole>> = {};
		for (const roleName of Object.keys(cfg.roleProfiles)) {
			roleNetworkPolicies[roleName] = defaultNetworkPolicyForRole(
				roleName,
				cfg.roleProfiles[roleName],
			);
		}

		const tosMode = store.getTosCoordinationMode(cfg.defaults.tosCoordinationMode);
		const tosKey = `${cfgStamp}|${tosMode}|${process.env.OPENROUTER_API_KEY ? '1' : '0'}`;
		const tosCompliance =
			cachedTosAudit && cachedTosAudit.key === tosKey
				? cachedTosAudit.value
				: (() => {
						const value = auditHubConfigTosCompliance(cfg, process.env, tosMode);
						cachedTosAudit = { key: tosKey, value };
						return value;
					})();

		const sandboxConfig = store.getSandboxConfig(cfg.defaults.sandboxConfig);
		const payload = {
			runtime: {
				nodeVersion: process.version,
				platform: process.platform,
				pid: process.pid,
				singleton: true,
				hubHome: hubPaths.homeDir,
				dbPath: store.dbPath,
				mcpEndpoint: `${publicUrl}/mcp`,
				a2aEndpoint: `${publicUrl}/a2a`,
				mcpAppUri: MCP_APP_RESOURCE_URI,
				mcpAppUrl: `${publicUrl}/mcp-app.html`,
			},
			defaults: cfg.defaults,
			roleProfiles: cfg.roleProfiles,
			backends,
			warmPool: warmStatus,
			telemetry,
			tasks,
			pendingApprovals: tasks.filter((t) => t.state === 'input-required'),
			events,
			memories,
			handoffs,
			contexts,
			budgets,
			chainSummary,
			dlpSummary,
			scoutCache,
			preHandoffAlerts,
			promptTemplates: PROMPT_TEMPLATES.map(({ render: _r, ...rest }) => rest),
			checkpoints: store.listCheckpoints(20),
			routingPolicies,
			adaptiveScores,
			roleNetworkPolicies,
			scheduledJobs: store.listScheduledJobs(),
			schedulerActive: scheduler.isRunning,
			benchmarks: store.listBenchmarks(15),
			plugins: discoverPlugins('plugins', process.cwd()),
			mcpSubscriptions: subsSnap,
			tosCompliance,
			harnessQueue: queueSnap,
			sandboxConfig,
			sandboxProbes: probeSandboxBackends(sandboxConfig),
			dagRuns: store.listDagRuns(15),
			federationPeers: store.listFederationPeers(),
		};

		const body = Buffer.from(JSON.stringify(payload), 'utf8');
		const etag = `W/"ov-${dbRev}-${cfgStamp}-${body.length}"`;
		const finalKey = `${dbRev}|${cfgStamp}|${scheduler.isRunning ? 1 : 0}|${warmStatus.length}|${queueSnap.length}|${subsSnap.activeSubscriptions.length}|${hasOpenBreaker ? Math.floor(now / 1000) : 0}`;
		cachedOverview = { key: finalKey, etag, body, hasOpenBreaker, builtAt: now };

		res.setHeader('ETag', etag);
		res.setHeader('Cache-Control', 'no-cache');
		if (req.headers['if-none-match'] === etag) {
			res.status(304).end();
			return;
		}
		res.setHeader('Content-Type', 'application/json; charset=utf-8');
		res.status(200).send(body);
	});

	// --- Per-Harness ToS Compliance Audit & Coordination Mode ---
	app.get('/api/tos/audit', (_req, res) => {
		const cfg = loadConfig();
		const mode = store.getTosCoordinationMode(cfg.defaults.tosCoordinationMode);
		res.json(auditHubConfigTosCompliance(cfg, process.env, mode));
	});

	app.put('/api/tos/mode', requireAuth, (req, res) => {
		const data = parseBody(TosModeSchema, req.body, 'Invalid ToS coordination mode.');
		const mode = store.setTosCoordinationMode(data.mode);
		const cfg = loadConfig();
		res.json({
			ok: true,
			mode,
			audit: auditHubConfigTosCompliance(cfg, process.env, mode),
		});
	});

	// --- Per-Vendor Harness FIFO Queue Live Snapshot ---
	app.get('/api/queue', (_req, res) => {
		res.json({ lanes: getHarnessQueueSnapshot() });
	});

	const HttpCoordinateSchema = CoordinateInputSchema.omit({
		evalCmd: true,
		cwd: true,
	}).extend({
		mode: z.enum(['auto', 'single', 'dag', 'review']).default('auto'),
	});

	// --- Dispatch Role / Agent Execution ---
	app.post('/api/coordinate', apiRateLimit, requireAuth, async (req, res, next) => {
		try {
			const data = parseBody(
				HttpCoordinateSchema,
				{
					...((req.body && typeof req.body === 'object' ? req.body : {}) as Record<
						string,
						unknown
					>),
					sourceHarness:
						req.body && typeof req.body === 'object' && 'sourceHarness' in req.body
							? (req.body as Record<string, unknown>).sourceHarness
							: 'ui',
				},
				'Invalid coordinate payload.',
			);
			const cfg = loadConfig();
			const result = await coordinateTask({ ...data, cwd: process.cwd() }, cfg, store);
			res.json({
				ok: result.ok,
				resolvedMode: result.resolvedMode,
				resolvedRole: result.resolvedRole,
				envelope: result.envelope,
			});
		} catch (err) {
			next(err);
		}
	});

	app.post('/api/tasks/dispatch', requireAuth, async (req, res) => {
		const input = parseBody(DispatchSchema, req.body, 'Invalid task parameters.');
		const cfg = loadConfig();

		let safeCwd: string | undefined;
		if (input.cwd) {
			try {
				const rootDir = realpathSync(process.cwd());
				const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
				const candidate = realpathSync(path.resolve(rootDir, input.cwd));
				if (candidate === rootDir) {
					safeCwd = rootDir;
				} else if (candidate.startsWith(rootPrefix)) {
					safeCwd = candidate;
				} else {
					throw new Error(`Path "${input.cwd}" is outside allowed working directory.`);
				}
			} catch (err) {
				throw new HttpError(400, toErrorMessage(err));
			}
		}

		if (input.agent && !cfg.backends[input.agent]) {
			throw new HttpError(400, `Unknown agent "${input.agent}".`);
		}
		const roleName = input.role || (!input.agent ? cfg.defaults.defaultRole : undefined);
		if (roleName && !cfg.roleProfiles[roleName]) {
			throw new HttpError(400, `Unknown role "${roleName}".`);
		}

		const dispatched = await dispatchAndPersistTask(store, cfg, {
			role: roleName,
			agent: input.agent,
			prompt: input.prompt,
			contextId: input.contextId,
			sourceHarness: input.sourceHarness ?? 'ui',
			cwd: safeCwd,
			route: input.route,
			contextMode: input.contextMode,
			effort: input.effort,
			tier: input.tier,
			domain: input.domain,
			reviewTargetTaskId: input.reviewTargetTaskId,
			highRiskTriggers: input.highRiskTriggers,
			constraints: input.constraints,
			deliverable: input.deliverable,
			decisionIds: input.decisionIds,
			excludeAgents: input.excludeAgents,
			isolate: input.isolate,
			requireApproval: input.requireApproval,
			runGate: input.runGate,
			targetFiles: input.targetFiles,
			simulateLimitPrimary: input.simulateLimitPrimary,
			force: input.force,
			bypassCache: input.bypassCache,
		});

		res.json({
			ok: dispatched.ok,
			task: dispatched.task,
			result: dispatched.result,
			envelope: dispatched.envelope,
		});
	});

	// --- Coordinator Context On-Demand Inspector (Operator / Web UI — full visibility) ---
	app.get('/api/tasks/:id/inspect', requireAuth, (req, res) => {
		const inspected = store.inspectTask({
			taskId: String(req.params.id),
			includeRuns: parseQueryFlag(req.query.include_runs),
			includeTranscript: parseQueryFlag(req.query.include_transcript),
			transcriptOffset:
				typeof req.query.transcript_offset === 'string'
					? Number(req.query.transcript_offset) || 0
					: undefined,
			transcriptLimit:
				typeof req.query.transcript_limit === 'string'
					? Number(req.query.transcript_limit) || 8192
					: undefined,
			includeDiff: parseQueryFlag(req.query.include_diff),
			filePath: typeof req.query.file_path === 'string' ? req.query.file_path : undefined,
			includeProvenance: parseQueryFlag(req.query.include_provenance),
			includeReviews: parseQueryFlag(req.query.include_reviews),
			enforceBlindLock: false,
		});
		if (!inspected) {
			throw new HttpError(404, 'Task not found.');
		}
		res.json(inspected);
	});

	// --- Parsed Hunks & Worktree Conflict Inspector ---
	app.get('/api/tasks/:id/hunks', (req, res) => {
		const task = store.getTask(String(req.params.id));
		if (!task) {
			throw new HttpError(404, 'Task not found.');
		}
		const diff = task.pending?.diff || task.diffText || '';
		const files = parseUnifiedDiffHunks(diff);
		const conflicts = detectWorktreeConflicts(
			store.listTasks(40),
			task.pending?.changedFiles ?? files.map((f) => f.filePath),
			task.id,
		);
		res.json({
			taskId: task.id,
			files,
			conflicts,
			gateReport: task.pending?.gateReport ?? null,
			networkPolicy: task.pending?.networkPolicy ?? null,
		});
	});

	// --- Human-in-the-loop Patch Review (INPUT_REQUIRED + selective hunk approval) ---
	app.post('/api/tasks/:id/review', requireAuth, async (req, res) => {
		const input = parseBody(ReviewPatchSchema, req.body, 'Invalid patch review action.');
		const reviewed = await reviewPendingTaskPatch(store, loadConfig(), String(req.params.id), {
			action: input.action,
			actorHarness: 'ui',
			feedback: input.feedback,
			selectedHunks: input.selectedHunks,
		});
		res.json({
			ok: reviewed.ok,
			message: reviewed.message,
			task: reviewed.task,
			envelope: reviewed.envelope,
		});
	});

	// --- Circuit Breaker Controls ---
	app.post('/api/breakers/trip', requireAuth, (req, res) => {
		const data = parseBody(
			BreakerActionSchema,
			req.body,
			'Specify a target agent to open the circuit breaker.',
		);
		if (!data.target) {
			throw new HttpError(400, 'Specify a target agent to open the circuit breaker.');
		}
		store.tripBreaker(
			data.target,
			data.reason || 'Simulated outage / 429 rate-limit',
			data.cooldownSec ?? 180,
		);
		res.json({ ok: true, message: `Circuit breaker for "${data.target}" is now OPEN.` });
	});

	app.post('/api/breakers/reset', requireAuth, (req, res) => {
		const data = parseBody(BreakerActionSchema, req.body ?? {}, 'Invalid reset request.');
		const message = store.resetBreaker(data.target || 'all');
		res.json({ ok: true, message });
	});

	// --- Unified Event Log (Query + Live SSE Stream) ---
	app.get('/api/events', (req, res) => {
		const events = store.queryEvents({
			limit: parseLimit(req.query.limit, 100),
			harness: typeof req.query.harness === 'string' ? req.query.harness : undefined,
			severity: typeof req.query.severity === 'string' ? req.query.severity : undefined,
			contextId: typeof req.query.contextId === 'string' ? req.query.contextId : undefined,
			search: typeof req.query.search === 'string' ? req.query.search : undefined,
		});
		res.json({ events });
	});

	app.get('/api/events/stream', (req, res) => {
		res.writeHead(200, {
			'Content-Type': 'text/event-stream; charset=utf-8',
			'Cache-Control': 'no-cache, no-transform',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no',
		});
		res.flushHeaders?.();
		res.write(
			`event: connected\ndata: ${JSON.stringify({ ok: true, ts: new Date().toISOString() })}\n\n`,
		);

		const unsubscribe = store.onEvent((event) => {
			if (!res.destroyed && !res.writableEnded) {
				res.write(`event: hub-event\ndata: ${JSON.stringify(event)}\n\n`);
			}
		});

		const hb = setInterval(() => {
			if (!res.destroyed && !res.writableEnded) {
				res.write(': ping\n\n');
			}
		}, 15_000);

		req.on('close', () => {
			clearInterval(hb);
			unsubscribe();
		});
	});

	// --- Unified Memory CRUD ---
	app.get('/api/memories', (req, res) => {
		const memories = store.queryMemories({
			scope: typeof req.query.scope === 'string' ? req.query.scope : undefined,
			kind: typeof req.query.kind === 'string' ? req.query.kind : undefined,
			contextId: typeof req.query.contextId === 'string' ? req.query.contextId : undefined,
			search: typeof req.query.search === 'string' ? req.query.search : undefined,
			limit: parseLimit(req.query.limit, 100),
		});
		res.json({ memories });
	});

	app.post('/api/memories', requireAuth, (req, res) => {
		const data = parseBody(CreateMemorySchema, req.body, 'Invalid memory entry.');
		const entry = store.addMemory(data);
		res.status(201).json({ memory: entry });
	});

	app.post('/api/memories/:id/pin', requireAuth, (req, res) => {
		const updated = store.togglePinMemory(String(req.params.id));
		if (!updated) {
			throw new HttpError(404, 'Memory entry not found.');
		}
		res.json({ memory: updated });
	});

	app.delete('/api/memories/:id', requireAuth, (req, res) => {
		const deleted = store.deleteMemory(String(req.params.id));
		if (!deleted) {
			throw new HttpError(404, 'Memory entry not found.');
		}
		res.json({ ok: true });
	});

	// --- Hybrid FTS5 + Vector Memory Search ---
	app.get('/api/memories/hybrid', (req, res) => {
		const q = typeof req.query.q === 'string' ? req.query.q : '';
		const scope = typeof req.query.scope === 'string' ? req.query.scope : 'all';
		const includeStale = req.query.includeStale !== 'false';
		const limit = parseLimit(req.query.limit, 20, 1, 50);
		const raw = store.hybridSearchMemories(q, { scope, limit });
		const results = includeStale ? raw : raw.filter((r) => !r.entry.stale);
		res.json({ query: q, results });
	});

	// --- Memory Lifecycle (TTL, Versioning & Stale Fact Detection) ---
	app.post('/api/memories/detect-stale', requireAuth, (_req, res) => {
		const report = store.detectStaleMemories(process.cwd());
		res.json(report);
	});

	app.post('/api/memories/:id/revalidate', requireAuth, (req, res) => {
		const ttl = typeof req.body?.ttlSeconds === 'number' ? req.body.ttlSeconds : undefined;
		const updated = store.revalidateMemory(String(req.params.id), {
			ttlSeconds: ttl,
			repoDir: process.cwd(),
		});
		if (!updated) {
			throw new HttpError(404, 'Memory entry not found.');
		}
		res.json({ memory: updated });
	});

	// --- Immutable Checkpoints & Event Replay ---
	app.get('/api/checkpoints', (req, res) => {
		const contextId = typeof req.query.contextId === 'string' ? req.query.contextId : undefined;
		const all = store.listCheckpoints(30);
		const checkpoints = contextId ? all.filter((c) => c.contextId === contextId) : all;
		res.json({ checkpoints });
	});

	app.post('/api/checkpoints', requireAuth, (req, res) => {
		const data = parseBody(CreateCheckpointSchema, req.body, 'Invalid checkpoint parameters.');
		const noteText = [data.label, data.note].filter(Boolean).join(' — ') || undefined;
		const checkpoint = store.createCheckpoint({
			contextId: data.contextId,
			sourceHarness: data.sourceHarness,
			note: noteText,
		});
		res.status(201).json({ checkpoint });
	});

	app.post('/api/checkpoints/:id/replay', requireAuth, (req, res) => {
		const data = parseBody(
			ReplayCheckpointSchema,
			req.body,
			'Specify target harness for checkpoint replay.',
		);
		try {
			const replay = store.replayCheckpoint(String(req.params.id), data.targetHarness);
			res.status(201).json({ replay });
		} catch (err) {
			throw new HttpError(404, toErrorMessage(err));
		}
	});

	// --- Declarative Routing Policy DSL ---
	app.get('/api/policies', (_req, res) => {
		res.json({ policies: store.listRoutingPolicies() });
	});

	app.post('/api/policies', requireAuth, (req, res) => {
		const data = parseBody(RoutingPolicyRuleSchema, req.body, 'Invalid routing policy.');
		const policy = store.upsertRoutingPolicy(data);
		res.status(201).json({ policy, policies: store.listRoutingPolicies() });
	});

	app.delete('/api/policies/:id', requireAuth, (req, res) => {
		const deleted = store.deleteRoutingPolicy(String(req.params.id));
		if (!deleted) {
			throw new HttpError(404, 'Policy not found.');
		}
		res.json({ ok: true, policies: store.listRoutingPolicies() });
	});

	app.post('/api/policies/evaluate', requireAuth, (req, res) => {
		const data = parseBody(
			EvaluatePolicySchema,
			req.body,
			'Enter a prompt to evaluate routing policy.',
		);
		const cfg = loadConfig();
		const decision = evaluateRoutingPolicy(store.listRoutingPolicies(), cfg, {
			requestedRole: data.role,
			prompt: data.prompt,
			targetFiles: data.targetFiles,
		});
		res.json({ decision });
	});

	// --- Shadow A/B Benchmark Runner ---
	app.get('/api/benchmarks', (_req, res) => {
		res.json({ benchmarks: store.listBenchmarks(20) });
	});

	app.post('/api/benchmarks/run', requireAuth, async (req, res) => {
		const data = parseBody(ShadowBenchmarkSchema, req.body, 'Invalid A/B benchmark parameters.');
		const cfg = loadConfig();
		if (!cfg.backends[data.agentA] || !cfg.backends[data.agentB]) {
			throw new HttpError(400, 'Selected agent A or B does not exist in configuration.');
		}
		const benchmark = await runShadowBenchmark(cfg, store, data);
		res.status(201).json({ benchmark });
	});

	// --- Autonomous Cron & Git Hook Scheduler ---
	app.get('/api/scheduler/jobs', (_req, res) => {
		res.json({ active: scheduler.isRunning, jobs: store.listScheduledJobs() });
	});

	app.post('/api/scheduler/jobs', requireAuth, (req, res) => {
		const data = parseBody(UpsertJobSchema, req.body, 'Invalid scheduled job definition.');
		if (data.triggerType === 'cron') {
			const check = validateCronExpression(data.cronExpr || '');
			if (!check.valid) {
				throw new HttpError(400, `Invalid cron expression: ${check.error}`);
			}
		}
		const job = store.upsertScheduledJob(data);
		res.status(201).json({ job, jobs: store.listScheduledJobs() });
	});

	app.post('/api/scheduler/jobs/:id/toggle', requireAuth, (req, res) => {
		const data = parseBody(ToggleJobSchema, req.body, 'Missing enabled value.');
		const existing = store.getScheduledJob(String(req.params.id));
		if (!existing) {
			throw new HttpError(404, 'Scheduled job not found.');
		}
		const updated = store.toggleScheduledJob(existing.id, data.enabled);
		res.json({ job: updated, jobs: store.listScheduledJobs() });
	});

	app.post('/api/scheduler/jobs/:id/run', requireAuth, async (req, res) => {
		const job = store.getScheduledJob(String(req.params.id));
		if (!job) {
			throw new HttpError(404, 'Scheduled job not found.');
		}
		const run = await scheduler.executeJob(job);
		res.json({
			ok: run.ok,
			text: run.text,
			nextRunAt: run.nextRunAt,
			job: store.getScheduledJob(job.id),
		});
	});

	app.get('/api/scheduler/jobs/:id/hook-script', (req, res) => {
		const job = store.getScheduledJob(String(req.params.id));
		if (!job) {
			throw new HttpError(404, 'Scheduled job not found.');
		}
		const cliPath = path.resolve(process.cwd(), 'src', 'cli', 'hub.ts');
		const hook = buildGitHookScript(job.gitHook || 'pre-push', job.id, cliPath);
		res.json(hook);
	});

	app.delete('/api/scheduler/jobs/:id', requireAuth, (req, res) => {
		const deleted = store.deleteScheduledJob(String(req.params.id));
		if (!deleted) {
			throw new HttpError(404, 'Scheduled job not found.');
		}
		res.json({ ok: true, jobs: store.listScheduledJobs() });
	});

	// --- Typed Plugin SDK Registry ---
	app.get('/api/plugins', (_req, res) => {
		res.json(discoverPlugins('plugins', process.cwd()));
	});

	app.post('/api/plugins/reload', requireAuth, (_req, res) => {
		invalidatePluginDiscoveryCache();
		cachedOverview = null;
		const snapshot = discoverPlugins('plugins', process.cwd());
		store.appendEvent({
			harness: 'ui',
			eventType: 'plugins.reloaded',
			severity: 'info',
			message: `Plugin registry loaded: ${snapshot.plugins.length} valid plugins (${snapshot.errors.length} errors).`,
			metadata: { count: snapshot.plugins.length, errors: snapshot.errors.length },
		});
		res.json(snapshot);
	});

	// --- Cross-Harness Handoffs ---
	app.get('/api/handoffs', (_req, res) => {
		res.json({ handoffs: store.listHandoffs(25), contexts: store.listActiveContexts(25) });
	});

	app.post('/api/handoffs', requireAuth, (req, res) => {
		const data = parseBody(CreateHandoffSchema, req.body, 'Invalid handoff request.');
		const capsule = store.createHandoffCapsule({
			contextId: data.contextId,
			fromHarness: data.fromHarness,
			toHarness: data.toHarness,
			reason: data.reason,
			note: data.note,
			compact: data.compact !== false,
		});
		res.status(201).json({ handoff: capsule });
	});

	// --- SHA-256 Hash-Chain Audit Verification ---
	app.get('/api/events/verify-chain', (_req, res) => {
		res.json(store.verifyEventChain());
	});

	// --- Guard Ledger summary (blocks, asks, failed checks, repeated errors) ---
	app.get('/api/guard/summary', (req, res) => {
		const days = Number(req.query.days ?? 7);
		if (!Number.isInteger(days) || days < 1 || days > 90) {
			res.status(400).json({ error: 'days must be an integer between 1 and 90' });
			return;
		}
		res.json(
			guardLedgerSummary(store, {
				days,
				harness: parseQueryText(req.query.harness)?.slice(0, 40),
				repo: parseQueryText(req.query.repo)?.slice(0, 300),
				check: parseQueryText(req.query.check)?.slice(0, 80),
			}),
		);
	});

	// --- OpenTelemetry (OTLP/JSON) Export ---
	app.get('/api/events/otlp', (req, res) => {
		const limit = parseLimit(req.query.limit, 100);
		const events = store.queryEvents({ limit });
		res.json(buildOtlpTraceExport(events));
	});

	// --- DLP Guard Live Test Scanner ---
	app.post('/api/security/dlp-scan', requireAuth, (req, res) => {
		const data = parseBody(DlpScanSchema, req.body, 'Invalid text for DLP scan.');
		res.json(redactSecrets(data.text));
	});

	// --- FinOps Budgets & Alarms ---
	app.get('/api/finops/budgets', (_req, res) => {
		const cfg = loadConfig();
		res.json({ budgets: store.getBudgetStatuses(cfg) });
	});

	app.post('/api/finops/budgets', requireAuth, (req, res) => {
		const data = parseBody(BudgetUpdateSchema, req.body, 'Invalid budget parameters.');
		store.upsertBudget({
			harness: data.harness,
			dailyLimitUsd: data.dailyLimitUsd,
			weeklyLimitUsd: data.weeklyLimitUsd,
			softWarnRatio: data.softWarnRatio,
			hardFallbackToFree: data.hardFallbackToFree,
		});
		const cfg = loadConfig();
		res.json({ ok: true, budgets: store.getBudgetStatuses(cfg) });
	});

	// --- Active Health Probe ---
	app.post('/api/health-probe', requireAuth, async (_req, res) => {
		const cfg = loadConfig();
		const probe = await runActiveHealthProbes(
			cfg,
			(id) => store.checkBreaker(id).status,
			(id) => {
				store.recordSuccess(id);
				store.appendEvent({
					harness: 'ui',
					agentId: id,
					eventType: 'breaker.probe_recovered',
					severity: 'success',
					message: `Health probe recovered HALF-OPEN circuit breaker for "${id}".`,
				});
			},
		);
		const healthyCount = probe.results.filter((r) => r.status === 'healthy').length;
		store.appendEvent({
			harness: 'ui',
			eventType: 'health.probe',
			severity: 'info',
			message: `Health probe completed: ${healthyCount}/${probe.results.length} agents healthy.`,
			metadata: { healthyCount, total: probe.results.length },
		});
		res.json(probe);
	});

	// --- Encrypted Memory Bundle (.ahub) Export & Import ---
	app.post('/api/memory/bundle/export', requireAuth, (req, res) => {
		const data = parseBody(BundleExportSchema, req.body, 'Invalid export passphrase.');
		const entries = store.queryMemories({
			scope: data.scope && data.scope !== 'all' ? data.scope : undefined,
			limit: 200,
		});
		const bundle = encryptMemoryBundle(entries, data.passphrase);
		store.appendEvent({
			harness: 'ui',
			eventType: 'memory.bundle_exported',
			severity: 'info',
			message: `Exported encrypted .ahub bundle (${entries.length} entries, AES-256-GCM).`,
			metadata: { entryCount: entries.length, sha256Prefix: bundle.plaintextSha256.slice(0, 12) },
		});
		res.json({
			ok: true,
			filename: `agent-hub-memory-${new Date().toISOString().slice(0, 10)}.ahub`,
			bundle,
		});
	});

	app.post('/api/memory/bundle/import', requireAuth, (req, res) => {
		const data = parseBody(BundleImportSchema, req.body, 'Invalid .ahub bundle or passphrase.');
		const decrypted = decryptMemoryBundle(
			data.bundle as unknown as EncryptedMemoryBundle,
			data.passphrase,
		);
		const summary = store.importMemoriesBatch(decrypted.entries);
		res.json({
			ok: true,
			...summary,
			verifiedSha256: decrypted.verifiedSha256,
			exportedAt: decrypted.exportedAt,
		});
	});

	// --- Automated CLI Sync for 6+ Harnesses (Dry-Run & Apply) ---
	app.get('/api/sync/harnesses', (_req, res) => {
		const cliPath = resolveCliEntryPath(hubPaths.packageRoot);
		res.json({ plan: buildHarnessSyncPlan(publicUrl, cliPath, process.cwd()) });
	});

	app.post('/api/sync/harnesses', requireAuth, (req, res) => {
		const data = parseBody(SyncApplySchema, req.body ?? {}, 'Invalid CLI Sync request.');
		const cliPath = resolveCliEntryPath(hubPaths.packageRoot);
		let result: ReturnType<typeof applyHarnessSync>;
		try {
			result = applyHarnessSync(publicUrl, cliPath, process.cwd(), data.ids);
		} catch (err) {
			throw new HttpError(400, toErrorMessage(err));
		}
		store.appendEvent({
			harness: 'ui',
			eventType: 'sync.harnesses_applied',
			severity: 'success',
			message: `CLI Sync wrote ${result.written.length} harness configuration files (${result.unchanged.length} unchanged).`,
			metadata: { written: result.written, unchanged: result.unchanged },
		});
		res.json({ ok: true, ...result });
	});

	// --- Canonical Project Instructions Sync (AGENTS.md + .agents/ -> Copilot / OpenCode) ---
	app.get('/api/sync/instructions', (_req, res) => {
		const cfg = loadConfig();
		const memories = store.queryMemories({ limit: 100 });
		res.json(buildProjectInstructionsPlan(memories, cfg, process.cwd()));
	});

	app.post('/api/sync/instructions', requireAuth, (req, res) => {
		const data = parseBody(SyncApplySchema, req.body ?? {}, 'Invalid instructions sync request.');
		const cfg = loadConfig();
		const memories = store.queryMemories({ limit: 100 });
		let result: ReturnType<typeof applyProjectInstructionsSync>;
		try {
			result = applyProjectInstructionsSync(memories, cfg, process.cwd(), data.ids);
		} catch (err) {
			throw new HttpError(400, toErrorMessage(err));
		}
		store.appendEvent({
			harness: 'ui',
			eventType: 'sync.instructions_applied',
			severity: 'success',
			message: `Synchronized instruction files (${result.written.join(', ') || 'unchanged'}).`,
			metadata: {
				written: result.written,
				unchanged: result.unchanged,
				warnings: result.sources.warnings,
			},
		});
		res.json({ ok: true, ...result });
	});

	// --- Reusable Prompt & Workflow Templates Library ---
	app.get('/api/prompts', (_req, res) => {
		res.json({ templates: PROMPT_TEMPLATES.map(({ render: _r, ...rest }) => rest) });
	});

	app.post('/api/prompts/render', requireAuth, (req, res) => {
		const data = parseBody(PromptRenderSchema, req.body, 'Invalid prompt template request.');
		const tpl = PROMPT_TEMPLATES.find((t) => t.id === data.templateId);
		if (!tpl) {
			throw new HttpError(404, `Template "${data.templateId}" does not exist.`);
		}
		res.json({
			id: tpl.id,
			title: tpl.title,
			recommendedRole: tpl.recommendedRole,
			renderedPrompt: tpl.render(data.args),
		});
	});

	// --- Scout Semantic Cache Reset ---
	app.delete('/api/cache/scout', requireAuth, (_req, res) => {
		const cleared = store.clearScoutCache();
		res.json({ ok: true, cleared });
	});

	// --- Harness Adapters & Config Generator ---
	app.get('/api/harnesses', (_req, res) => {
		const cliPath = resolveCliEntryPath(hubPaths.packageRoot);
		res.json({
			hubUrl: publicUrl,
			harnesses: listHarnessConfigs(publicUrl, cliPath),
		});
	});

	// --- 30-Idea Council Roadmap, Think Tank Round 2 & Documentation Bundle ---
	app.get('/api/roadmap', (_req, res) => {
		res.json({
			council: COUNCIL_MEMBERS,
			ideas: ROADMAP_IDEAS,
			file: 'ROADMAP_30_IDEAS.md',
		});
	});

	app.get('/api/think-tank-r2', (_req, res) => {
		res.json({
			council: PROD_COUNCIL_MEMBERS,
			ideas: THINK_TANK_ROUND_2_IDEAS,
			file: 'docs/THINK_TANK_ROUND_2.md',
		});
	});

	app.get('/api/docs', (_req, res) => {
		res.json(buildHubDocumentationBundle());
	});

	// --- Configurable Sandbox Runtime (srt, Microsandbox, Docker/Podman, Seatbelt, bwrap) ---
	app.get('/api/sandbox/config', (_req, res) => {
		const cfg = loadConfig();
		const sandboxConfig = store.getSandboxConfig(cfg.defaults.sandboxConfig);
		res.json({
			sandboxConfig,
			probes: probeSandboxBackends(sandboxConfig),
		});
	});

	app.put('/api/sandbox/config', requireAuth, (req, res) => {
		const data = parseBody(
			SandboxRuntimeConfigSchema,
			req.body,
			'Invalid sandbox configuration (srt / microsandbox / container).',
		);
		const saved = store.saveSandboxConfig(data);
		invalidateSandboxProbeCache();
		cachedOverview = null;
		res.json({
			ok: true,
			sandboxConfig: saved,
			probes: probeSandboxBackends(saved, { force: true }),
		});
	});

	app.post('/api/sandbox/probe', requireAuth, (_req, res) => {
		const cfg = loadConfig();
		const sandboxConfig = store.getSandboxConfig(cfg.defaults.sandboxConfig);
		invalidateSandboxProbeCache();
		cachedOverview = null;
		const probes = probeSandboxBackends(sandboxConfig, { force: true });
		res.json({ ok: true, probes, checkedAt: new Date().toISOString() });
	});

	app.post('/api/sandbox/preview', requireAuth, (req, res) => {
		const data = parseBody(SandboxPreviewSchema, req.body, 'Invalid sandbox preview parameters.');
		const cfg = loadConfig();
		const activeConfig = data.sandboxConfig ?? store.getSandboxConfig(cfg.defaults.sandboxConfig);
		const backend = data.agentId ? cfg.backends[data.agentId] : undefined;
		if (data.agentId && !backend) {
			throw new HttpError(400, `Unknown agent "${data.agentId}".`);
		}
		const preview = previewSandboxInvocation({
			mode: data.mode,
			workDir: process.cwd(),
			networkPolicy: data.networkPolicy,
			sandboxConfig: activeConfig,
			sampleCmd: data.sampleCmd,
			allowWriteDirs: backend?.allowWriteDirs,
			extraAllowedDomains: backend?.allowedDomains,
			allowLocalBinding: Boolean(backend?.warm || backend?.allowLocalBinding),
			enableWeakerNetworkIsolation: Boolean(backend?.enableWeakerNetworkIsolation),
		});
		res.json(preview);
	});

	// --- Hierarchical DAG Orchestrator ---
	app.get('/api/dag/runs', (_req, res) => {
		res.json({ runs: store.listDagRuns(20) });
	});

	app.post('/api/dag/validate', (req, res) => {
		const data = parseBody(DagValidateSchema, req.body, 'Invalid DAG graph.');
		const nodes =
			data.nodes && data.nodes.length > 0
				? data.nodes
				: buildDefaultDagTemplate(data.objective || 'Sample objective');
		try {
			const plan = validateAndPlanDag(nodes);
			res.json({ ok: true, plan });
		} catch (err) {
			throw new HttpError(400, toErrorMessage(err));
		}
	});

	app.post('/api/dag/run', requireAuth, async (req, res) => {
		const data = parseBody(DagExecuteInputSchema, req.body, 'Invalid DAG orchestrator input.');
		const cfg = loadConfig();
		try {
			const run = await executeDagPlan(
				store,
				cfg,
				{
					objective: data.objective,
					contextId: data.contextId,
					taskType: data.taskType,
					abortOnFailure: data.abortOnFailure,
					nodes: data.nodes,
				},
				(nodeReq) => runTaskWithIsolation(cfg, nodeReq),
			);
			res.json({
				ok: run.status === 'completed',
				run,
				envelope: buildDagRootEnvelope(run),
			});
		} catch (err) {
			throw new HttpError(400, toErrorMessage(err));
		}
	});

	app.post('/api/best-of-n', requireAuth, async (req, res) => {
		const data = parseBody(BestOfNSchema, req.body, 'Invalid Best-of-N parameters.');
		const cfg = loadConfig();
		let safeCwd: string | undefined;
		if (data.cwd) {
			try {
				const rootDir = realpathSync(process.cwd());
				const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
				const candidate = realpathSync(path.resolve(rootDir, data.cwd));
				if (candidate === rootDir) {
					safeCwd = rootDir;
				} else if (candidate.startsWith(rootPrefix)) {
					safeCwd = candidate;
				} else {
					throw new Error(`Path "${data.cwd}" is outside allowed working directory.`);
				}
			} catch (err) {
				throw new HttpError(400, toErrorMessage(err));
			}
		}
		const outcome = await runBestOfN(store, cfg, {
			prompt: data.prompt,
			evalCmd: data.evalCmd,
			n: data.n,
			allowLarge: data.allowLarge,
			cwd: safeCwd,
			role: data.role,
			contextId: data.contextId,
			sourceHarness: 'ui',
			metricRegex: data.metricRegex,
			higherIsBetter: data.higherIsBetter,
			evalTimeoutMs: data.evalTimeoutMs,
			requireApproval: data.requireApproval,
		});
		res.json({
			ok: outcome.ok,
			result: outcome.result,
			envelope: outcome.envelope,
		});
	});

	// --- A2A Federation Peers ---
	app.get('/api/federation/peers', (_req, res) => {
		res.json({ peers: store.listFederationPeers() });
	});

	app.post('/api/federation/peers', requireAuth, (req, res) => {
		const data = parseBody(
			FederationPeerInputSchema,
			req.body,
			'Invalid federated A2A peer configuration.',
		);
		const peer = store.upsertFederationPeer(data);
		res.json({ ok: true, peer, peers: store.listFederationPeers() });
	});

	app.delete('/api/federation/peers/:id', requireAuth, (req, res) => {
		const id = String(req.params.id ?? '').trim();
		const deleted = store.deleteFederationPeer(id);
		if (!deleted) {
			throw new HttpError(404, `Federated peer "${id}" not found.`);
		}
		res.json({ ok: true, peers: store.listFederationPeers() });
	});

	app.post('/api/federation/peers/:id/probe', requireAuth, async (req, res) => {
		const id = String(req.params.id ?? '').trim();
		const peer = store.getFederationPeer(id);
		if (!peer) {
			throw new HttpError(404, `Federated peer "${id}" not found.`);
		}
		const health = await probeFederationPeer(peer);
		const updated = store.updateFederationPeerHealth(health);
		store.appendEvent({
			harness: 'a2a',
			eventType: 'federation.peer_probed',
			severity: health.status === 'healthy' ? 'success' : 'warn',
			message: `A2A probe "${peer.name}": ${health.status} (${health.latencyMs} ms)${health.error ? ` · ${health.error}` : ''}`,
			durationMs: health.latencyMs,
			metadata: { peerId: peer.id, status: health.status, skillsCount: health.skillsCount },
		});
		res.json({ ok: health.status === 'healthy', health, peer: updated });
	});

	app.post('/api/federation/peers/:id/dispatch', requireAuth, async (req, res) => {
		const id = String(req.params.id ?? '').trim();
		const peer = store.getFederationPeer(id);
		if (!peer) {
			throw new HttpError(404, `Federated peer "${id}" not found.`);
		}
		const data = parseBody(
			FederationDispatchSchema,
			req.body,
			'Invalid request for A2A federated delegation.',
		);
		const contextId = data.contextId || `fed-${peer.id}-${Date.now()}`;
		const result = await dispatchToFederationPeer(
			peer,
			{ role: data.role, prompt: data.prompt, contextId },
			{
				localFallback: data.fallbackToLocal
					? async () => {
							const cfg = loadConfig();
							const localRes = await runTaskWithIsolation(cfg, {
								role: data.role,
								prompt: data.prompt,
								contextId,
								sourceHarness: 'a2a',
							});
							return { ok: localRes.ok, text: localRes.text, handledBy: localRes.handledBy };
						}
					: undefined,
			},
		);
		store.appendEvent({
			harness: 'a2a',
			contextId,
			eventType: 'federation.dispatched',
			severity: result.delegatedTo === 'remote-peer' ? 'success' : 'warn',
			message:
				result.delegatedTo === 'remote-peer'
					? `A2A federation -> "${peer.name}" succeeded (${result.latencyMs} ms).`
					: `A2A federation "${peer.name}" unavailable -> local fallback (${result.fallbackReason ?? 'timeout'}).`,
			durationMs: result.latencyMs,
			metadata: {
				peerId: peer.id,
				delegatedTo: result.delegatedTo,
				remoteTaskId: result.remoteTaskId,
			},
		});
		res.json(result);
	});

	app.get('/api/council5', (_req, res) => {
		res.json({
			agents: COUNCIL_5_AGENTS,
			decisions: COUNCIL_5_UI_DECISIONS,
			userStories: COUNCIL_5_USER_STORIES,
			council7Agents: COUNCIL_7_AGENTS,
			council7Decisions: COUNCIL_7_GROUP_L_DECISIONS,
			council7Stories: COUNCIL_7_GROUP_L_STORIES,
			file: 'COUNCIL_5_UX_STORIES.md',
		});
	});

	// --- Latest MCP Streamable HTTP Endpoint (/mcp) ---
	app.post('/mcp', apiRateLimit, async (req, res) => {
		const runToken = req.header('x-agent-hub-run-token')?.trim();
		const activeLease = runToken ? defaultLeaseRegistry.validateToken(runToken) : null;
		if (runToken && !activeLease) {
			const rpcId =
				typeof req.body === 'object' && req.body !== null && 'id' in req.body
					? ((req.body as { id?: unknown }).id ?? null)
					: null;
			res.status(401).json({
				jsonrpc: '2.0',
				id: rpcId,
				error: { code: -32001, message: 'Invalid or expired X-Agent-Hub-Run-Token lease.' },
			});
			return;
		}
		const bearerAuthorized = verifyBearerToken(req);
		if (!activeLease && !bearerAuthorized) {
			res.setHeader('WWW-Authenticate', 'Bearer realm="local-agent-hub"');
			res.status(401).json({ error: 'Unauthorized.' });
			return;
		}
		await handleMcpHttpRequest(req, res, publicUrl, { activeLease, toolLock });
	});

	// --- A2A HTTP + SSE + Agent Card ---
	mountA2aRoutes(app, publicUrl);

	// --- Vite Middleware (Dev) or Static Dist (Prod) ---
	if (!isProd) {
		const { createServer: createViteServer } = await import('vite');
		const vite = await createViteServer({
			server: { middlewareMode: true },
			appType: 'mpa',
		});
		app.use(vite.middlewares);

		// Fallback to index.html for SPA routes
		app.use(async (req, res, next) => {
			if (req.method !== 'GET' || req.path.startsWith('/api/') || req.path.startsWith('/mcp')) {
				next();
				return;
			}
			try {
				const htmlFile = req.path === '/mcp-app.html' ? 'mcp-app.html' : 'index.html';
				let html = readFileSync(path.resolve(process.cwd(), htmlFile), 'utf8');
				html = await vite.transformIndexHtml(req.originalUrl, html);
				res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
			} catch (e) {
				next(e);
			}
		});
	} else {
		const distDir = path.resolve(process.cwd(), 'dist');
		app.use(
			express.static(distDir, {
				setHeaders: (res, filePath) => {
					// MCP App hosts (Antigravity, Claude Code, Copilot) load module scripts and CSS
					// from an isolated sandboxed iframe origin via <script type="module" crossorigin>.
					if (filePath.includes(`${path.sep}assets${path.sep}`)) {
						res.setHeader('Access-Control-Allow-Origin', '*');
						res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
					}
				},
			}),
		);
		app.get('/mcp-app.html', (_req, res) => {
			res.sendFile(path.join(distDir, 'mcp-app.html'));
		});
		app.use((req, res, next) => {
			if (req.method !== 'GET' || req.path.startsWith('/api/')) {
				next();
				return;
			}
			const indexFile = path.join(distDir, 'index.html');
			if (existsSync(indexFile)) {
				res.sendFile(indexFile);
				return;
			}
			next();
		});
	}

	// Express 5 centralized JSON error handler (catches sync + async route rejections)
	app.use(
		(err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
			if (res.headersSent) {
				next(err);
				return;
			}
			if (err instanceof HttpError) {
				res.status(err.statusCode).json({ error: err.message });
				return;
			}
			if (err instanceof BundleValidationError) {
				res.status(400).json({ error: err.message });
				return;
			}
			if (
				err instanceof SyntaxError
				&& 'status' in err
				&& (err as { status?: number }).status === 400
			) {
				res.status(400).json({ error: 'Invalid JSON request body.' });
				return;
			}
			if (
				req.path.startsWith('/api/')
				|| req.path.startsWith('/mcp')
				|| req.path.startsWith('/a2a')
			) {
				res.status(500).json({ error: toErrorMessage(err) || 'Internal server error.' });
				return;
			}
			next(err);
		},
	);

	scheduler.start();

	const server = app.listen(port, bindHost, () => {
		process.stderr.write(
			`[agent-hub] Singleton server (PID ${process.pid}) listening on http://${bindHost}:${port} (Node ${process.version}, MCP /mcp, A2A /a2a, SolidJS 2.x UI, lock ${daemonLock.lockPath})\n`,
		);
	});

	server.on('error', (err) => {
		daemonLock.release();
		process.stderr.write(`[agent-hub] HTTP server startup error: ${toErrorMessage(err)}\n`);
		process.exit(1);
	});

	const shutdown = createGracefulShutdown({
		server,
		graceMs: 3_000,
		cleanup: () => {
			scheduler.stop();
			warmPool.shutdownAll();
			stopDriver(store);
			store.close();
			daemonLock.release();
		},
	});
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
	process.on('exit', () => daemonLock.release());
}

void startServer();
