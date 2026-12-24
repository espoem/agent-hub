import type { HubStore } from '../store';
import type {
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	ExecutorBackendConfig,
} from '../types';

// --- Built-in Deterministic Simulator Agent (Resilient Fallback Layer) ---

function extractUserPrompt(prompt: string): { userPrompt: string; hasHandoffCapsule: boolean } {
	for (const marker of ['### Current Task', '=== CONTINUING TASK ===']) {
		const idx = prompt.indexOf(marker);
		if (idx !== -1) {
			return {
				userPrompt: prompt.slice(idx + marker.length).trim() || prompt,
				hasHandoffCapsule: true,
			};
		}
	}
	const hasHandoffCapsule =
		prompt.includes('AGENT HUB CROSS-HARNESS HANDOFF CAPSULE')
		|| prompt.includes('COMPACTED HANDOFF CAPSULE');
	return { userPrompt: prompt.trim(), hasHandoffCapsule };
}

function buildSimulatedDiff(prompt: string): { diff: string; changedFiles: string[] } {
	const { userPrompt } = extractUserPrompt(prompt);
	const safeSlug =
		userPrompt
			.normalize('NFD')
			.replace(/[\u0300-\u036f]/g, '')
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-|-$/g, '')
			.slice(0, 28) || 'task-change';
	// Test fixture hook: prompts containing the marker simulate a medium diff
	// (2 files, 40 added lines) so dispatch stop-check paths can be exercised
	// end to end without a real CLI backend.
	if (userPrompt.includes('medium-diff-fixture')) {
		const files = ['src/modules/medium-diff-a.ts', 'src/modules/medium-diff-b.ts'];
		const diff = files
			.map((fp) => {
				const lines = Array.from({ length: 20 }, (_, i) => `+export const fixtureLine${i} = ${i};`);
				return [
					`diff --git a/${fp} b/${fp}`,
					'new file mode 100644',
					'--- /dev/null',
					`+++ b/${fp}`,
					`@@ -0,0 +1,${lines.length} @@`,
					...lines,
				].join('\n');
			})
			.join('\n');
		return { diff, changedFiles: files.map((fp) => `A ${fp}`) };
	}
	const filePath = `src/modules/${safeSlug}.ts`;
	const addedLines = [
		`+// Generated in isolated worktree for task: ${userPrompt.replace(/\s+/g, ' ').slice(0, 72)}`,
		'+export interface CoordinationGuardOptions {',
		'+  maxRetries: number;',
		'+  handoffOnQuota: boolean;',
		'+}',
		'+',
		'+export function evaluateHandoff(used: number, limit: number, opts: CoordinationGuardOptions): boolean {',
		'+  if (limit <= 0) return false;',
		'+  const ratio = used / limit;',
		'+  return opts.handoffOnQuota && ratio >= 0.85;',
		'+}',
	];
	const diff = [
		`diff --git a/${filePath} b/${filePath}`,
		'new file mode 100644',
		`--- /dev/null`,
		`+++ b/${filePath}`,
		`@@ -0,0 +1,${addedLines.length} @@`,
		...addedLines,
	].join('\n');

	return {
		diff,
		changedFiles: [`A ${filePath}`],
	};
}

export async function runSimulatorAgent(
	agentId: string,
	cfg: ExecutorBackendConfig,
	req: ExecutionRequest,
	hubStore: HubStore,
	hooks: ExecutionHooks,
): Promise<ExecutionResult> {
	const { signal, onProgress, onChunk } = hooks;
	const startedAt = Date.now();

	if (signal?.aborted) {
		return { ok: false, canceled: true, text: 'Task canceled before execution.' };
	}

	onProgress?.({
		phase: 'agent_start',
		agent: agentId,
		message: `Starting fallback layer "${agentId}" (${cfg.harness})...`,
	});

	// Short realistic latency so streaming/race tests feel crisp and deterministic
	await new Promise((r) => setTimeout(r, 45));
	if (signal?.aborted) {
		return { ok: false, canceled: true, text: 'Task canceled by client.' };
	}

	const { userPrompt, hasHandoffCapsule } = extractUserPrompt(req.prompt);
	const memories = hubStore.queryMemories({ contextId: req.contextId, limit: 4 });
	const memContextNote =
		memories.length > 0
			? `Used ${memories.length} entries from shared memory (${memories
					.map((m) => m.title)
					.slice(0, 2)
					.join('; ')}).`
			: 'Started in clean context with no prior memory entries.';

	const role = req.role || 'scout';
	let body = '';
	let diff = '';
	let changedFiles: string[] = [];

	if (!req.readOnly) {
		const sim = buildSimulatedDiff(userPrompt);
		diff = sim.diff;
		changedFiles = sim.changedFiles;
		body = [
			`Isolated implementation completed via ${agentId} (harness: ${cfg.harness}).`,
			hasHandoffCapsule
				? 'Context restored from cross-harness handoff capsule without state loss.'
				: null,
			`Task: ${userPrompt}`,
			memContextNote,
			`Prepared unified diff for ${changedFiles.join(', ')}.`,
		]
			.filter(Boolean)
			.join('\n');
	} else if (req.strategy === 'council-synth') {
		body = [
			'Review panel synthesis completed:',
			'1. Consensus: Preserve shared SQLite WAL memory and unified event log across all harnesses.',
			'2. Recommendation: Trigger automatic handoff capsule at 85% rolling quota of the primary agent.',
			'3. Verification: Route all write operations through git worktree + manual patch approval.',
		].join('\n');
	} else if (role === 'architect') {
		body = [
			`Architectural proposal (${agentId}):`,
			`- Task: ${req.prompt}`,
			`- Source harness: ${req.sourceHarness ?? 'ui'} -> unified via context "${req.contextId}".`,
			`- ${memContextNote}`,
			'- Recommended approach: separate pure domain logic into typed modules, verify with node:test, and log every fallback hop.',
		].join('\n');
	} else {
		body = [
			`Quick reconnaissance (${agentId} / ${req.strategy ?? 'fallback'}):`,
			`- Task: ${req.prompt}`,
			`- ${memContextNote}`,
			'- Layer status: all connected harnesses (Claude Code, Antigravity, OpenCode, Pi Agent, GitHub Copilot) share unified context and memory.',
		].join('\n');
	}

	const ttftMs = Date.now() - startedAt;
	onChunk?.(body, { agent: agentId });
	const durationMs = Math.max(Date.now() - startedAt, 1);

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

	return {
		ok: true,
		handledBy: agentId,
		handledHarness: cfg.harness,
		text: body,
		ttftMs,
		durationMs,
		diff,
		changedFiles,
	};
}
