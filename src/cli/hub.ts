#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import express from 'express';
import {
  acquireDaemonLock,
  ensureDaemonRunning,
  getDaemonStatus,
  resolveCliEntryPath,
  resolveDefaultBindHost,
  resolveDefaultPort,
  resolveHubPaths,
  resolveLocalDaemonUrl,
  stopDaemon,
} from '../core/daemon';
import { toErrorMessage } from '../core/errors';
import { buildOtlpTraceExport } from '../core/finops';
import { listHarnessConfigs } from '../core/harnesses';
import { discoverPlugins } from '../core/plugins';
import { runTaskWithIsolation, warmPool } from '../core/runner';
import { cleanupWorkspace } from '../core/sandbox';
import { CronScheduler } from '../core/scheduler';
import { loadConfig, store } from '../core/store';
import {
  applyHarnessSync,
  applyProjectInstructionsSync,
  buildHarnessSyncPlan,
  buildProjectInstructions,
  runActiveHealthProbes,
} from '../core/sync';
import { mountA2aRoutes, verifyBearerToken } from '../transports/a2aHttp';
import { startAcpStdio } from '../transports/acpStdio';
import { handleMcpHttpRequest, startMcpStdio } from '../transports/mcpServer';
import { startMcpStdioBridge } from '../transports/stdioProxy';

if (existsSync('.env') && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile('.env');
}

const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  process.stderr.write(
    `[agent-hub] Vyžadován Node.js >= 26 (minimálně 22.12 pro node:sqlite), běží ${process.version}\n`,
  );
  process.exit(1);
}

type CliMode =
  | 'mcp'
  | 'http'
  | 'acp'
  | 'daemon-start'
  | 'daemon-stop'
  | 'daemon-status'
  | 'stats'
  | 'export-harness'
  | 'sync-harnesses'
  | 'sync-instructions'
  | 'verify-chain'
  | 'health-probe'
  | 'export-otlp'
  | 'run-job'
  | 'create-checkpoint'
  | 'detect-stale'
  | 'list-plugins';

interface CliOpts {
  mode: CliMode;
  host: string;
  port: number;
  publicUrl: string;
  standalone: boolean;
  resetBreaker: string | null;
  exportHarness: string | null;
  runJobId: string | null;
  checkpointContextId: string | null;
  write: boolean;
}

const CLI_MODE_PRIORITY: ReadonlyArray<Exclude<CliMode, 'mcp'>> = [
  'daemon-start',
  'daemon-stop',
  'daemon-status',
  'http',
  'acp',
  'stats',
  'sync-harnesses',
  'sync-instructions',
  'verify-chain',
  'health-probe',
  'export-otlp',
  'detect-stale',
  'list-plugins',
  'run-job',
  'create-checkpoint',
  'export-harness',
];

