import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { RUN_MARK, superviseAgent } from '../agentProcesses';
import { resolveHubPaths } from '../daemon';
import {
	buildBackendCliArgs,
	type CliSession,
	newSessionId,
	resolveDirectBackendCandidate,
} from '../dispatchPlanner';
import { toErrorMessage } from '../errors';
import { isSafeCli, type OpenedSandbox, openSandbox } from '../safeLaunch';
import { debugLog, getRuntimeContext } from '../hubConfig';
import type { HubStore } from '../store';
import { classifyProviderError, getHarnessTosPolicy } from '../tosCompliance';
import { runInVm } from '../vmAgent';
import { type ClaudeStreamState, parseClaudeStreamLine } from './claudeStream';
import type {
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	ExecutorBackendConfig,
	HubConfig,
} from '../types';

const execFileAsync = promisify(execFile);

// --- CLI Agent Execution ---

/** Continues the known session in `workDir`, or starts a new one when the CLI could only return to the old folder. */
async function chooseSession(
	cfg: ExecutorBackendConfig,
	known: string | null,
	sameDir: boolean,
	workDir: string,
	runCli: (args: string[]) => Promise<string>,
): Promise<CliSession> {
	if (known && sameDir) return { id: known, start: 'resume' };
	if (known && cfg.moveSessionArgs) {
		const copies = cfg.moveSessionArgs.some((a) => a.includes('{previousSessionId}'));
		const id = copies ? await newSessionId(cfg, runCli) : known;
		return { id, start: 'move', previousId: known };
	}
	if (known && cfg.moveSessionCommand) {
		try {
			await runCli(
				cfg.moveSessionCommand.map((a) =>
					a
						.replace('{sessionId}', () => known)
						.replace('{workDirJson}', () => JSON.stringify(workDir)),
				),
			);
			return { id: known, start: 'move', previousId: known };
		} catch (err) {
			debugLog('Session %s could not be moved: %s', known, toErrorMessage(err));
		}
	}
	return { id: await newSessionId(cfg, runCli), start: 'new' };
}

