import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { buildRootTaskEnvelope, stripProvenanceBanners } from './contextFirewall';
import { resolveDirectBackendCandidate } from './dispatchPlanner';
import { countUnifiedDiffLines } from './laneCheck';
import { executeAgent } from './runner';
import {
	cleanupWorkspace,
	collectWorkspaceDiff,
	prepareWorkspace,
	wrapWithSandbox,
} from './sandbox';
import type { HubStore } from './store';
import type {
	BestOfNCandidateScore,
	BestOfNResult,
	ExecutionHooks,
	ExecutionResult,
	HarnessId,
	HubConfig,
	PendingPatch,
	RootTaskEnvelope,
	TaskRecord,
	WorkspaceHandle,
} from './types';

export const DEFAULT_BEST_OF_N = 3;
export const MAX_BEST_OF_N = 5;
export const MAX_BEST_OF_N_LARGE = 20;
export const DEFAULT_EVAL_TIMEOUT_MS = 60_000;
export const MAX_EVAL_TIMEOUT_MS = 300_000;
export const MAX_EVAL_BUFFER_BYTES = 1024 * 1024;
export const METRIC_TAIL_CHARS = 65_536;

export const BestOfNInputSchema = z.object({
	prompt: z.string().trim().min(3).max(4000),
	evalCmd: z.string().trim().min(1).max(1000),
	n: z.number().int().min(1).max(100).default(DEFAULT_BEST_OF_N),
	allowLarge: z.boolean().default(false),
	cwd: z.string().optional(),
	role: z.string().trim().min(1).max(64).default('implementer'),
	contextId: z.string().trim().min(1).max(120).optional(),
	sourceHarness: z.string().optional(),
	metricRegex: z.string().max(240).optional(),
	higherIsBetter: z.boolean().default(false),
	evalTimeoutMs: z.number().int().min(100).max(600_000).default(DEFAULT_EVAL_TIMEOUT_MS),
	requireApproval: z.boolean().default(true),
	allowSimulator: z.boolean().optional(),
});

export type BestOfNConfigInput = z.input<typeof BestOfNInputSchema>;

export interface BestOfNValidationResult {
	ok: true;
	n: number;
	evalCmd: string;
	evalTimeoutMs: number;
	metricRegex: RegExp | null;
}

export interface BestOfNValidationError {
	ok: false;
	code: 'invalid_n' | 'invalid_eval_cmd' | 'invalid_metric_regex' | 'invalid_timeout';
	message: string;
}

const NESTED_QUANTIFIER_RE = /(?:\([^)]*[+*][^)]*\)[+*?{]|([+*?])\1|\}\s*[+*?])/;

/**
 * Deterministic guard for Pattern 3 Best-of-N: validates `evalCmd` syntax (`sh -n -c`),
 * enforces `2 <= N <= 5` (or `<= 20` with `allowLarge`), bounds timeout, and guards `metricRegex` against ReDoS.
 */
