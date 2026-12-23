#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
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
import { importJournal } from '../core/execution/journal';
import { listRuns } from '../core/execution/overview';
import { allowUnattended, forbidUnattended } from '../core/execution/consent';
import { askForKey } from '../core/execution/image';
import { AGENT_CLIS } from '../core/execution/run';
import { answerRun, cancelRun, follow } from '../core/execution/submit';
import { traceText } from '../core/execution/trace';
import { createRun, RequestSchema } from '../core/execution/unattended';
import { buildOtlpTraceExport } from '../core/finops';
import { listHarnessConfigs } from '../core/harnesses';
import { loadMcpToolLock } from '../core/mcpToolLock';
import { defaultLeaseRegistry } from '../core/nestingLease';
import {
	createLocalCorsMiddleware,
	createLocalPerimeterGuard,
	createLocalPerimeterPolicy,
	isWildcardBindHost,
	parseAllowedHosts,
	parseAllowedOrigins,
} from '../core/perimeter';
import { discoverPlugins } from '../core/plugins';
import { runTaskWithIsolation, warmPool } from '../core/runner';
import { CronScheduler } from '../core/scheduler';
import { loadConfig, store } from '../core/store';
import {
	applyHarnessSync,
	applyProjectInstructionsSync,
	buildHarnessSyncPlan,
	buildProjectInstructionsPlan,
	runActiveHealthProbes,
} from '../core/sync';
import { recoverTasks } from '../core/taskRecovery';
import { ensureDriver, stopDriver } from '../core/vmAgent';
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
		`[agent-hub] Node.js >= 26 required (minimum 22.12 for node:sqlite), running ${process.version}\n`,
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
	| 'runs'
	| 'trace'
	| 'run-unattended'
	| 'allow-unattended'
	| 'forbid-unattended'
	| 'save-key'
	| 'allow-hosts'
	| 'deny-hosts'
	| 'cancel-run'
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
	traceRunId: string | null;
	/** File with a request, or the id of a run to go on with. */
	unattended: string | null;
	/** The CLI or the run that the command of this mode is about. */
	subject: string;
	checkpointContextId: string | null;
	write: boolean;
	ids?: string[];
}

const CLI_MODE_PRIORITY: ReadonlyArray<Exclude<CliMode, 'mcp'>> = [
	'daemon-start',
	'daemon-stop',
	'daemon-status',
	'http',
	'acp',
	'stats',
	'runs',
	'trace',
	'run-unattended',
	'allow-unattended',
	'forbid-unattended',
	'save-key',
	'allow-hosts',
	'deny-hosts',
	'cancel-run',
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
			runs: { type: 'boolean' },
			trace: { type: 'string' },
			'run-unattended': { type: 'string' },
			'allow-unattended': { type: 'string' },
			'forbid-unattended': { type: 'string' },
			'save-key': { type: 'string' },
			'allow-hosts': { type: 'string' },
			'deny-hosts': { type: 'string' },
			'cancel-run': { type: 'string' },
			'sync-harnesses': { type: 'boolean' },
			'sync-instructions': { type: 'boolean' },
			'verify-chain': { type: 'boolean' },
			'health-probe': { type: 'boolean' },
			'export-otlp': { type: 'boolean' },
			'detect-stale': { type: 'boolean' },
			'list-plugins': { type: 'boolean' },
			write: { type: 'boolean' },
			ids: { type: 'string' },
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
		traceRunId: typeof values.trace === 'string' ? values.trace : null,
		unattended: typeof values['run-unattended'] === 'string' ? values['run-unattended'] : null,
		subject: typeof normalizedValues[mode] === 'string' ? normalizedValues[mode] : '',
		checkpointContextId:
			typeof values['create-checkpoint'] === 'string' ? values['create-checkpoint'] : null,
		write: Boolean(values.write),
		ids:
			typeof values.ids === 'string'
				? values.ids
						.split(',')
						.map((s) => s.trim())
						.filter(Boolean)
				: undefined,
	};
}

let releaseLock: (() => void) | null = null;