function parseCliOpts(args: string[]): CliOpts {
  const { values } = parseArgs({
    args,
    strict: false,
    options: {
      start: { type: 'boolean' },
      stop: { type: 'boolean' },
      status: { type: 'boolean' },
      'daemon-start': { type: 'boolean' },
      'daemon-stop': { type: 'boolean' },
      'daemon-status': { type: 'boolean' },
      standalone: { type: 'boolean' },
      http: { type: 'boolean' },
      acp: { type: 'boolean' },
      mcp: { type: 'boolean' },
      stats: { type: 'boolean' },
      'sync-harnesses': { type: 'boolean' },
      'sync-instructions': { type: 'boolean' },
      'verify-chain': { type: 'boolean' },
      'health-probe': { type: 'boolean' },
      'export-otlp': { type: 'boolean' },
      'detect-stale': { type: 'boolean' },
      'list-plugins': { type: 'boolean' },
      write: { type: 'boolean' },
      'reset-breaker': { type: 'string' },
      'export-harness': { type: 'string' },
      'run-job': { type: 'string' },
      'create-checkpoint': { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      'public-url': { type: 'string' },
    },
  });

  const normalizedValues: Record<string, unknown> = {
    ...values,
    'daemon-start': Boolean(values['daemon-start'] || values.start),
    'daemon-stop': Boolean(values['daemon-stop'] || values.stop),
    'daemon-status': Boolean(values['daemon-status'] || values.status),
  };

  const mode: CliMode = CLI_MODE_PRIORITY.find((flag) => Boolean(normalizedValues[flag])) ?? 'mcp';

  const defaultPort = resolveDefaultPort(process.env);
  const port =
    typeof values.port === 'string' && Number.isInteger(Number(values.port))
      ? Number(values.port)
      : defaultPort;

  return {
    mode,
    host: typeof values.host === 'string' ? values.host : resolveDefaultBindHost(process.env),
    port,
    publicUrl:
      typeof values['public-url'] === 'string'
        ? values['public-url']
        : process.env.AGENT_HUB_PUBLIC_URL || process.env.AGENT_HUB_URL || '',
    standalone: Boolean(values.standalone),
    resetBreaker: typeof values['reset-breaker'] === 'string' ? values['reset-breaker'] : null,
    exportHarness: typeof values['export-harness'] === 'string' ? values['export-harness'] : null,
    runJobId: typeof values['run-job'] === 'string' ? values['run-job'] : null,
    checkpointContextId:
      typeof values['create-checkpoint'] === 'string' ? values['create-checkpoint'] : null,
    write: Boolean(values.write),
  };
}

let releaseLock: (() => void) | null = null;

function shutdown(exitCode?: number): never {
  warmPool.shutdownAll();
  store.close();
  releaseLock?.();
  releaseLock = null;
  process.exit(exitCode ?? (typeof process.exitCode === 'number' ? process.exitCode : 0));
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

const opts = parseCliOpts(process.argv.slice(2));
const hubPaths = resolveHubPaths({ env: process.env });
const baseUrl = (opts.publicUrl || resolveLocalDaemonUrl(opts.port, process.env)).replace(
  /\/+$/,
  '',
);
const cliEntry = resolveCliEntryPath(hubPaths.packageRoot);

async function main(): Promise<void> {
  if (opts.resetBreaker) {
    process.stdout.write(`${store.resetBreaker(opts.resetBreaker)}\n`);
    shutdown(0);
  }

  switch (opts.mode) {
    case 'daemon-start': {
      const started = await ensureDaemonRunning({
        port: opts.port,
        host: opts.host,
        url: opts.publicUrl || undefined,
        lockPath: hubPaths.lockPath,
      });
      process.stdout.write(`${JSON.stringify({ ok: true, ...started }, null, 2)}\n`);
      return shutdown(0);
    }
    case 'daemon-stop': {
      const stopped = await stopDaemon({ lockPath: hubPaths.lockPath });
      process.stdout.write(`${JSON.stringify(stopped, null, 2)}\n`);
      return shutdown(stopped.stopped ? 0 : 1);
    }
    case 'daemon-status': {
      const status = await getDaemonStatus({
        lockPath: hubPaths.lockPath,
        url: baseUrl,
        port: opts.port,
      });
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return shutdown(status.healthy ? 0 : 1);
    }
    case 'stats': {
      process.stdout.write(`${store.formatStatus(loadConfig())}\n`);
      return shutdown(0);
    }
    case 'verify-chain': {
      const report = store.verifyEventChain();
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return shutdown(report.valid ? 0 : 1);
    }
    case 'export-otlp': {
      const otlp = buildOtlpTraceExport(store.queryEvents({ limit: 100 }));
      process.stdout.write(`${JSON.stringify(otlp, null, 2)}\n`);
      return shutdown(0);
    }
    case 'health-probe': {
      const cfg = loadConfig();
      const probe = await runActiveHealthProbes(
        cfg,
        (id) => store.checkBreaker(id).status,
        (id) => {
          store.recordSuccess(id);
        },
      );
      process.stdout.write(`${JSON.stringify(probe, null, 2)}\n`);
      return shutdown(0);
    }
    case 'sync-harnesses': {
      if (opts.write) {
        const res = applyHarnessSync(baseUrl, cliEntry, process.cwd());
        process.stdout.write(
          `${JSON.stringify({ mode: 'write', hubUrl: baseUrl, written: res.written, unchanged: res.unchanged }, null, 2)}\n`,
        );
      } else {
        const plan = buildHarnessSyncPlan(baseUrl, cliEntry, process.cwd()).map((p) => ({
          harnessId: p.harnessId,
          targetFile: p.targetFile,
          status: p.status,
        }));
        process.stdout.write(
          `${JSON.stringify({ mode: 'dry-run', hubUrl: baseUrl, hint: 'Přidej --write pro zápis', plan }, null, 2)}\n`,
        );
      }
      return shutdown(0);
    }
    case 'sync-instructions': {
      const cfg = loadConfig();
      const memories = store.queryMemories({ limit: 100 });
      if (opts.write) {
        const res = applyProjectInstructionsSync(memories, cfg, process.cwd());
        process.stdout.write(
          `${JSON.stringify({ mode: 'write', written: res.written, unchanged: res.unchanged }, null, 2)}\n`,
        );
      } else {
        const targets = buildProjectInstructions(memories, cfg, process.cwd()).map((t) => ({
          id: t.id,
          targetFile: t.targetFile,
          status: t.status,
        }));
        process.stdout.write(
          `${JSON.stringify({ mode: 'dry-run', hint: 'Přidej --write pro zápis', targets }, null, 2)}\n`,
        );
      }
      return shutdown(0);
    }
    case 'detect-stale': {
      const report = store.detectStaleMemories(process.cwd());
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return shutdown(0);
    }
    case 'list-plugins': {
      const snapshot = discoverPlugins('plugins', process.cwd());
      process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
      return shutdown(0);
    }
    case 'create-checkpoint': {
      const cp = store.createCheckpoint({
        contextId: opts.checkpointContextId || 'default',
        note: `CLI Checkpoint (${new Date().toISOString().slice(0, 16)})`,
        sourceHarness: 'mcp',
      });
      process.stdout.write(`${JSON.stringify(cp, null, 2)}\n`);
      return shutdown(0);
    }
    case 'run-job': {
      const job = opts.runJobId ? store.getScheduledJob(opts.runJobId) : null;
      if (!job) {
        process.stderr.write(`Plánovaná úloha "${opts.runJobId}" neexistuje.\n`);
        return shutdown(1);
      }
      const scheduler = new CronScheduler(store, async (j) => {
        const cfg = loadConfig();
        const res = await runTaskWithIsolation(cfg, {
          role: j.role,
          prompt: j.prompt,
          contextId: `job-${j.id}`,
          sourceHarness: 'mcp',
          executionOrigin: j.triggerType === 'git-hook' ? 'git-hook' : 'cron',
          isolate: Boolean(cfg.roleProfiles[j.role]?.isolate),
        });
        if (res.workspace) cleanupWorkspace(res.workspace);
        return { ok: res.ok, text: res.text };
      });
      const run = await scheduler.executeJob(job);
      process.stdout.write(`${JSON.stringify(run, null, 2)}\n`);
      return shutdown(run.ok ? 0 : 1);
    }
    case 'export-harness': {
      const all = listHarnessConfigs(baseUrl, cliEntry);
      const found = all.find((h) => h.id === opts.exportHarness);
      if (!found) {
        process.stderr.write(
          `Neznámý harness "${opts.exportHarness}". Dostupné: ${all.map((h) => h.id).join(', ')}\n`,
        );
        return shutdown(1);
      }
      process.stdout.write(`${found.snippet}\n`);
      return shutdown(0);
    }
    case 'http': {
      const lock = acquireDaemonLock(hubPaths.lockPath, {
        pid: process.pid,
        host: opts.host,
        port: opts.port,
        url: baseUrl,
      });
      if (!lock.acquired) {
        process.stderr.write(
          `[agent-hub] Centrální HTTP daemon už běží (PID ${lock.existing.pid}, URL ${lock.existing.url}).\n`,
        );
        return shutdown(0);
      }
      releaseLock = lock.release;
      process.on('exit', () => lock.release());

      const app = express();
      app.use(express.json({ limit: '2mb' }));
      app.get('/api/health', (_req, res) =>
        res.json({ ok: true, node: process.version, pid: process.pid, port: opts.port, singleton: true }),
      );
      app.get('/health', (_req, res) =>
        res.json({ ok: true, node: process.version, pid: process.pid, port: opts.port, singleton: true }),
      );
      app.post('/mcp', async (req, res) => {
        if (!verifyBearerToken(req)) {
          res.setHeader('WWW-Authenticate', 'Bearer realm="local-agent-hub"');
          res.status(401).json({ error: 'Neautorizovaný přístup.' });
          return;
        }
        await handleMcpHttpRequest(req, res, baseUrl);
      });
      mountA2aRoutes(app, baseUrl);
      app.use(
        (
          err: unknown,
          _req: express.Request,
          res: express.Response,
          _next: express.NextFunction,
        ) => {
          if (res.headersSent) return;
          res.status(500).json({ error: toErrorMessage(err) });
        },
      );
      const server = app.listen(opts.port, opts.host, () => {
        process.stderr.write(
          `[agent-hub] Singleton headless HTTP daemon (PID ${process.pid}) | MCP (${baseUrl}/mcp) & A2A (${baseUrl})\n`,
        );
      });
      server.on('error', (err) => {
        process.stderr.write(`[agent-hub] Chyba HTTP serveru: ${toErrorMessage(err)}\n`);
        shutdown(1);
      });
      return;
    }
    case 'acp': {
      if (opts.standalone) {
        await startAcpStdio();
        return shutdown(0);
      }
      const daemon = await ensureDaemonRunning({
        port: opts.port,
        host: opts.host,
        url: opts.publicUrl || undefined,
        lockPath: hubPaths.lockPath,
      });
      await startAcpStdio({ daemonUrl: daemon.url });
      return shutdown(0);
    }
    default: {
      if (opts.standalone) {
        await startMcpStdio(baseUrl);
        return;
      }
      // Default thin stdio-to-HTTP bridge: guarantees every stdio MCP client shares the single
      // central HTTP daemon (one FIFO queue, one WarmPool, one CronScheduler, one Web UI).
      const daemon = await ensureDaemonRunning({
        port: opts.port,
        host: opts.host,
        url: opts.publicUrl || undefined,
        lockPath: hubPaths.lockPath,
      });
      await startMcpStdioBridge(daemon.url);
      return shutdown(0);
    }
  }
}

main().catch((err) => {
  process.stderr.write(`[agent-hub] Kritická chyba: ${toErrorMessage(err)}\n`);
  shutdown(1);
});