export function validateBestOfNConfig(
	input: BestOfNConfigInput,
	opts: { syntaxCheck?: (cmd: string) => { ok: boolean; error?: string } } = {},
): BestOfNValidationResult | BestOfNValidationError {
	const n = input.n ?? DEFAULT_BEST_OF_N;
	const allowLarge = input.allowLarge === true;
	const maxAllowed = allowLarge ? MAX_BEST_OF_N_LARGE : MAX_BEST_OF_N;

	if (!Number.isInteger(n) || n < 2 || n > maxAllowed) {
		return {
			ok: false,
			code: 'invalid_n',
			message: allowLarge
				? `Best-of-N requires 2 <= n <= ${MAX_BEST_OF_N_LARGE} with allowLarge=true (received ${n}).`
				: `Best-of-N requires 2 <= n <= ${MAX_BEST_OF_N} without allowLarge=true (received ${n}).`,
		};
	}

	const evalCmd = (input.evalCmd ?? '').trim();
	if (!evalCmd) {
		return {
			ok: false,
			code: 'invalid_eval_cmd',
			message: 'Best-of-N requires a non-empty deterministic --eval command.',
		};
	}

	if (opts.syntaxCheck) {
		const chk = opts.syntaxCheck(evalCmd);
		if (!chk.ok) {
			return {
				ok: false,
				code: 'invalid_eval_cmd',
				message: `Invalid --eval command syntax: ${chk.error ?? 'syntax error'}`,
			};
		}
	} else {
		try {
			execFileSync('sh', ['-n', '-c', evalCmd], {
				encoding: 'utf8',
				timeout: 3000,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return {
				ok: false,
				code: 'invalid_eval_cmd',
				message: `Invalid --eval command syntax (sh -n): ${msg}`,
			};
		}
	}

	const evalTimeoutMs = input.evalTimeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS;
	if (
		!Number.isInteger(evalTimeoutMs)
		|| evalTimeoutMs < 100
		|| evalTimeoutMs > MAX_EVAL_TIMEOUT_MS
	) {
		return {
			ok: false,
			code: 'invalid_timeout',
			message: `evalTimeoutMs must be within [100, ${MAX_EVAL_TIMEOUT_MS}] ms (received ${evalTimeoutMs}).`,
		};
	}

	let compiledMetric: RegExp | null = null;
	if (input.metricRegex !== undefined && input.metricRegex.trim() !== '') {
		const rawRe = input.metricRegex.trim();
		if (rawRe.length > 120) {
			return {
				ok: false,
				code: 'invalid_metric_regex',
				message: 'metricRegex must not exceed 120 characters.',
			};
		}
		if (NESTED_QUANTIFIER_RE.test(rawRe)) {
			return {
				ok: false,
				code: 'invalid_metric_regex',
				message: 'metricRegex rejected due to ReDoS risk (nested quantifiers).',
			};
		}
		try {
			compiledMetric = new RegExp(rawRe, 'm');
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return {
				ok: false,
				code: 'invalid_metric_regex',
				message: `Invalid metricRegex: ${msg}`,
			};
		}
	}

	return {
		ok: true,
		n,
		evalCmd,
		evalTimeoutMs,
		metricRegex: compiledMetric,
	};
}

export function extractMetricFromOutput(output: string, regex: RegExp | null): number | null {
	if (!regex) return null;
	const tail = output.length > METRIC_TAIL_CHARS ? output.slice(-METRIC_TAIL_CHARS) : output;
	const m = regex.exec(tail);
	if (!m) return null;
	const numStr = (m[1] ?? m[0] ?? '').trim();
	const val = Number(numStr);
	return Number.isFinite(val) ? val : null;
}

export function scrubEvalEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(source)) {
		if (v === undefined) continue;
		if (
			k === 'AGENT_HUB_TOKEN'
			|| k === 'AGENT_HUB_RUN_TOKEN'
			|| /(_API_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIAL)$/i.test(k)
		) {
			continue;
		}
		clean[k] = v;
	}
	return clean;
}

export function rankBestOfNCandidates(
	candidates: BestOfNCandidateScore[],
	higherIsBetter = false,
): BestOfNCandidateScore[] {
	const sorted = candidates.toSorted((a, b) => {
		if (a.passed !== b.passed) return a.passed ? -1 : 1;
		if (a.metric !== null && b.metric !== null && a.metric !== b.metric) {
			return higherIsBetter ? b.metric - a.metric : a.metric - b.metric;
		}
		if (a.metric !== null && b.metric === null) return -1;
		if (a.metric === null && b.metric !== null) return 1;
		if (a.diffLines !== b.diffLines) return a.diffLines - b.diffLines;
		if (a.durationMs !== b.durationMs) return a.durationMs - b.durationMs;
		return a.id.localeCompare(b.id);
	});
	return sorted.map((c, idx) => ({ ...c, rank: idx + 1 }));
}

export interface EvalRunOutput {
	passed: boolean;
	exitCode: number | null;
	output: string;
	durationMs: number;
}

export type EvalRunnerFn = (params: {
	workDir: string;
	evalCmd: string;
	timeoutMs: number;
}) => Promise<EvalRunOutput> | EvalRunOutput;

export type CandidateRunnerFn = (params: {
	candidateId: string;
	agentId: string;
	workDir: string;
	prompt: string;
}) => Promise<ExecutionResult>;

