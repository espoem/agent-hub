import { buildApiReasoningPayload } from '../dispatchPlanner';
import { toErrorMessage } from '../errors';
import { DEFAULT_ORCHESTRATION_CONFIG } from '../orchestrationConfig';
import { assertSafeLocalLlmUrl } from '../security';
import type { HubStore } from '../store';
import type {
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	ExecutorBackendConfig,
	HubDefaults,
} from '../types';

// --- Local LLM Fallback Layer (Ollama / LM Studio / llama.cpp OpenAI-compatible) ---

export async function runLocalLlmAgent(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	defaults: HubDefaults,
	hubStore: HubStore,
	hooks: ExecutionHooks,
): Promise<ExecutionResult> {
	const { signal, onProgress, onChunk } = hooks;
	if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };

	const baseUrlRaw = (
		process.env.LOCAL_LLM_BASE_URL
		|| cfg.baseUrl
		|| 'http://127.0.0.1:11434/v1'
	).replace(/\/+$/, '');
	let safeUrl: URL;
	try {
		safeUrl = assertSafeLocalLlmUrl(`${baseUrlRaw}/chat/completions`);
	} catch (err) {
		return { ok: false, text: toErrorMessage(err) };
	}

	const models =
		Array.isArray(cfg.models) && cfg.models.length > 0 ? cfg.models : ['qwen4-local-14b'];
	const timeoutMs = Math.min(cfg.timeoutMs ?? defaults.timeoutMs, 25_000);
	const breakerOpts = {
		failureThreshold: cfg.failureThreshold ?? 1,
		baseCooldownMs: cfg.baseCooldownMs ?? defaults.baseCooldownMs,
		maxCooldownMs: cfg.maxCooldownMs ?? defaults.maxCooldownMs,
	};

	if (!req.force) {
		const br = hubStore.checkBreaker(agentId);
		if (!br.allowed) {
			return {
				ok: false,
				skipped: true,
				text: `Local LLM circuit OPEN (${br.remainingSec}s remaining).`,
			};
		}
	}

	const session = hubStore.getSession(req.contextId, agentId);
	const model = req.resolvedCandidate?.model || models[0];
	const startedAt = Date.now();

	onProgress?.({
		phase: 'agent_start',
		agent: agentId,
		model,
		message: `Trying local LLM "${model}" (${safeUrl.host})...`,
	});

	const messages: Array<{ role: string; content: string }> = [];
	if (cfg.systemPrompt) messages.push({ role: 'system', content: cfg.systemPrompt });
	for (const turn of session.history.slice(-6)) {
		messages.push({ role: turn.role, content: turn.content });
	}
	messages.push({ role: 'user', content: req.prompt });

	const signals = [AbortSignal.timeout(timeoutMs)];
	if (signal) signals.push(signal);

	try {
		const res = await fetch(safeUrl.toString(), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				model,
				messages,
				stream: false,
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

		const durationMs = Math.max(1, Date.now() - startedAt);
		if (!res.ok) {
			const msg = `Local LLM HTTP ${res.status} at ${safeUrl.host}`;
			hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				model,
				status: 'error',
				durationMs,
				error: msg,
			});
			return { ok: false, text: msg };
		}

		const data = (await res.json()) as {
			choices?: Array<{ message?: { content?: string } }>;
		};
		const content = data.choices?.[0]?.message?.content?.trim() ?? '';
		if (!content) {
			const msg = 'Local LLM returned an empty response.';
			hubStore.recordFailure(agentId, msg, breakerOpts);
			hubStore.recordTelemetry({
				taskId: req.taskId ?? null,
				role: req.role ?? null,
				strategy: req.strategy ?? null,
				agentId,
				model,
				status: 'error',
				durationMs,
				error: msg,
			});
			return { ok: false, text: msg };
		}

		onChunk?.(content, { agent: agentId, model });
		hubStore.recordSuccess(agentId);
		hubStore.recordTelemetry({
			taskId: req.taskId ?? null,
			role: req.role ?? null,
			strategy: req.strategy ?? null,
			agentId,
			model,
			status: 'ok',
			ttftMs: durationMs,
			durationMs,
		});

		onProgress?.({
			phase: 'agent_succeeded',
			agent: agentId,
			model,
			ttftMs: durationMs,
			durationMs,
			message: `Local LLM "${model}" completed (${durationMs}ms).`,
		});

		return {
			ok: true,
			handledBy: `${agentId} (${model})`,
			handledHarness: cfg.harness,
			model,
			text: content,
			ttftMs: durationMs,
			durationMs,
		};
	} catch (err) {
		if (signal?.aborted) return { ok: false, canceled: true, text: 'Task canceled.' };
		const msg = `Local LLM (${safeUrl.host}) unavailable: ${toErrorMessage(err)}`;
		hubStore.recordFailure(agentId, msg, { ...breakerOpts, immediateTrip: true });
		hubStore.recordTelemetry({
			taskId: req.taskId ?? null,
			role: req.role ?? null,
			strategy: req.strategy ?? null,
			agentId,
			model,
			status: 'error',
			durationMs: Math.max(1, Date.now() - startedAt),
			error: msg,
		});
		return { ok: false, text: msg };
	}
}
