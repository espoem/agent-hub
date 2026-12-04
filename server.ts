import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import { z } from 'zod';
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
import { listHarnessConfigs } from './src/core/harnesses';
import { detectWorktreeConflicts, parseUnifiedDiffHunks } from './src/core/patchReview';
import { discoverPlugins } from './src/core/plugins';
import {
  defaultNetworkPolicyForRole,
  evaluateRoutingPolicy,
  RoutingPolicyRuleSchema,
  SandboxNetworkPolicySchema,
} from './src/core/policies';
import { buildHubDocumentationBundle } from './src/core/docsData';
import { COUNCIL_MEMBERS, ROADMAP_IDEAS } from './src/core/roadmapData';
import { PROD_COUNCIL_MEMBERS, THINK_TANK_ROUND_2_IDEAS } from './src/core/thinkTankRound2Data';
import {
  getAdaptiveRoleRanking,
  getHarnessQueueSnapshot,
  runShadowBenchmark,
  runTaskWithIsolation,
  warmPool,
} from './src/core/runner';
import {
  cleanupWorkspace,
  confinePath,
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
import { loadConfig, store } from './src/core/store';
import { HUB_API_VERSION } from './src/core/daemon';
import {
  applyHarnessSync,
  applyProjectInstructionsSync,
  buildHarnessSyncPlan,
  buildProjectInstructions,
  PROMPT_TEMPLATES,
  runActiveHealthProbes,
} from './src/core/sync';
import { dispatchAndPersistTask, reviewPendingTaskPatch } from './src/core/taskService';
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
  prompt: z.string().trim().min(1, 'Prompt nesmí být prázdný.').max(8000),
  contextId: z.string().trim().min(1).max(120).optional(),
  sourceHarness: HarnessIdSchema.optional(),
  cwd: z.string().max(512).optional(),
  isolate: z.boolean().optional(),
  requireApproval: z.boolean().optional(),
  runGate: z.boolean().optional(),
  targetFiles: z.array(z.string().max(260)).max(20).optional(),
  simulateLimitPrimary: z.boolean().optional(),
  force: z.boolean().optional(),
  bypassCache: z.boolean().optional(),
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
  title: z.string().trim().min(2, 'Název musí mít alespoň 2 znaky.').max(160),
  content: z.string().trim().min(2, 'Obsah musí mít alespoň 2 znaky.').max(4000),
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
  contextId: z.string().trim().min(1, 'Context ID je povinné.').max(120),
  label: z.string().trim().min(2, 'Název checkpointu je povinný.').max(140),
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
  prompt: z.string().trim().min(3, 'Zadej prompt pro A/B porovnání.').max(4000),
  agentA: z.string().min(1).max(64),
  agentB: z.string().min(1).max(64),
  isolate: z.boolean().optional(),
});

const SandboxPreviewSchema = z.object({
  mode: SandboxModeSchema,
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
  contextId: z.string().trim().min(1, 'Context ID je povinné.').max(120),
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
  passphrase: z.string().min(6, 'Heslo musí mít alespoň 6 znaků.').max(128),
  scope: z.string().max(32).optional(),
});