function defaultSandboxedEvalRunner(
	cfg: HubConfig,
	hubStore: HubStore,
	baseWorkDir: string,
): { runner: EvalRunnerFn; sandboxAvailable: boolean } {
	const sandboxConfig = hubStore.getSandboxConfig(cfg.defaults.sandboxConfig);
	const probe = wrapWithSandbox('sh', ['-c', 'true'], {
		workDir: baseWorkDir,
		sandbox: sandboxConfig.defaultMode ?? cfg.defaults.sandbox,
		networkPolicy: { mode: 'deny-all' },
		sandboxConfig,
	});
	probe.cleanup?.();
	const sandboxAvailable =
		probe.sandboxUsed !== 'none' || process.env.AGENT_HUB_ALLOW_UNSANDBOXED_EVAL === '1';

	const runner: EvalRunnerFn = ({ workDir, evalCmd, timeoutMs }) => {
		const startedAt = Date.now();
		const wrapped = wrapWithSandbox('sh', ['-c', evalCmd], {
			workDir,
			sandbox: sandboxConfig.defaultMode ?? cfg.defaults.sandbox,
			networkPolicy: { mode: 'deny-all' },
			sandboxConfig,
		});
		try {
			const res = spawnSync(wrapped.cmd, wrapped.args, {
				cwd: workDir,
				env: scrubEvalEnv(),
				encoding: 'utf8',
				timeout: timeoutMs,
				maxBuffer: MAX_EVAL_BUFFER_BYTES,
				shell: false,
			});
			const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
			return {
				passed: res.status === 0,
				exitCode: res.status ?? null,
				output,
				durationMs: Math.max(1, Date.now() - startedAt),
			};
		} finally {
			wrapped.cleanup?.();
		}
	};

	return { runner, sandboxAvailable };
}

export interface RunBestOfNOutput {
	ok: boolean;
	result: BestOfNResult;
	task?: TaskRecord;
	envelope: RootTaskEnvelope;
}

/**
 * Pattern 3 Best-of-N orchestrator: validates `--eval` and `N`, verifies OS sandbox availability,
 * enforces FinOps caps per candidate, evaluates all `N` isolated worktrees deterministically,
 * cleans up losing worktrees, and stages any winner via `review_patch` approval.
 */
