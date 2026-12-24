import { buildApiReasoningPayload } from '../dispatchPlanner';
import { toErrorMessage } from '../errors';
import { DEFAULT_ORCHESTRATION_CONFIG } from '../orchestrationConfig';
import type { HubStore } from '../store';
import { classifyProviderError, getHarnessTosPolicy, parseRetryAfterMs } from '../tosCompliance';
import type {
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	ExecutorBackendConfig,
	HubDefaults,
} from '../types';

// --- OpenRouter Multi-Model SSE Chain ---

async function readOpenRouterSseStream(
	res: Response,
	agentId: string,
	model: string,
	onChunk?: (text: string, meta?: { agent?: string; model?: string }) => void,
	onFirstToken?: () => void,
): Promise<{ content: string; streamError: string | null }> {
	if (!res.body) {
		return { content: '', streamError: 'Empty SSE stream body.' };
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder('utf-8');
	let buffer = '';
	let content = '';
	let streamError: string | null = null;
	let doneSignal = false;

	const handleLine = (rawLine: string) => {
		const line = rawLine.trim();
		if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
		const payload = line.slice(5).trim();
		if (!payload) return;
		if (payload === '[DONE]') {
			doneSignal = true;
			return;
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(payload) as Record<string, unknown>;
		} catch {
			return;
		}
		if (parsed.error) {
			const e = parsed.error as { code?: string; message?: string };
			streamError = `${e.code ?? ''} ${e.message ?? JSON.stringify(parsed.error)}`.trim();
			return;
		}
		const choices = parsed.choices as Array<{
			finish_reason?: string;
			error?: { message?: string };
			delta?: { content?: string };
		}>;
		const choice = choices?.[0];
		if (choice?.finish_reason === 'error') {
			streamError = choice.error?.message || 'OpenRouter finish_reason=error';
			return;
		}
		const delta = choice?.delta?.content;
		if (typeof delta === 'string' && delta.length > 0) {
			onFirstToken?.();
			content += delta;
			onChunk?.(delta, { agent: agentId, model });
		}
	};

	try {
		for (;;) {
			if (doneSignal || streamError) break;
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? '';
			for (const l of lines) {
				handleLine(l);
				if (doneSignal || streamError) break;
			}
		}
		if (!doneSignal && !streamError) {
			buffer += decoder.decode();
			if (buffer.trim()) handleLine(buffer);
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			// closed
		}
	}
	return { content, streamError };
}

export async function runOpenRouterChain(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	defaults: HubDefaults,
	hubStore: HubStore,
	hooks: ExecutionHooks,
): Promise<ExecutionResult> {
	const { signal, onProgress, onChunk } = hooks;
	if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };

	const apiKey = process.env.OPENROUTER_API_KEY;
	if (!apiKey) {
		return {
			ok: false,
			text: 'Missing environment variable OPENROUTER_API_KEY (falling back to next layer).',
		};
	}

	const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
	const models = req.resolvedCandidate?.model
		? [req.resolvedCandidate.model, ...rawModels.filter((m) => m !== req.resolvedCandidate?.model)]
		: rawModels;
	if (models.length === 0) return { ok: false, text: 'OpenRouter has no models configured.' };

	const effectiveForce =
		Boolean(req.force) && getHarnessTosPolicy(cfg.harness).guardrails.allowForceBypassQuota;
	if (!effectiveForce) {
		const quota = hubStore.checkQuota(agentId, cfg.quota);
		if (!quota.allowed) {
			const msg = `OpenRouter quota exhausted (${quota.used}/${quota.max} in ${quota.windowMinutes}m — free-tier protection)`;
			hubStore.appendEvent({
				traceId: req.traceId,
				taskId: req.taskId ?? null,
				contextId: req.contextId,
				harness: cfg.harness,
				agentId,
				eventType: 'quota.exceeded',
				severity: 'warn',
				message: msg,
			});
			onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'quota_exceeded',
				message: msg,
			});
			return { ok: false, skipped: true, text: msg };
		}
		const agentBreaker = hubStore.checkBreaker(agentId);
		if (!agentBreaker.allowed) {
			const msg = `OpenRouter circuit OPEN (${agentBreaker.remainingSec}s remaining; last error: ${agentBreaker.lastError})`;
			onProgress?.({
				phase: 'agent_skip',
				agent: agentId,
				reason: 'circuit_open',
				message: msg,
			});
			return { ok: false, skipped: true, text: msg };
		}
	}

	const timeoutMs = cfg.timeoutMs ?? defaults.timeoutMs;
	const breakerOpts = {
		failureThreshold: cfg.failureThreshold ?? 1,
		baseCooldownMs: cfg.baseCooldownMs ?? defaults.baseCooldownMs,
		maxCooldownMs: cfg.maxCooldownMs ?? defaults.maxCooldownMs,
	};
	const wantStream = typeof onChunk === 'function';
	const session = hubStore.getSession(req.contextId, agentId);
	const trace: string[] = [];
	const refererUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');

	for (let i = 0; i < models.length; i++) {
		const model = models[i];
		if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };

		const breakerKey = `${agentId}::${model}`;
		if (!effectiveForce) {
			const br = hubStore.checkBreaker(breakerKey);
			if (!br.allowed) {
				trace.push(`${model}: skip (OPEN ${br.remainingSec}s)`);
				onProgress?.({
					phase: 'model_skip',
					agent: agentId,
					model,
					message: `Skipping "${model}" (OPEN ${br.remainingSec}s).`,
				});
				continue;
			}
		}

		const startedAt = Date.now();
		let ttftMs: number | null = null;
		onProgress?.({
			phase: 'model_start',
			agent: agentId,
			model,
			message: `Trying "${model}" (${i + 1}/${models.length})...`,
		});

		const messages: Array<{ role: string; content: string }> = [];
		if (cfg.systemPrompt) messages.push({ role: 'system', content: cfg.systemPrompt });
		for (const turn of session.history) {
			messages.push({ role: turn.role, content: turn.content });
		}
		messages.push({ role: 'user', content: req.prompt });

		const signals = [AbortSignal.timeout(timeoutMs)];
		if (signal) signals.push(signal);

		try {
			const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${apiKey}`,
					'Content-Type': 'application/json',
					Accept: wantStream ? 'text/event-stream, application/json' : 'application/json',
					'HTTP-Referer': refererUrl,
					'X-Title': 'local-agent-hub',
				},
				body: JSON.stringify({
					model,
					messages,
					stream: wantStream,
					...(cfg.maxTokens ? { max_tokens: cfg.maxTokens } : {}),
					...buildApiReasoningPayload(
						DEFAULT_ORCHESTRATION_CONFIG,
						model,
						req.resolvedCandidate?.effort ?? req.effort ?? 'medium',
						req.resolvedCandidate?.runtimeEffort ?? req.effort ?? 'medium',
					),
				}),
				signal: AbortSignal.any(signals),
			});

			const ct = res.headers.get('content-type') || '';
			let content = '';
			let errMsg: string | null = null;

			if (wantStream && res.ok && ct.includes('text/event-stream') && res.body) {
				const s = await readOpenRouterSseStream(res, agentId, model, onChunk, () => {
					if (ttftMs === null) ttftMs = Date.now() - startedAt;
				});
				content = s.content.trim();
				errMsg = s.streamError;
			} else {
				const raw = await res.text();
				let data: Record<string, unknown> | null = null;
				try {
					data = JSON.parse(raw) as Record<string, unknown>;
				} catch {
					// invalid JSON
				}
				const embeddedObj = data?.error as { code?: string; message?: string } | undefined;
				const embedded = embeddedObj
					? `${embeddedObj.code ?? ''} ${embeddedObj.message ?? JSON.stringify(embeddedObj)}`.trim()
					: null;
				if (!res.ok || embedded) {
					errMsg = embedded || `HTTP ${res.status}: ${raw.slice(0, 180)}`;
				} else {
					const choices = data?.choices as Array<{ message?: { content?: string } }> | undefined;
					content = choices?.[0]?.message?.content?.trim() ?? '';
					if (content) {
						ttftMs = Date.now() - startedAt;
						onChunk?.(content, { agent: agentId, model });
					}
				}
			}

			const durationMs = Date.now() - startedAt;
			if (errMsg || !content) {
				const finalErr = errMsg || 'Empty model response';
				const classified = classifyProviderError(cfg.harness, res.status, finalErr);
				const retryAfterMs = parseRetryAfterMs(res.headers);
				const effectiveCooldownMs = retryAfterMs ?? classified.recommendedCooldownMs;

				hubStore.recordFailure(breakerKey, finalErr, {
					...breakerOpts,
					immediateTrip: classified.immediateTrip,
					cooldownMs: classified.immediateTrip ? effectiveCooldownMs : undefined,
				});
				hubStore.recordTelemetry({
					taskId: req.taskId ?? null,
					role: req.role ?? null,
					strategy: req.strategy ?? null,
					agentId,
					model,
					status:
						classified.category === 'rate_limit'
						|| classified.category === 'gateway_quota_exhausted'
							? 'rate_limited'
							: 'error',
					ttftMs,
					durationMs,
					error: finalErr,
				});
				trace.push(`${model}: ${finalErr}`);
				onProgress?.({
					phase: 'model_failed',
					agent: agentId,
					model,
					error: finalErr,
					message: `Model "${model}" failed: ${finalErr.slice(0, 120)}`,
				});

				// Do not burn additional daily free-tier calls on gateway quota exhaustion or 401/403 lockout
				if (classified.abortRemainingChain) {
					hubStore.recordFailure(agentId, finalErr, {
						...breakerOpts,
						immediateTrip: true,
						cooldownMs: effectiveCooldownMs,
					});
					hubStore.appendEvent({
						traceId: req.traceId,
						taskId: req.taskId ?? null,
						contextId: req.contextId,
						harness: cfg.harness,
						agentId,
						eventType:
							classified.category === 'tos_or_auth_lockout' ? 'tos.lockout' : 'quota.exceeded',
						severity: classified.category === 'tos_or_auth_lockout' ? 'error' : 'warn',
						message: classified.reason,
						metadata: { status: res.status, model, cooldownMs: effectiveCooldownMs },
					});
					break;
				}
				continue;
			}

			hubStore.recordSuccess(breakerKey);
			// Chain-abort lockouts also trip the agent-level key; clear it on any
			// model success or the agent stays breaker-open despite a working model.
			hubStore.recordSuccess(agentId);
			if (req.contextId) {
				const nextHistory = [
					...session.history,
					{ role: 'user' as const, content: req.prompt, harness: req.sourceHarness },
					{ role: 'assistant' as const, content, harness: cfg.harness, agentId },
				];
				hubStore.saveSession(
					req.contextId,
					agentId,
					{ history: nextHistory, lastHarness: cfg.harness },
					defaults.maxHistoryMessages,
				);
			}
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				model,
				status: 'ok',
				ttftMs,
				durationMs,
			});
			onProgress?.({
				phase: 'agent_succeeded',
				agent: agentId,
				model,
				ttftMs,
				durationMs,
				message: `Model "${model}" completed (${durationMs}ms).`,
			});
			return {
				ok: true,
				handledBy: `${agentId} (${model})`,
				handledHarness: cfg.harness,
				model,
				text: content,
				ttftMs,
				durationMs,
			};
		} catch (err) {
			if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };
			const msg =
				err instanceof Error && err.name === 'TimeoutError'
					? `Timeout after ${Math.round(timeoutMs / 1000)}s`
					: toErrorMessage(err);
			hubStore.recordFailure(breakerKey, msg, { ...breakerOpts, immediateTrip: true });
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				model,
				status: 'error',
				durationMs: Date.now() - startedAt,
				error: msg,
			});
			trace.push(`${model}: ${msg}`);
			onProgress?.({
				phase: 'model_failed',
				agent: agentId,
				model,
				error: msg,
				message: `Model "${model}" failed: ${msg}`,
			});
		}
	}

	const summary = `All OpenRouter models failed [${trace.join(' | ')}]`;
	onProgress?.({ phase: 'agent_failed', agent: agentId, error: summary, message: summary });
	return { ok: false, text: summary };
}