const BundleImportSchema = z.object({
  passphrase: z.string().min(6, 'Heslo musí mít alespoň 6 znaků.').max(128),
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

  // Enforce at most ONE central server instance per Agent Hub home via atomic PID lockfile
  const daemonLock = acquireDaemonLock(hubPaths.lockPath, {
    pid: process.pid,
    host: bindHost,
    port,
    url: localDaemonUrl,
  });
  if (!daemonLock.acquired) {
    process.stderr.write(
      `[agent-hub] Centrální server už běží (PID ${daemonLock.existing.pid}, URL ${daemonLock.existing.url}, lock ${daemonLock.lockPath}). Připoj harnessy na běžící instanci místo duplicitního spouštění.\n`,
    );
    process.exit(0);
  }

  // Initialize SQLite WAL store & seed deterministic demo data if empty
  store.seedInitialDataIfEmpty();

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // IDEA-26: Explicit-lifecycle background Cron scheduler (started below, stopped on shutdown)
  const scheduler = new CronScheduler(
    store,
    async (job) => {
      const cfg = loadConfig();
      const roleIsolate = Boolean(cfg.roleProfiles[job.role]?.isolate);
      const res = await runTaskWithIsolation(cfg, {
        role: job.role,
        prompt: job.prompt,
        contextId: `job-${job.id}`,
        sourceHarness: 'ui',
        executionOrigin: job.triggerType === 'git-hook' ? 'git-hook' : 'cron',
        isolate: roleIsolate,
        requireApproval: false,
      });
      if (res.workspace) cleanupWorkspace(res.workspace);
      return { ok: res.ok, text: res.text };
    },
    30_000,
  );

  // Auth middleware protecting all /api/* routes (except liveness /api/health), /mcp, and /a2a
  // whenever AGENT_HUB_TOKEN is configured.
  const requireAuth: express.RequestHandler = (req, res, next) => {
    if (!verifyBearerToken(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="local-agent-hub"');
      res.status(401).json({ error: 'Neautorizovaný přístup.' });
      return;
    }
    next();
  };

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

  // Enforce Bearer authentication across all remaining /api/* read & mutation endpoints when configured
  app.use('/api', (req, res, next) => {
    if (req.path === '/health') {
      next();
      return;
    }
    requireAuth(req, res, next);
  });

  app.get('/api/overview', (_req, res) => {
    const cfg = loadConfig();
    const now = Date.now();
    const breakers = store.listBreakers();
    const breakerMap = new Map(breakers.map((b) => [b.key, b]));
    const threshold = cfg.defaults.preHandoffThreshold ?? 0.85;

    const backends = Object.entries(cfg.backends).map(([id, a]) => {
      const quota = store.checkQuota(id, a.quota);
      const preHandoff = evaluatePredictiveQuota(id, quota, threshold);
      const br = breakerMap.get(id);
      const breakerStatus = !br
        ? 'closed'
        : br.open_until > now
          ? 'open'
          : br.open_until > 0
            ? 'half-open'
            : 'closed';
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
    const adaptiveScores: Record<string, ReturnType<typeof getAdaptiveRoleRanking>['scores']> = {};
    const roleNetworkPolicies: Record<string, ReturnType<typeof defaultNetworkPolicyForRole>> = {};
    for (const roleName of Object.keys(cfg.roleProfiles)) {
      adaptiveScores[roleName] = getAdaptiveRoleRanking(cfg, roleName, store).scores;
      roleNetworkPolicies[roleName] = defaultNetworkPolicyForRole(
        roleName,
        cfg.roleProfiles[roleName],
      );
    }

    res.json({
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
      warmPool: warmPool.getStatus(),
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
      mcpSubscriptions: getMcpSubscriptionSnapshot(),
      tosCompliance: auditHubConfigTosCompliance(
        cfg,
        process.env,
        store.getTosCoordinationMode(cfg.defaults.tosCoordinationMode),
      ),
      harnessQueue: getHarnessQueueSnapshot(),
      sandboxConfig: store.getSandboxConfig(cfg.defaults.sandboxConfig),
      sandboxProbes: probeSandboxBackends(store.getSandboxConfig(cfg.defaults.sandboxConfig)),
      dagRuns: store.listDagRuns(15),
      federationPeers: store.listFederationPeers(),
    });
  });

  // --- Per-Harness ToS Compliance Audit & Coordination Mode ---
  app.get('/api/tos/audit', (_req, res) => {
    const cfg = loadConfig();
    const mode = store.getTosCoordinationMode(cfg.defaults.tosCoordinationMode);
    res.json(auditHubConfigTosCompliance(cfg, process.env, mode));
  });

  app.put('/api/tos/mode', requireAuth, (req, res) => {
    const data = parseBody(TosModeSchema, req.body, 'Neplatný režim ToS koordinace.');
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

  // --- Dispatch Role / Agent Execution ---
  app.post('/api/tasks/dispatch', requireAuth, async (req, res) => {
    const input = parseBody(DispatchSchema, req.body, 'Neplatné parametry úkolu.');
    const cfg = loadConfig();

    let safeCwd: string | undefined;
    if (input.cwd) {
      try {
        safeCwd = confinePath(input.cwd, process.cwd());
      } catch (err) {
        throw new HttpError(400, toErrorMessage(err));
      }
    }

    if (input.agent && !cfg.backends[input.agent]) {
      throw new HttpError(400, `Neznámý agent "${input.agent}".`);
    }
    const roleName = input.role || (!input.agent ? cfg.defaults.defaultRole : undefined);
    if (roleName && !cfg.roleProfiles[roleName]) {
      throw new HttpError(400, `Neznámá role "${roleName}".`);
    }

    const dispatched = await dispatchAndPersistTask(store, cfg, {
      role: roleName,
      agent: input.agent,
      prompt: input.prompt,
      contextId: input.contextId,
      sourceHarness: input.sourceHarness ?? 'ui',
      cwd: safeCwd,
      isolate: input.isolate,
      requireApproval: input.requireApproval,
      runGate: input.runGate,
      targetFiles: input.targetFiles,
      simulateLimitPrimary: input.simulateLimitPrimary,
      force: input.force,
      bypassCache: input.bypassCache,
    });

    res.json({ ok: dispatched.ok, task: dispatched.task, result: dispatched.result });
  });

  // --- IDEA-13 / IDEA-15: Parsed Hunks & Worktree Conflict Inspector ---
  app.get('/api/tasks/:id/hunks', (req, res) => {
    const task = store.getTask(String(req.params.id));
    if (!task) {
      throw new HttpError(404, 'Úkol nenalezen.');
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

  // --- Human-in-the-loop Patch Review (INPUT_REQUIRED + IDEA-13 selective hunk approval) ---
  app.post('/api/tasks/:id/review', requireAuth, async (req, res) => {
    const input = parseBody(ReviewPatchSchema, req.body, 'Neplatná akce pro review patche.');
    const reviewed = await reviewPendingTaskPatch(store, loadConfig(), String(req.params.id), {
      action: input.action,
      actorHarness: 'ui',
      feedback: input.feedback,
      selectedHunks: input.selectedHunks,
    });
    res.json({ ok: reviewed.ok, message: reviewed.message, task: reviewed.task });
  });

  // --- Circuit Breaker Controls ---
  app.post('/api/breakers/trip', requireAuth, (req, res) => {
    const data = parseBody(
      BreakerActionSchema,
      req.body,
      'Zadej cílového agenta pro otevření circuit breakeru.',
    );
    if (!data.target) {
      throw new HttpError(400, 'Zadej cílového agenta pro otevření circuit breakeru.');
    }
    store.tripBreaker(
      data.target,
      data.reason || 'Simulovaný výpadek / 429 rate-limit',
      data.cooldownSec ?? 180,
    );
    res.json({ ok: true, message: `Circuit breaker pro "${data.target}" je nyní OPEN.` });
  });

  app.post('/api/breakers/reset', requireAuth, (req, res) => {
    const data = parseBody(BreakerActionSchema, req.body ?? {}, 'Neplatný požadavek na reset.');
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
    const data = parseBody(CreateMemorySchema, req.body, 'Neplatný paměťový záznam.');
    const entry = store.addMemory(data);
    res.status(201).json({ memory: entry });
  });

  app.post('/api/memories/:id/pin', requireAuth, (req, res) => {
    const updated = store.togglePinMemory(String(req.params.id));
    if (!updated) {
      throw new HttpError(404, 'Záznam v paměti nenalezen.');
    }
    res.json({ memory: updated });
  });

  app.delete('/api/memories/:id', requireAuth, (req, res) => {
    const deleted = store.deleteMemory(String(req.params.id));
    if (!deleted) {
      throw new HttpError(404, 'Záznam v paměti nenalezen.');
    }
    res.json({ ok: true });
  });

  // --- IDEA-03: Hybrid FTS5 + Vector Memory Search ---
  app.get('/api/memories/hybrid', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const scope = typeof req.query.scope === 'string' ? req.query.scope : 'all';
    const includeStale = req.query.includeStale !== 'false';
    const limit = parseLimit(req.query.limit, 20, 1, 50);
    const raw = store.hybridSearchMemories(q, { scope, limit });
    const results = includeStale ? raw : raw.filter((r) => !r.entry.stale);
    res.json({ query: q, results });
  });

  // --- IDEA-18: Memory Lifecycle (TTL, Versioning & Stale Fact Detection) ---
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
      throw new HttpError(404, 'Záznam v paměti nenalezen.');
    }
    res.json({ memory: updated });
  });

  // --- IDEA-02: Immutable Checkpoints & Event Replay ---
  app.get('/api/checkpoints', (req, res) => {
    const contextId = typeof req.query.contextId === 'string' ? req.query.contextId : undefined;
    const all = store.listCheckpoints(30);
    const checkpoints = contextId ? all.filter((c) => c.contextId === contextId) : all;
    res.json({ checkpoints });
  });

  app.post('/api/checkpoints', requireAuth, (req, res) => {
    const data = parseBody(CreateCheckpointSchema, req.body, 'Neplatné parametry checkpointu.');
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
      'Zadej cílový harness pro replay checkpointu.',
    );
    try {
      const replay = store.replayCheckpoint(String(req.params.id), data.targetHarness);
      res.status(201).json({ replay });
    } catch (err) {
      throw new HttpError(404, toErrorMessage(err));
    }
  });

  // --- IDEA-07: Declarative Routing Policy DSL ---
  app.get('/api/policies', (_req, res) => {
    res.json({ policies: store.listRoutingPolicies() });
  });

  app.post('/api/policies', requireAuth, (req, res) => {
    const data = parseBody(RoutingPolicyRuleSchema, req.body, 'Neplatná routing politika.');
    const policy = store.upsertRoutingPolicy(data);
    res.status(201).json({ policy, policies: store.listRoutingPolicies() });
  });

  app.delete('/api/policies/:id', requireAuth, (req, res) => {
    const deleted = store.deleteRoutingPolicy(String(req.params.id));
    if (!deleted) {
      throw new HttpError(404, 'Politika nenalezena.');
    }
    res.json({ ok: true, policies: store.listRoutingPolicies() });
  });

  app.post('/api/policies/evaluate', requireAuth, (req, res) => {
    const data = parseBody(
      EvaluatePolicySchema,
      req.body,
      'Zadej prompt pro vyhodnocení routing politiky.',
    );
    const cfg = loadConfig();
    const decision = evaluateRoutingPolicy(store.listRoutingPolicies(), cfg, {
      requestedRole: data.role,
      prompt: data.prompt,
      targetFiles: data.targetFiles,
    });
    res.json({ decision });
  });

  // --- IDEA-25: Shadow A/B Benchmark Runner ---
  app.get('/api/benchmarks', (_req, res) => {
    res.json({ benchmarks: store.listBenchmarks(20) });
  });

  app.post('/api/benchmarks/run', requireAuth, async (req, res) => {
    const data = parseBody(ShadowBenchmarkSchema, req.body, 'Neplatné parametry A/B benchmarku.');
    const cfg = loadConfig();
    if (!cfg.backends[data.agentA] || !cfg.backends[data.agentB]) {
      throw new HttpError(400, 'Vybraný agent A nebo B neexistuje v konfiguraci.');
    }
    const benchmark = await runShadowBenchmark(cfg, store, data);
    res.status(201).json({ benchmark });
  });

  // --- IDEA-26: Autonomous Cron & Git Hook Scheduler ---
  app.get('/api/scheduler/jobs', (_req, res) => {
    res.json({ active: scheduler.isRunning, jobs: store.listScheduledJobs() });
  });

  app.post('/api/scheduler/jobs', requireAuth, (req, res) => {
    const data = parseBody(UpsertJobSchema, req.body, 'Neplatná definice plánované úlohy.');
    if (data.triggerType === 'cron') {
      const check = validateCronExpression(data.cronExpr || '');
      if (!check.valid) {
        throw new HttpError(400, `Neplatný cron výraz: ${check.error}`);
      }
    }
    const job = store.upsertScheduledJob(data);
    res.status(201).json({ job, jobs: store.listScheduledJobs() });
  });

  app.post('/api/scheduler/jobs/:id/toggle', requireAuth, (req, res) => {
    const data = parseBody(ToggleJobSchema, req.body, 'Chybí hodnota enabled.');
    const existing = store.getScheduledJob(String(req.params.id));
    if (!existing) {
      throw new HttpError(404, 'Plánovaná úloha nenalezena.');
    }
    const updated = store.toggleScheduledJob(existing.id, data.enabled);
    res.json({ job: updated, jobs: store.listScheduledJobs() });
  });

  app.post('/api/scheduler/jobs/:id/run', requireAuth, async (req, res) => {
    const job = store.getScheduledJob(String(req.params.id));
    if (!job) {
      throw new HttpError(404, 'Plánovaná úloha nenalezena.');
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
      throw new HttpError(404, 'Plánovaná úloha nenalezena.');
    }
    const cliPath = path.resolve(process.cwd(), 'src', 'cli', 'hub.ts');
    const hook = buildGitHookScript(job.gitHook || 'pre-push', job.id, cliPath);
    res.json(hook);
  });

  app.delete('/api/scheduler/jobs/:id', requireAuth, (req, res) => {
    const deleted = store.deleteScheduledJob(String(req.params.id));
    if (!deleted) {
      throw new HttpError(404, 'Plánovaná úloha nenalezena.');
    }
    res.json({ ok: true, jobs: store.listScheduledJobs() });
  });

  // --- IDEA-30: Typed Plugin SDK Registry ---
  app.get('/api/plugins', (_req, res) => {
    res.json(discoverPlugins('plugins', process.cwd()));
  });

  app.post('/api/plugins/reload', requireAuth, (_req, res) => {
    const snapshot = discoverPlugins('plugins', process.cwd());
    store.appendEvent({
      harness: 'ui',
      eventType: 'plugins.reloaded',
      severity: 'info',
      message: `Plugin registry načteno: ${snapshot.plugins.length} platných pluginů (${snapshot.errors.length} chyb).`,
      metadata: { count: snapshot.plugins.length, errors: snapshot.errors.length },
    });
    res.json(snapshot);
  });

  // --- Cross-Harness Handoffs ---
  app.get('/api/handoffs', (_req, res) => {
    res.json({ handoffs: store.listHandoffs(25), contexts: store.listActiveContexts(25) });
  });

  app.post('/api/handoffs', requireAuth, (req, res) => {
    const data = parseBody(CreateHandoffSchema, req.body, 'Neplatný požadavek na handoff.');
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

  // --- IDEA-20: SHA-256 Hash-Chain Audit Verification ---
  app.get('/api/events/verify-chain', (_req, res) => {
    res.json(store.verifyEventChain());
  });

  // --- IDEA-11: OpenTelemetry (OTLP/JSON) Export ---
  app.get('/api/events/otlp', (req, res) => {
    const limit = parseLimit(req.query.limit, 100);
    const events = store.queryEvents({ limit });
    res.json(buildOtlpTraceExport(events));
  });

  // --- IDEA-05: DLP Guard Live Test Scanner ---
  app.post('/api/security/dlp-scan', requireAuth, (req, res) => {
    const data = parseBody(DlpScanSchema, req.body, 'Neplatný text pro DLP kontrolu.');
    res.json(redactSecrets(data.text));
  });

  // --- IDEA-10: FinOps Budgets & Alarms ---
  app.get('/api/finops/budgets', (_req, res) => {
    const cfg = loadConfig();
    res.json({ budgets: store.getBudgetStatuses(cfg) });
  });

  app.post('/api/finops/budgets', requireAuth, (req, res) => {
    const data = parseBody(BudgetUpdateSchema, req.body, 'Neplatné parametry rozpočtu.');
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

  // --- IDEA-23: Active Health Probe ---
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
          message: `Zdravotní sonda zotavila HALF-OPEN circuit breaker pro "${id}".`,
        });
      },
    );
    const healthyCount = probe.results.filter((r) => r.status === 'healthy').length;
    store.appendEvent({
      harness: 'ui',
      eventType: 'health.probe',
      severity: 'info',
      message: `Zdravotní sonda dokončena: ${healthyCount}/${probe.results.length} agentů zdravých.`,
      metadata: { healthyCount, total: probe.results.length },
    });
    res.json(probe);
  });

  // --- IDEA-27: Encrypted Memory Bundle (.ahub) Export & Import ---
  app.post('/api/memory/bundle/export', requireAuth, (req, res) => {
    const data = parseBody(BundleExportSchema, req.body, 'Neplatné heslo pro export.');
    const entries = store.queryMemories({
      scope: data.scope && data.scope !== 'all' ? data.scope : undefined,
      limit: 200,
    });
    const bundle = encryptMemoryBundle(entries, data.passphrase);
    store.appendEvent({
      harness: 'ui',
      eventType: 'memory.bundle_exported',
      severity: 'info',
      message: `Exportován šifrovaný .ahub balíček (${entries.length} záznamů, AES-256-GCM).`,
      metadata: { entryCount: entries.length, sha256Prefix: bundle.plaintextSha256.slice(0, 12) },
    });
    res.json({
      ok: true,
      filename: `agent-hub-memory-${new Date().toISOString().slice(0, 10)}.ahub`,
      bundle,
    });
  });

  app.post('/api/memory/bundle/import', requireAuth, (req, res) => {
    const data = parseBody(BundleImportSchema, req.body, 'Neplatný .ahub balíček nebo heslo.');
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

  // --- IDEA-08: Automated CLI Sync for 6+ Harnesses (Dry-Run & Apply) ---
  app.get('/api/sync/harnesses', (_req, res) => {
    const cliPath = resolveCliEntryPath(hubPaths.packageRoot);
    res.json({ plan: buildHarnessSyncPlan(publicUrl, cliPath, process.cwd()) });
  });

  app.post('/api/sync/harnesses', requireAuth, (req, res) => {
    const data = parseBody(SyncApplySchema, req.body ?? {}, 'Neplatný požadavek na CLI Sync.');
    const cliPath = resolveCliEntryPath(hubPaths.packageRoot);
    const result = applyHarnessSync(publicUrl, cliPath, process.cwd(), data.ids);
    store.appendEvent({
      harness: 'ui',
      eventType: 'sync.harnesses_applied',
      severity: 'success',
      message: `CLI Sync zapsal ${result.written.length} konfiguračních souborů harnessů (${result.unchanged.length} beze změny).`,
      metadata: { written: result.written, unchanged: result.unchanged },
    });
    res.json({ ok: true, ...result });
  });

  // --- IDEA-16: Canonical Project Instructions Sync (AGENTS.md / CLAUDE.md / copilot-instructions) ---
  app.get('/api/sync/instructions', (_req, res) => {
    const cfg = loadConfig();
    const memories = store.queryMemories({ limit: 100 });
    res.json({ targets: buildProjectInstructions(memories, cfg, process.cwd()) });
  });

  app.post('/api/sync/instructions', requireAuth, (req, res) => {
    const data = parseBody(
      SyncApplySchema,
      req.body ?? {},
      'Neplatný požadavek na synchronizaci instrukcí.',
    );
    const cfg = loadConfig();
    const memories = store.queryMemories({ limit: 100 });
    const result = applyProjectInstructionsSync(memories, cfg, process.cwd(), data.ids);
    store.appendEvent({
      harness: 'ui',
      eventType: 'sync.instructions_applied',
      severity: 'success',
      message: `Synchronizovány instrukční soubory (${result.written.join(', ') || 'beze změny'}).`,
      metadata: { written: result.written, unchanged: result.unchanged },
    });
    res.json({ ok: true, ...result });
  });

  // --- IDEA-24: Reusable Prompt & Workflow Templates Library ---
  app.get('/api/prompts', (_req, res) => {
    res.json({ templates: PROMPT_TEMPLATES.map(({ render: _r, ...rest }) => rest) });
  });

  app.post('/api/prompts/render', requireAuth, (req, res) => {
    const data = parseBody(PromptRenderSchema, req.body, 'Neplatný požadavek na šablonu promptu.');
    const tpl = PROMPT_TEMPLATES.find((t) => t.id === data.templateId);
    if (!tpl) {
      throw new HttpError(404, `Šablona "${data.templateId}" neexistuje.`);
    }
    res.json({
      id: tpl.id,
      title: tpl.title,
      recommendedRole: tpl.recommendedRole,
      renderedPrompt: tpl.render(data.args),
    });
  });

  // --- IDEA-21: Scout Semantic Cache Reset ---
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

  // --- IDEA-29: Configurable Sandbox Runtime (srt, Microsandbox, Docker/Podman, Seatbelt, bwrap) ---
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
      'Neplatná konfigurace sandboxu (srt / microsandbox / container).',
    );
    const saved = store.saveSandboxConfig(data);
    res.json({
      ok: true,
      sandboxConfig: saved,
      probes: probeSandboxBackends(saved),
    });
  });

  app.post('/api/sandbox/probe', requireAuth, (_req, res) => {
    const cfg = loadConfig();
    const sandboxConfig = store.getSandboxConfig(cfg.defaults.sandboxConfig);
    const probes = probeSandboxBackends(sandboxConfig);
    res.json({ ok: true, probes, checkedAt: new Date().toISOString() });
  });

  app.post('/api/sandbox/preview', requireAuth, (req, res) => {
    const data = parseBody(SandboxPreviewSchema, req.body, 'Neplatné parametry náhledu sandboxu.');
    const cfg = loadConfig();
    const activeConfig = data.sandboxConfig ?? store.getSandboxConfig(cfg.defaults.sandboxConfig);
    const preview = previewSandboxInvocation({
      mode: data.mode,
      workDir: process.cwd(),
      networkPolicy: data.networkPolicy,
      sandboxConfig: activeConfig,
      sampleCmd: data.sampleCmd,
    });
    res.json(preview);
  });

  // --- IDEA-17: Hierarchical DAG Orchestrator ---
  app.get('/api/dag/runs', (_req, res) => {
    res.json({ runs: store.listDagRuns(20) });
  });

  app.post('/api/dag/validate', (req, res) => {
    const data = parseBody(DagValidateSchema, req.body, 'Neplatný DAG graf.');
    const nodes =
      data.nodes && data.nodes.length > 0
        ? data.nodes
        : buildDefaultDagTemplate(data.objective || 'Ukázkový cíl');
    try {
      const plan = validateAndPlanDag(nodes);
      res.json({ ok: true, plan });
    } catch (err) {
      throw new HttpError(400, toErrorMessage(err));
    }
  });

  app.post('/api/dag/run', requireAuth, async (req, res) => {
    const data = parseBody(DagExecuteInputSchema, req.body, 'Neplatné zadání DAG orchestrátoru.');
    const cfg = loadConfig();
    try {
      const run = await executeDagPlan(
        store,
        cfg,
        {
          objective: data.objective,
          contextId: data.contextId,
          abortOnFailure: data.abortOnFailure,
          nodes: data.nodes,
        },
        (nodeReq) => runTaskWithIsolation(cfg, nodeReq),
      );
      res.json({ ok: run.status === 'completed', run });
    } catch (err) {
      throw new HttpError(400, toErrorMessage(err));
    }
  });

  // --- IDEA-28: A2A Federation Peers ---
  app.get('/api/federation/peers', (_req, res) => {
    res.json({ peers: store.listFederationPeers() });
  });

  app.post('/api/federation/peers', requireAuth, (req, res) => {
    const data = parseBody(
      FederationPeerInputSchema,
      req.body,
      'Neplatná konfigurace federovaného A2A peeru.',
    );
    const peer = store.upsertFederationPeer(data);
    res.json({ ok: true, peer, peers: store.listFederationPeers() });
  });

  app.delete('/api/federation/peers/:id', requireAuth, (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const deleted = store.deleteFederationPeer(id);
    if (!deleted) {
      throw new HttpError(404, `Federovaný peer "${id}" nebyl nalezen.`);
    }
    res.json({ ok: true, peers: store.listFederationPeers() });
  });

  app.post('/api/federation/peers/:id/probe', requireAuth, async (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const peer = store.getFederationPeer(id);
    if (!peer) {
      throw new HttpError(404, `Federovaný peer "${id}" nebyl nalezen.`);
    }
    const health = await probeFederationPeer(peer);
    const updated = store.updateFederationPeerHealth(health);
    store.appendEvent({
      harness: 'a2a',
      eventType: 'federation.peer_probed',
      severity: health.status === 'healthy' ? 'success' : 'warn',
      message: `A2A sonda "${peer.name}": ${health.status} (${health.latencyMs} ms)${health.error ? ` · ${health.error}` : ''}`,
      durationMs: health.latencyMs,
      metadata: { peerId: peer.id, status: health.status, skillsCount: health.skillsCount },
    });
    res.json({ ok: health.status === 'healthy', health, peer: updated });
  });

  app.post('/api/federation/peers/:id/dispatch', requireAuth, async (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const peer = store.getFederationPeer(id);
    if (!peer) {
      throw new HttpError(404, `Federovaný peer "${id}" nebyl nalezen.`);
    }
    const data = parseBody(
      FederationDispatchSchema,
      req.body,
      'Neplatný požadavek pro A2A federovanou delegaci.',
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
          ? `A2A federace -> "${peer.name}" úspěšná (${result.latencyMs} ms).`
          : `A2A federace "${peer.name}" nedostupná -> lokální fallback (${result.fallbackReason ?? 'timeout'}).`,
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
  app.post('/mcp', requireAuth, async (req, res) => {
    await handleMcpHttpRequest(req, res, publicUrl);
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
    app.use(express.static(distDir));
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
        err instanceof SyntaxError &&
        'status' in err &&
        (err as { status?: number }).status === 400
      ) {
        res.status(400).json({ error: 'Neplatný formát JSON těla požadavku.' });
        return;
      }
      if (
        req.path.startsWith('/api/') ||
        req.path.startsWith('/mcp') ||
        req.path.startsWith('/a2a')
      ) {
        res.status(500).json({ error: toErrorMessage(err) || 'Interní chyba serveru.' });
        return;
      }
      next(err);
    },
  );

  scheduler.start();

  const server = app.listen(port, bindHost, () => {
    process.stderr.write(
      `[agent-hub] Singleton server (PID ${process.pid}) běží na http://${bindHost}:${port} (Node ${process.version}, MCP /mcp, A2A /a2a, SolidJS 2.x UI, lock ${daemonLock.lockPath})\n`,
    );
  });

  server.on('error', (err) => {
    daemonLock.release();
    process.stderr.write(`[agent-hub] Chyba spuštění HTTP serveru: ${toErrorMessage(err)}\n`);
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    scheduler.stop();
    warmPool.shutdownAll();
    store.close();
    daemonLock.release();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => daemonLock.release());
}

void startServer();