export async function runBestOfN(
	hubStore: HubStore,
	cfg: HubConfig,
	rawInput: BestOfNConfigInput,
	deps: {
		hooks?: ExecutionHooks;
		evalRunner?: EvalRunnerFn;
		candidateRunner?: CandidateRunnerFn;
	} = {},
): Promise<RunBestOfNOutput> {
	const taskId = `bon-${randomUUID().slice(0, 8)}`;
	const contextId = rawInput.contextId?.trim() || `ctx-${taskId}`;
	const repoDir = resolve(rawInput.cwd || process.cwd());
	const sourceHarness: HarnessId = (rawInput.sourceHarness as HarnessId | undefined) ?? 'mcp';
	const validated = validateBestOfNConfig(rawInput);

	const makeFailure = (
		summary: string,
		escalationReason?: BestOfNResult['escalationReason'],
	): RunBestOfNOutput => {
		const resObj: BestOfNResult = {
			ok: false,
			taskId,
			evalCmd: rawInput.evalCmd ?? '',
			n: rawInput.n ?? DEFAULT_BEST_OF_N,
			winner: null,
			candidates: [],
			escalationReason,
			summary,
		};
		const task: TaskRecord = {
			id: taskId,
			contextId,
			state: 'failed',
			role: rawInput.role ?? 'implementer',
			sourceHarness,
			handledBy: null,
			outputText: summary,
			diffText: '',
			statusText: summary.slice(0, 180),
			pending: null,
			history: [
				{ messageId: randomUUID(), role: 'user', text: rawInput.prompt },
				{ messageId: randomUUID(), role: 'agent', text: summary },
			],
			updatedAt: new Date().toISOString(),
		};
		hubStore.saveTask(task);
		const envelope = buildRootTaskEnvelope({
			task,
			result: { ok: false, escalationReason, text: summary },
			route: 'durable',
			roleType: 'implementer',
		});
		return { ok: false, result: resObj, task, envelope };
	};

	if (!validated.ok) {
		return makeFailure(validated.message);
	}

	let evalRunner = deps.evalRunner;
	if (!evalRunner) {
		const { runner, sandboxAvailable } = defaultSandboxedEvalRunner(cfg, hubStore, repoDir);
		if (!sandboxAvailable) {
			return makeFailure(
				'eval_sandbox_unavailable: no OS sandbox is available for safe --eval execution (set AGENT_HUB_ALLOW_UNSANDBOXED_EVAL=1 only for trusted local development).',
				'eval_sandbox_unavailable',
			);
		}
		evalRunner = runner;
	}

	const roleName = rawInput.role ?? 'implementer';
	const roleCfg = cfg.roleProfiles[roleName];
	const allowSim =
		rawInput.allowSimulator === true
		|| cfg.defaults.allowSimulator === true
		|| process.env.AGENT_HUB_ALLOW_SIMULATOR === '1';

	const pool = (roleCfg?.backends ?? Object.keys(cfg.backends)).filter((id) => {
		const b = cfg.backends[id];
		if (!b) return false;
		if (b.type === 'simulator' && !allowSim) return false;
		return true;
	});

	if (pool.length === 0 && !deps.candidateRunner) {
		return makeFailure(
			`no_valid_model_available: no enabled backend for Best-of-N role "${roleName}".`,
			'no_valid_model_available',
		);
	}

	const workspaces: Array<{ id: string; agentId: string; ws: WorkspaceHandle }> = [];
	const budgetStatuses = hubStore.getBudgetStatuses(cfg);

	for (let i = 0; i < validated.n; i++) {
		const id = `try-${i + 1}`;
		const agentId = pool.length > 0 ? pool[i % pool.length]! : 'custom-runner';
		const backendCfg = cfg.backends[agentId];
		if (backendCfg && (backendCfg.estimatedCostPerCallUsd ?? 0) > 0) {
			const hBudget = budgetStatuses.find((b) => b.harness === backendCfg.harness);
			if (hBudget?.alarmState === 'hard-cap') {
				for (const item of workspaces) cleanupWorkspace(item.ws);
				return makeFailure(
					`FinOps budget hard cap reached for ${backendCfg.harness} during Best-of-N (${i}/${validated.n}).`,
					'budget_tos_hard_stop',
				);
			}
		}

		const ws: WorkspaceHandle =
			backendCfg?.type === 'simulator'
				? {
						workDir: `/tmp/agent-hub-ws/${taskId}-${id}`,
						repoDir,
						mode: 'virtual',
						isGit: false,
						baseCommit: null,
					}
				: prepareWorkspace(repoDir, 'worktree');
		workspaces.push({ id, agentId, ws });
	}

	const scoredRaw: Array<{
		item: { id: string; agentId: string; ws: WorkspaceHandle };
		score: BestOfNCandidateScore;
		diff: string;
		changedFiles: string[];
	}> = [];

	for (const item of workspaces) {
		const candStart = Date.now();
		let candRes: ExecutionResult;
		if (deps.candidateRunner) {
			candRes = await deps.candidateRunner({
				candidateId: item.id,
				agentId: item.agentId,
				workDir: item.ws.workDir,
				prompt: `${rawInput.prompt}\n\n[Best-of-N candidate ${item.id}]`,
			});
		} else {
			const resolvedCand = resolveDirectBackendCandidate(cfg, item.agentId, roleName);
			candRes = await executeAgent(
				cfg,
				item.agentId,
				{
					taskId: `${taskId}-${item.id}`,
					role: roleName,
					prompt: `${rawInput.prompt}\n\n[Best-of-N candidate ${item.id}]`,
					cwd: item.ws.workDir,
					contextId: `${contextId}-${item.id}`,
					sourceHarness,
					executionOrigin: 'shadow-benchmark',
					resolvedCandidate: resolvedCand ?? undefined,
					allowSimulator: allowSim,
				},
				deps.hooks ?? {},
				hubStore,
			);
		}

		const collected =
			item.ws.mode === 'virtual'
				? { diff: candRes.diff ?? '', changedFiles: candRes.changedFiles ?? [] }
				: collectWorkspaceDiff(item.ws);
		const diffLines = countUnifiedDiffLines(collected.diff);

		if (!candRes.ok) {
			scoredRaw.push({
				item,
				diff: collected.diff,
				changedFiles: collected.changedFiles,
				score: {
					rank: 0,
					id: item.id,
					agentId: item.agentId,
					workDir: item.ws.workDir,
					passed: false,
					exitCode: candRes.exitCode ?? 1,
					metric: null,
					diffLines,
					durationMs: Date.now() - candStart,
					error: stripProvenanceBanners(candRes.text).slice(0, 200),
				},
			});
			continue;
		}

		const evOut = await evalRunner({
			workDir: item.ws.workDir,
			evalCmd: validated.evalCmd,
			timeoutMs: validated.evalTimeoutMs,
		});
		const metric = extractMetricFromOutput(evOut.output, validated.metricRegex);
		scoredRaw.push({
			item,
			diff: collected.diff,
			changedFiles: collected.changedFiles,
			score: {
				rank: 0,
				id: item.id,
				agentId: item.agentId,
				workDir: item.ws.workDir,
				passed: evOut.passed,
				exitCode: evOut.exitCode,
				metric,
				diffLines,
				durationMs: Math.max(1, Date.now() - candStart),
			},
		});
	}

	const ranked = rankBestOfNCandidates(
		scoredRaw.map((s) => s.score),
		rawInput.higherIsBetter ?? false,
	);
	const winner = ranked.find((c) => c.passed) ?? null;

	// Clean up all losing worktrees immediately; keep winner worktree ONLY if staging for review_patch
	const requireApproval = rawInput.requireApproval !== false;
	const winnerRaw = winner ? (scoredRaw.find((s) => s.score.id === winner.id) ?? null) : null;

	for (const entry of scoredRaw) {
		const keepForReview = Boolean(
			winnerRaw && entry.item.id === winnerRaw.item.id && requireApproval,
		);
		if (!keepForReview) {
			cleanupWorkspace(entry.item.ws);
		}
	}

	const summaryLines = [
		winner
			? `Best-of-${validated.n} winner: ${winner.id} (${winner.agentId}, ${winner.diffLines} diff lines, ${winner.durationMs}ms${winner.metric !== null ? `, metric=${winner.metric}` : ''})`
			: `Best-of-${validated.n}: no candidate passed --eval "${validated.evalCmd}".`,
		...ranked.map(
			(c) =>
				`- #${c.rank} ${c.id} [${c.agentId}]: ${c.passed ? 'PASS' : 'FAIL'} (exit=${c.exitCode}, diffLines=${c.diffLines}, ms=${c.durationMs}${c.metric !== null ? `, metric=${c.metric}` : ''})`,
		),
	];
	const summary = summaryLines.join('\n');

	const finalResult: BestOfNResult = {
		ok: Boolean(winner),
		taskId,
		evalCmd: validated.evalCmd,
		n: validated.n,
		winner,
		candidates: ranked,
		...(winner && requireApproval ? { escalationReason: 'patch_approval' as const } : {}),
		summary,
	};

	if (winner && winnerRaw && requireApproval) {
		const pending: PendingPatch = {
			...winnerRaw.item.ws,
			diff: winnerRaw.diff,
			changedFiles: winnerRaw.changedFiles,
			req: { prompt: rawInput.prompt, contextId, role: roleName },
		};
		const task: TaskRecord = {
			id: taskId,
			contextId,
			state: 'input-required',
			role: roleName,
			sourceHarness,
			handledBy: winner.agentId,
			outputText: summary,
			diffText: winnerRaw.diff,
			statusText: `Best-of-${validated.n} winner (${winner.id}) awaiting review_patch approval.`,
			pending,
			history: [
				{ messageId: randomUUID(), role: 'user', text: rawInput.prompt },
				{ messageId: randomUUID(), role: 'agent', text: summary },
			],
			updatedAt: new Date().toISOString(),
		};
		hubStore.saveTask(task);
		const envelope = buildRootTaskEnvelope({
			task,
			result: {
				ok: true,
				diff: winnerRaw.diff,
				changedFiles: winnerRaw.changedFiles,
				text: summary,
			},
			route: 'durable',
			roleType: roleName,
		});
		return { ok: true, result: finalResult, task, envelope };
	}

	const task: TaskRecord = {
		id: taskId,
		contextId,
		state: winner ? 'completed' : 'failed',
		role: roleName,
		sourceHarness,
		handledBy: winner?.agentId ?? null,
		outputText: summary,
		diffText: winnerRaw?.diff ?? '',
		statusText: winner ? `Best-of-${validated.n} completed` : 'Best-of-N without winner',
		pending: null,
		history: [
			{ messageId: randomUUID(), role: 'user', text: rawInput.prompt },
			{ messageId: randomUUID(), role: 'agent', text: summary },
		],
		updatedAt: new Date().toISOString(),
	};
	hubStore.saveTask(task);
	const envelope = buildRootTaskEnvelope({
		task,
		result: winner
			? {
					ok: true,
					changedFiles: winnerRaw?.changedFiles ?? [],
					text: summary,
				}
			: {
					ok: false,
					changedFiles: winnerRaw?.changedFiles ?? [],
					text: summary,
				},
		route: 'durable',
		roleType: roleName,
	});
	return { ok: Boolean(winner), result: finalResult, task, envelope };
}