export async function runCliAgent(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	cfgDoc: HubConfig,
	hubStore: HubStore,
	hooks: ExecutionHooks,
	startNewSession = false,
): Promise<ExecutionResult> {
	const { defaults } = cfgDoc;
	const { signal, onProgress, onChunk } = hooks;
	const startedAt = Date.now();
	let ttftMs: number | null = null;

	if (signal?.aborted) {
		return { ok: false, canceled: true, text: 'Task canceled before execution.' };
	}

	// Simulated quota/rate-limit trigger for testing cross-harness fallback chains cleanly
	if (req.simulateLimitAgents?.includes(agentId)) {
		const msg = `Simulated 429 / quota exhausted on "${agentId}" (${cfg.harness})`;
		const breakerOpts = {
			failureThreshold: cfg.failureThreshold ?? defaults.failureThreshold,
			baseCooldownMs: cfg.baseCooldownMs ?? defaults.baseCooldownMs,
			maxCooldownMs: cfg.maxCooldownMs ?? defaults.maxCooldownMs,
		};
		hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
		hubStore.recordTelemetry({
			taskId: req.taskId ?? null,
			role: req.role ?? null,
			strategy: req.strategy ?? null,
			agentId,
			status: 'rate_limited',
			durationMs: Date.now() - startedAt,
			error: msg,
		});
		hubStore.appendEvent({
			traceId: req.traceId,
			taskId: req.taskId ?? null,
			contextId: req.contextId,
			harness: cfg.harness,
			agentId,
			eventType: 'quota.exceeded',
			severity: 'warn',
			message: msg,
			metadata: { simulated: true, layer: cfg.layer },
		});
		onProgress?.({
			phase: 'agent_failed',
			agent: agentId,
			rateLimited: true,
			error: msg,
			message: `Agent "${agentId}" hit limit — activating fallback...`,
		});
		return { ok: false, text: msg };
	}

	const effectiveForce =
		Boolean(req.force) && getHarnessTosPolicy(cfg.harness).guardrails.allowForceBypassQuota;
	if (!effectiveForce) {
		const quota = hubStore.checkQuota(agentId, cfg.quota);
		if (!quota.allowed) {
			const msg = `quota exhausted (${quota.used}/${quota.max} in ${quota.windowMinutes}m)`;
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'quota.exceeded',
				severity: 'warn',
				message: `Skipping "${agentId}": ${msg}`,
			});
			onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'quota_exceeded',
				message: `Skipping "${agentId}": ${msg}`,
			});
			return { ok: false, skipped: true, text: msg };
		}
		const br = hubStore.checkBreaker(agentId);
		if (!br.allowed) {
			const msg = `circuit OPEN (${br.remainingSec}s remaining; last error: ${br.lastError})`;
			onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'circuit_open',
				message: `Skipping "${agentId}": ${msg}`,
			});
			return { ok: false, skipped: true, text: msg };
		}
	}

	if (!cfg.cmd) {
		return { ok: false, text: `Agent "${agentId}" has no CLI command configured.` };
	}

	if (!req.readOnly)
		return { ok: false, text: `"${agentId}" may write only in a virtual machine.` };

	const candidate =
		req.resolvedCandidate?.backendId === agentId
			? req.resolvedCandidate
			: resolveDirectBackendCandidate(
					cfgDoc,
					agentId,
					req.role || defaults.defaultRole,
					req.effort,
				);
	if (!candidate) return { ok: false, text: `Unknown agent: ${agentId}` };

	// A reviewer or juror must judge without what the same agent said before in this context.
	const independent =
		req.contextMode === 'blind_eval'
		|| req.contextMode === 'independent_review'
		|| req.strategy === 'council-member';
	const baseDepth = req.depth ?? getRuntimeContext().depth;
	const mark = randomUUID();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		...cfg.env,
		...cfg.readOnlyEnv,
		AGENT_HUB_DEPTH: String(baseDepth + 1),
		[RUN_MARK]: mark,
	};
	if (req.canNest && req.nestingToken) {
		env.AGENT_HUB_RUN_TOKEN = req.nestingToken;
		if (req.workerRunId) env.AGENT_HUB_PARENT_RUN_ID = req.workerRunId;
	} else {
		delete env.AGENT_HUB_TOKEN;
		delete env.AGENT_HUB_RUN_TOKEN;
		delete env.AGENT_HUB_PARENT_RUN_ID;
	}
	for (const k of cfg.unsetEnv ?? []) delete env[k];

	const workDir = req.cwd ? resolve(req.cwd) : process.cwd();
	// `checkPlaces` lets a configuration name only these CLIs. Anything else is a stand-in of a test.
	let box: OpenedSandbox | null = null;
	try {
		if (isSafeCli(cfg.cmd)) {
			box = await openSandbox({
				cli: cfg.cmd,
				project: workDir,
				stateDir: dirname(resolveHubPaths({ env: process.env }).supervisedRunsPath),
				passEnv: Object.keys(env).filter((name) => name.startsWith('AGENT_HUB_')),
				warn: (text) => debugLog('%s', text),
			});
		}
	} catch (err) {
		return { ok: false, text: `${agentId} was not started: ${toErrorMessage(err)}` };
	}
	const cliCommand = cfg.cmd;
	const inside = (args: string[]) => box?.inside(args) ?? { cmd: cliCommand, args, env: {} };
	/** Runs a short command of the CLI that prepares its session, within the same limits as the agent. */
	const runCli = async (args: string[]): Promise<string> => {
		const { cmd, args: started, env: added } = inside(args);
		const running = execFileAsync(cmd, started, {
			cwd: workDir,
			env: { ...env, ...added },
			timeout: 20_000,
		});
		running.child.stdin?.end();
		return (await running).stdout;
	};

	const known =
		independent || startNewSession
			? null
			: hubStore.getSession(req.contextId, agentId).nativeSessionId;
	const lastDir =
		known
		&& hubStore
			.queryEvents({ contextId: req.contextId, search: known })
			.find((e) => e.eventType === 'session.started' && e.metadata?.sessionId === known)?.metadata
			?.workDir;
	let session: CliSession;
	let finalArgs: string[];
	try {
		session = await chooseSession(cfg, known, lastDir === workDir, workDir, runCli);
		finalArgs = buildBackendCliArgs({
			backendId: agentId,
			cfg,
			prompt: req.prompt,
			candidate,
			session,
			canNest: Boolean(req.canNest),
		});
	} catch (err) {
		box?.close();
		return { ok: false, text: `${agentId} was not started: ${toErrorMessage(err)}` };
	}
	const rememberSession = () => {
		if (independent) return;
		hubStore.saveSession(
			req.contextId,
			agentId,
			{ nativeSessionId: session.id, lastHarness: cfg.harness },
			defaults.maxHistoryMessages,
		);
	};

	// Written before the start, so that a crash of the agent or of the hub cannot lose the session.
	hubStore.appendEvent({
		traceId: req.traceId,
		taskId: req.taskId ?? null,
		contextId: req.contextId,
		harness: cfg.harness,
		agentId,
		eventType: 'session.started',
		severity: 'info',
		message: `Agent "${agentId}" ${session.start === 'new' ? 'starts' : 'continues'} session ${session.id}.`,
		metadata: {
			sessionId: session.id,
			resumed: session.start !== 'new',
			previousSessionId: session.previousId ?? known,
			workerRunId: req.workerRunId ?? null,
			model: candidate.model,
			effort: candidate.runtimeEffort,
			readOnly: true,
			sandbox: box?.sandbox ?? null,
			workDir,
		},
	});
	// A CLI with its own flag for resuming refuses a session that it has not created yet, so its session is
	// remembered once the CLI reports it.
	if (!cfg.resumeArgs) rememberSession();

	onProgress?.({
		phase: 'agent_start',
		agent: agentId,
		resumed: session.start !== 'new',
		message: `Starting CLI "${agentId}"...`,
	});

	const timeoutMs = cfg.timeoutMs ?? defaults.timeoutMs;
	const breakerOpts = {
		failureThreshold: cfg.failureThreshold ?? defaults.failureThreshold,
		baseCooldownMs: cfg.baseCooldownMs ?? defaults.baseCooldownMs,
		maxCooldownMs: cfg.maxCooldownMs ?? defaults.maxCooldownMs,
	};

	const result = await new Promise<ExecutionResult>((resolvePromise) => {
		let child: ReturnType<typeof spawn>;
		try {
			const started = inside(finalArgs);
			child = spawn(started.cmd, started.args, {
				cwd: workDir,
				env: { ...env, ...started.env },
				stdio: [cfg.stdinPrompt ? 'pipe' : 'ignore', 'pipe', 'pipe'],
				detached: true,
			});
		} catch (err) {
			const msg = `Failed to launch ${cfg.cmd}: ${toErrorMessage(err)}`;
			hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				status: 'error',
				durationMs: Date.now() - startedAt,
				error: msg,
			});
			resolvePromise({ ok: false, text: msg });
			return;
		}

		const agent = superviseAgent(child, { mark });

		if (cfg.stdinPrompt && child.stdin) {
			child.stdin.write(req.prompt);
			child.stdin.end();
		}

		const stdoutDecoder = new StringDecoder('utf8');
		const stderrDecoder = new StringDecoder('utf8');
		const streamFormat = cfg.streamFormat || 'raw';
		const claudeState: ClaudeStreamState = {
			sawDelta: false,
			sawAssistant: false,
			nativeSessionId: null,
		};
		let jsonLineBuf = '';
		let out = '';
		let err = '';
		let timedOut = false;
		let canceled = false;
		let settled = false;
		let sessionReported = false;
		let killTimer: NodeJS.Timeout | undefined;

		const emitText = (text: string) => {
			if (!text) return;
			if (ttftMs === null) ttftMs = Date.now() - startedAt;
			out += text;
			onChunk?.(text, { agent: agentId });
		};

		const processStdout = (text: string) => {
			if (!text) return;
			if (streamFormat === 'claude-stream-json') {
				jsonLineBuf += text;
				const lines = jsonLineBuf.split(/\r?\n/);
				jsonLineBuf = lines.pop() ?? '';
				for (const l of lines) {
					if (l.trim()) emitText(parseClaudeStreamLine(l.trim(), claudeState));
				}
				if (claudeState.nativeSessionId && !sessionReported) {
					sessionReported = true;
					rememberSession();
				}
			} else {
				emitText(text);
			}
		};

		const killChild = () => {
			agent.signal('SIGTERM');
			killTimer = setTimeout(() => agent.signal('SIGKILL'), 5000);
		};

		const onAbort = () => {
			canceled = true;
			killChild();
		};
		signal?.addEventListener('abort', onAbort, { once: true });

		const finish = (outcome: ExecutionResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			signal?.removeEventListener('abort', onAbort);
			void agent.ended.then(() => resolvePromise(outcome));
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killChild();
		}, timeoutMs);

		child.stdout?.on('data', (buf: Buffer) => processStdout(stdoutDecoder.write(buf)));
		child.stdout?.on('end', () => {
			processStdout(stdoutDecoder.end());
			if (streamFormat === 'claude-stream-json' && jsonLineBuf.trim()) {
				emitText(parseClaudeStreamLine(jsonLineBuf.trim(), claudeState));
			}
		});
		child.stderr?.on('data', (buf: Buffer) => {
			err += stderrDecoder.write(buf);
		});
		child.stderr?.on('end', () => {
			err += stderrDecoder.end();
		});

		child.on('error', (spawnErr) => {
			if (settled) return;
			const msg = `${cfg.cmd} spawn error: ${spawnErr.message}`;
			hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				status: 'error',
				durationMs: Date.now() - startedAt,
				error: msg,
			});
			onProgress?.({
				phase: 'agent_failed',
				agent: agentId,
				error: msg,
				message: `Agent "${agentId}" unavailable: ${msg}`,
			});
			finish({ ok: false, text: msg });
		});

		child.on('close', (code) => {
			// A spawn 'error' already recorded the failure and settled the attempt;
			// 'close' still fires after it — counting it again would double-trip
			// the breaker and telemetry for a single failed attempt.
			if (settled) return;
			const durationMs = Date.now() - startedAt;
			if (canceled) {
				hubStore.recordTelemetry({
					taskId: req.taskId ?? null,
					role: req.role ?? null,
					strategy: req.strategy ?? null,
					agentId,
					status: 'canceled',
					ttftMs,
					durationMs,
				});
				finish({ ok: false, canceled: true, text: 'Task canceled by client.' });
				return;
			}
			const combined = `${out}\n${err}`.trim();
			if (timedOut) {
				const msg = `Timeout after ${Math.round(timeoutMs / 1000)}s`;
				hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: false });
				hubStore.recordTelemetry({
					taskId: req.taskId ?? null,
					role: req.role ?? null,
					strategy: req.strategy ?? null,
					agentId,
					status: 'timeout',
					ttftMs,
					durationMs,
					error: msg,
				});
				onProgress?.({
					phase: 'agent_failed',
					agent: agentId,
					error: msg,
					message: `Agent "${agentId}" timed out: ${msg}`,
				});
				finish({ ok: false, text: msg });
				return;
			}
			if (code === 0 && out.trim().length > 0) {
				hubStore.recordSuccess(agentId);
				hubStore.recordTelemetry({
					taskId: req.taskId ?? null,
					role: req.role ?? null,
					strategy: req.strategy ?? null,
					agentId,
					status: 'ok',
					ttftMs,
					durationMs,
				});
				onProgress?.({
					phase: 'agent_succeeded',
					agent: agentId,
					ttftMs,
					durationMs,
					message: `Agent "${agentId}" completed (${durationMs}ms).`,
				});
				finish({
					ok: true,
					handledBy: agentId,
					handledHarness: cfg.harness,
					text: out.trim(),
					ttftMs,
					durationMs,
				});
				return;
			}
			// The reason a CLI gives for stopping is what it prints last.
			const said = combined.slice(-500) || 'it printed nothing';
			const msg = code === 0 ? `Ended without an answer: ${said}` : `Exit ${code}: ${said}`;
			const classified = classifyProviderError(cfg.harness, null, combined);
			const isRateLimit =
				classified.category === 'rate_limit' || classified.category === 'gateway_quota_exhausted';
			const isLockout = classified.category === 'tos_or_auth_lockout';
			hubStore.recordFailure(agentId, msg, {
				...breakerOpts,
				immediateTrip: classified.immediateTrip,
				cooldownMs: classified.immediateTrip ? classified.recommendedCooldownMs : undefined,
			});
			if (isLockout) {
				hubStore.appendEvent({
					traceId: req.traceId,
					taskId: req.taskId ?? null,
					contextId: req.contextId,
					harness: cfg.harness,
					agentId,
					eventType: 'tos.lockout',
					severity: 'error',
					message: classified.reason,
					metadata: { exitCode: code, cooldownMs: classified.recommendedCooldownMs },
				});
			}
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				status: isRateLimit ? 'rate_limited' : 'error',
				ttftMs,
				durationMs,
				error: msg,
			});
			onProgress?.({
				phase: 'agent_failed',
				agent: agentId,
				rateLimited: isRateLimit || isLockout,
				error: msg,
				message: isLockout
					? `ToS/Auth lockout for "${agentId}" (${Math.round(classified.recommendedCooldownMs / 60_000)}m cooldown) — switching to fallback.`
					: `Agent "${agentId}" failed: ${msg.slice(0, 140)}`,
			});
			finish({
				ok: false,
				text: msg,
				rawStdout: out,
				rawStderr: err,
				...(code === null ? {} : { exitCode: code }),
			});
		});
	});
	box?.close();
	if (
		session.start === 'move'
		&& !result.ok
		&& cfg.sessionMissingText
		&& result.rawStderr?.includes(cfg.sessionMissingText)
	) {
		return runCliAgent(agentId, cfg, req, cfgDoc, hubStore, hooks, true);
	}
	return result;
}

export async function runCliInVm(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	cfgDoc: HubConfig,
	hubStore: HubStore,
	hooks: ExecutionHooks,
): Promise<ExecutionResult> {
	const readOnly = Boolean(req.readOnly);
	const candidate =
		req.resolvedCandidate?.backendId === agentId
			? req.resolvedCandidate
			: resolveDirectBackendCandidate(
					cfgDoc,
					agentId,
					req.role || cfgDoc.defaults.defaultRole,
					req.effort,
				);
	if (!candidate) return { ok: false, text: `Unknown agent: ${agentId}` };
	const taskId = req.taskId || req.dagRunId || req.contextId;
	try {
		return await runInVm(
			hubStore,
			{ agentId, cfg, req: { ...req, taskId }, candidate, cfgDoc, readOnly },
			hooks,
		);
	} catch (err) {
		return { ok: false, text: `${agentId} was not started: ${toErrorMessage(err)}` };
	}
}