function shutdown(exitCode?: number): never {
	warmPool.shutdownAll();
	stopDriver(store);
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
		case 'runs': {
			const unreadable = importJournal(store.db, hubPaths.supervisedRunsPath);
			process.stdout.write(
				`${JSON.stringify({ ...listRuns(store.db, 20), unreadable }, null, 2)}\n`,
			);
			return shutdown(0);
		}
		case 'run-unattended': {
			const asked = opts.unattended ?? '';
			const known = store.db.prepare('SELECT 1 FROM runs WHERE id = ?').get(asked);
			const id = known
				? asked
				: createRun(
						store.db,
						{ saves: join(hubPaths.vmHome, 'saves') },
						RequestSchema.parse(JSON.parse(readFileSync(asked, 'utf8'))),
					);
			process.stderr.write(`Run ${id}\n`);
			ensureDriver(store, loadConfig);
			const run = await follow(store.db, id, {
				pollMs: 1000,
				onStatus: ({ text }) => process.stderr.write(`${text}\n`),
			});
			process.stdout.write(`${traceText(store.db, id)}\n`);
			return shutdown(run.state === 'completed' ? 0 : 1);
		}
		case 'allow-unattended':
		case 'forbid-unattended': {
			const cli = z.enum(AGENT_CLIS).parse(opts.subject);
			if (opts.mode === 'allow-unattended') allowUnattended(store.db, cli);
			else forbidUnattended(store.db, cli);
			process.stdout.write(
				opts.mode === 'allow-unattended'
					? `${cli} may work unattended, also in cron jobs and git hooks. On a subscription its provider may forbid that and close the account. Take it back with --forbid-unattended ${cli}.\n`
					: `${cli} may not work unattended.\n`,
			);
			return shutdown(0);
		}
		case 'save-key': {
			const { backends } = loadConfig();
			const vm = (
				backends[opts.subject]
				?? Object.values(backends).find((b) => b.vm && b.cmd === opts.subject)
			)?.vm;
			if (!vm?.key)
				throw new Error(
					`No backend in the configuration uses "${opts.subject}" in a VM with a key.`,
				);
			return shutdown(askForKey(hubPaths.vmHome, vm.key) ? 0 : 1);
		}
		case 'allow-hosts':
		case 'deny-hosts': {
			const decision = opts.mode === 'allow-hosts' ? 'allow_run' : 'deny';
			const done = answerRun(store.db, opts.subject, decision);
			process.stdout.write(done ? 'Answered.\n' : 'This run asks for nothing.\n');
			return shutdown(done ? 0 : 1);
		}
		case 'cancel-run': {
			const done = cancelRun(store.db, opts.subject);
			process.stdout.write(done ? 'The run is being stopped.\n' : 'This run already ended.\n');
			return shutdown(done ? 0 : 1);
		}
		case 'trace': {
			process.stdout.write(`${traceText(store.db, opts.traceRunId ?? '')}\n`);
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
				const res = applyHarnessSync(baseUrl, cliEntry, process.cwd(), opts.ids);
				process.stdout.write(
					`${JSON.stringify({ mode: 'write', hubUrl: baseUrl, written: res.written, unchanged: res.unchanged }, null, 2)}\n`,
				);
			} else {
				const plan = buildHarnessSyncPlan(baseUrl, cliEntry, process.cwd())
					.filter((p) => !opts.ids?.length || opts.ids.includes(p.harnessId))
					.map((p) => ({
						harnessId: p.harnessId,
						targetFile: p.targetFile,
						status: p.status,
						...(p.error ? { error: p.error } : {}),
					}));
				process.stdout.write(
					`${JSON.stringify({ mode: 'dry-run', hubUrl: baseUrl, hint: 'Add --write to apply changes', plan }, null, 2)}\n`,
				);
			}
			return shutdown(0);
		}
		case 'sync-instructions': {
			const cfg = loadConfig();
			const memories = store.queryMemories({ limit: 100 });
			if (opts.write) {
				const res = applyProjectInstructionsSync(memories, cfg, process.cwd(), opts.ids);
				process.stdout.write(
					`${JSON.stringify(
						{
							mode: 'write',
							written: res.written,
							unchanged: res.unchanged,
							sources: res.sources,
						},
						null,
						2,
					)}\n`,
				);
			} else {
				const plan = buildProjectInstructionsPlan(memories, cfg, process.cwd());
				const targets = plan.targets
					.filter((t) => !opts.ids?.length || opts.ids.includes(t.id))
					.map((t) => ({
						id: t.id,
						targetFile: t.targetFile,
						status: t.status,
						...(t.error ? { error: t.error } : {}),
					}));
				process.stdout.write(
					`${JSON.stringify(
						{
							mode: 'dry-run',
							hint: 'Add --write to apply changes',
							targets,
							sources: plan.sources,
						},
						null,
						2,
					)}\n`,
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
				process.stderr.write(`Scheduled job "${opts.runJobId}" does not exist.\n`);
				return shutdown(1);
			}
			const scheduler = new CronScheduler(store, async (j) => {
				const cfg = loadConfig();
				// In place only a read-only role may run; a writing one ends with the reason.
				const res = await runTaskWithIsolation(cfg, {
					role: j.role,
					prompt: j.prompt,
					contextId: `job-${j.id}`,
					sourceHarness: 'mcp',
					executionOrigin: j.triggerType === 'git-hook' ? 'git-hook' : 'cron',
					isolate: false,
					requireApproval: false,
				});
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
					`Unknown harness "${opts.exportHarness}". Available: ${all.map((h) => h.id).join(', ')}\n`,
				);
				return shutdown(1);
			}
			process.stdout.write(`${found.snippet}\n`);
			return shutdown(0);
		}
		case 'http': {
			let toolLock: ReturnType<typeof loadMcpToolLock>;
			try {
				toolLock = loadMcpToolLock();
			} catch (err) {
				process.stderr.write(
					`[agent-hub] MCP tool lock check failed: ${err instanceof Error ? err.message : String(err)}\n`,
				);
				return shutdown(1);
			}
			const lock = acquireDaemonLock(hubPaths.lockPath, {
				pid: process.pid,
				host: opts.host,
				port: opts.port,
				url: baseUrl,
			});
			if (!lock.acquired) {
				process.stderr.write(
					`[agent-hub] Central HTTP daemon is already running (PID ${lock.existing.pid}, URL ${lock.existing.url}).\n`,
				);
				return shutdown(0);
			}
			releaseLock = lock.release;
			store.recoverStaleRunningWorkerRuns();
			ensureDriver(store, loadConfig);
			void recoverTasks(store, loadConfig()).catch((err: unknown) => {
				process.stderr.write(`[agent-hub] Tasks of the last hub: ${String(err)}\n`);
			});
			process.on('exit', () => lock.release());

			const app = express();
			// Same local Host/Origin perimeter as the full server: before body parsing/rate limit.
			const localPerimeter = createLocalPerimeterPolicy({
				port: opts.port,
				bindHost: opts.host,
				publicUrl: opts.publicUrl || process.env.APP_URL || baseUrl,
				allowedOrigins: parseAllowedOrigins(process.env.AGENT_HUB_ALLOWED_ORIGINS),
				allowedHosts: parseAllowedHosts(process.env.AGENT_HUB_ALLOWED_HOSTS),
			});
			if (isWildcardBindHost(opts.host) && !localPerimeter.allowsExternalHost) {
				process.stderr.write(
					'[agent-hub] Bound to a wildcard address without APP_URL or AGENT_HUB_ALLOWED_HOSTS; remote requests will be rejected with 403 until an explicit Host is configured.\n',
				);
			}
			app.use(createLocalPerimeterGuard(localPerimeter));
			app.use(createLocalCorsMiddleware(localPerimeter));
			app.use(express.json({ limit: '2mb' }));
			const httpRateLimit = rateLimit({
				windowMs: 60_000,
				limit: 600,
				standardHeaders: 'draft-8',
				legacyHeaders: false,
				message: { error: 'Rate limit exceeded. Retry shortly.' },
			});
			app.use(httpRateLimit);
			app.get('/api/health', (_req, res) =>
				res.json({
					ok: true,
					node: process.version,
					pid: process.pid,
					port: opts.port,
					singleton: true,
				}),
			);
			app.get('/health', (_req, res) =>
				res.json({
					ok: true,
					node: process.version,
					pid: process.pid,
					port: opts.port,
					singleton: true,
				}),
			);
			app.post('/mcp', httpRateLimit, async (req, res) => {
				const runToken = req.header('x-agent-hub-run-token')?.trim();
				const activeLease = runToken ? defaultLeaseRegistry.validateToken(runToken) : null;
				if (runToken && !activeLease) {
					res.status(401).json({
						jsonrpc: '2.0',
						id: null,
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
				await handleMcpHttpRequest(req, res, baseUrl, { activeLease, toolLock });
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
				process.stderr.write(`[agent-hub] HTTP server error: ${toErrorMessage(err)}\n`);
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
	process.stderr.write(`[agent-hub] Fatal error: ${toErrorMessage(err)}\n`);
	shutdown(1);
});
