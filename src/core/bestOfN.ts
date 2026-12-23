import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { toErrorMessage } from './errors';
import { buildRootTaskEnvelope, stripProvenanceBanners } from './contextFirewall';
import { resolveDirectBackendCandidate } from './dispatchPlanner';
import { countUnifiedDiffLines } from './laneCheck';
import { executeAgent } from './runner';
import {
	applyWorkspacePatch,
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

export interface EvalCommandStep {
	bin: string;
	args: string[];
}

export interface MetricMatcher {
	readonly source: string;
	readonly anchorStart: boolean;
	readonly anchorEnd: boolean;
	readonly prefix: string;
	readonly suffix: string;
	readonly allowDecimal: boolean;
	readonly allowSign: boolean;
}

export interface BestOfNValidationResult {
	ok: true;
	n: number;
	evalCmd: string;
	evalSteps: EvalCommandStep[];
	evalTimeoutMs: number;
	metricRegex: MetricMatcher | null;
}

export interface BestOfNValidationError {
	ok: false;
	code: 'invalid_n' | 'invalid_eval_cmd' | 'invalid_metric_regex' | 'invalid_timeout';
	message: string;
}

const MAX_EVAL_CHAIN_STEPS = 6;
const MAX_EVAL_ARGS_PER_STEP = 64;

/**
 * Explicit allowlist of non-shell executables permitted for sandboxed Best-of-N `--eval` commands.
 * Values are constant literals so `spawnSync(..., { shell: false })` never receives a user-controlled binary or `sh -c`.
 */
const ALLOWED_EVAL_EXECUTABLES: ReadonlyMap<string, string> = new Map([
	['npm', 'npm'],
	['pnpm', 'pnpm'],
	['yarn', 'yarn'],
	['bun', 'bun'],
	['node', 'node'],
	['npx', 'npx'],
	['tsx', 'tsx'],
	['vitest', 'vitest'],
	['jest', 'jest'],
	['mocha', 'mocha'],
	['pytest', 'pytest'],
	['python', 'python'],
	['python3', 'python3'],
	['uv', 'uv'],
	['go', 'go'],
	['cargo', 'cargo'],
	['make', 'make'],
	['just', 'just'],
	['mise', 'mise'],
	['true', 'true'],
	['false', 'false'],
	['echo', 'echo'],
]);

const FORBIDDEN_UNQUOTED_SHELL_CHARS = new Set([';', '|', '`', '$', '>', '<', '(', ')', '{', '}']);

/**
 * Parses a deterministic `--eval` command string into sequential direct-argv steps (supporting `&&` chaining)
 * without invoking a shell (`sh -c`). Rejects shell operators, subshells, redirections, and unlisted binaries.
 */
export function parseEvalCommand(
	raw: string,
): { ok: true; steps: EvalCommandStep[] } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (!trimmed) {
		return { ok: false, error: 'Command must not be empty.' };
	}
	if (/[\0\r\n]/.test(trimmed)) {
		return { ok: false, error: 'Control characters and newlines are not permitted in --eval.' };
	}

	const rawSteps: string[][] = [];
	let currentTokens: string[] = [];
	let current = '';
	let hasToken = false;
	let quote: "'" | '"' | null = null;

	const pushToken = () => {
		if (hasToken) {
			currentTokens.push(current);
			current = '';
			hasToken = false;
		}
	};

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i]!;
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === '\\' && i + 1 < trimmed.length) {
				i += 1;
				current += trimmed[i]!;
			} else if (ch === '$' || ch === '`') {
				return { ok: false, error: 'Shell expansion syntax ($ or `) is not permitted in --eval.' };
			} else {
				current += ch;
			}
			continue;
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			continue;
		}
		if (ch === '\\' && i + 1 < trimmed.length) {
			i += 1;
			current += trimmed[i]!;
			hasToken = true;
			continue;
		}
		if (ch === '&') {
			if (trimmed[i + 1] === '&') {
				pushToken();
				if (currentTokens.length === 0) {
					return { ok: false, error: 'Empty command segment before "&&".' };
				}
				rawSteps.push(currentTokens);
				currentTokens = [];
				i += 1;
				continue;
			}
			return { ok: false, error: 'Background operator "&" is not permitted in --eval.' };
		}
		if (FORBIDDEN_UNQUOTED_SHELL_CHARS.has(ch)) {
			return {
				ok: false,
				error: `Shell metacharacter "${ch}" is not permitted in --eval.`,
			};
		}
		if (/\s/.test(ch)) {
			pushToken();
			continue;
		}
		current += ch;
		hasToken = true;
	}

	if (quote !== null) {
		return { ok: false, error: `Unclosed ${quote} quote in --eval.` };
	}
	pushToken();
	if (currentTokens.length === 0) {
		return { ok: false, error: 'Trailing "&&" without a following command.' };
	}
	rawSteps.push(currentTokens);

	if (rawSteps.length > MAX_EVAL_CHAIN_STEPS) {
		return {
			ok: false,
			error: `Too many chained --eval steps (max ${MAX_EVAL_CHAIN_STEPS}).`,
		};
	}

	const steps: EvalCommandStep[] = [];
	for (const tokens of rawSteps) {
		const rawBin = tokens[0]!;
		const bin = ALLOWED_EVAL_EXECUTABLES.get(rawBin);
		if (!bin) {
			return {
				ok: false,
				error: `Unsupported --eval executable "${rawBin}". Use a standard toolchain command (${Array.from(ALLOWED_EVAL_EXECUTABLES.keys()).join(', ')}).`,
			};
		}
		const args = tokens.slice(1);
		if (args.length > MAX_EVAL_ARGS_PER_STEP) {
			return {
				ok: false,
				error: `Too many arguments for "${bin}" (max ${MAX_EVAL_ARGS_PER_STEP}).`,
			};
		}
		steps.push({ bin, args });
	}

	return { ok: true, steps };
}

const NESTED_QUANTIFIER_RE = /(?:\([^)]*[+*][^)]*\)[+*?{]|([+*?])\1|\}\s*[+*?])/;

const SAFE_NUMERIC_CAPTURES: ReadonlyMap<string, { allowDecimal: boolean; allowSign: boolean }> =
	new Map([
		['([0-9]+)', { allowDecimal: false, allowSign: false }],
		['(\\d+)', { allowDecimal: false, allowSign: false }],
		['([0-9.]+)', { allowDecimal: true, allowSign: false }],
		['([0-9]+(?:\\.[0-9]+)?)', { allowDecimal: true, allowSign: false }],
		['(\\d+(?:\\.\\d+)?)', { allowDecimal: true, allowSign: false }],
		['([+-]?[0-9]+)', { allowDecimal: false, allowSign: true }],
		['(-?[0-9]+)', { allowDecimal: false, allowSign: true }],
		['([+-]?\\d+)', { allowDecimal: false, allowSign: true }],
		['([+-]?[0-9.]+)', { allowDecimal: true, allowSign: true }],
		['(-?[0-9.]+)', { allowDecimal: true, allowSign: true }],
		['([0-9.-]+)', { allowDecimal: true, allowSign: true }],
		['([+-]?\\d+(?:\\.\\d+)?)', { allowDecimal: true, allowSign: true }],
	]);

function unescapeLiteralSegment(seg: string): { ok: true; value: string } | { ok: false } {
	let out = '';
	for (let i = 0; i < seg.length; i++) {
		const ch = seg[i]!;
		if (ch === '\\') {
			if (i + 1 >= seg.length) return { ok: false };
			const next = seg[i + 1]!;
			if (next === 't') {
				out += '\t';
			} else if (next === 's') {
				out += ' ';
			} else if (/[.*+?^${}()|[\]\\:=/-]/.test(next)) {
				out += next;
			} else {
				return { ok: false };
			}
			i += 1;
			continue;
		}
		if (/[.*+?^${}()|[\]]/.test(ch)) {
			return { ok: false };
		}
		out += ch;
	}
	return { ok: true, value: out };
}

/**
 * Compiles a safe linear-time metric pattern (e.g. `score=([0-9.]+)`) without calling `new RegExp`
 * on user input, preventing ReDoS and regex-injection vulnerabilities.
 */
export function compileMetricMatcher(
	raw: string,
): { ok: true; matcher: MetricMatcher } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (trimmed.length > 120) {
		return { ok: false, error: 'metricRegex must not exceed 120 characters.' };
	}
	if (NESTED_QUANTIFIER_RE.test(trimmed)) {
		return { ok: false, error: 'metricRegex rejected due to ReDoS risk (nested quantifiers).' };
	}

	let body = trimmed;
	let anchorStart = false;
	let anchorEnd = false;
	if (body.startsWith('^')) {
		anchorStart = true;
		body = body.slice(1);
	}
	if (body.endsWith('$') && !body.endsWith('\\$')) {
		anchorEnd = true;
		body = body.slice(0, -1);
	}

	let matchedCapture: string | null = null;
	let captureIndex = -1;
	let captureSpec: { allowDecimal: boolean; allowSign: boolean } | null = null;
	for (const [token, spec] of SAFE_NUMERIC_CAPTURES) {
		const idx = body.indexOf(token);
		if (idx !== -1) {
			matchedCapture = token;
			captureIndex = idx;
			captureSpec = spec;
			break;
		}
	}
	if (!matchedCapture || !captureSpec) {
		return {
			ok: false,
			error:
				'metricRegex must contain a simple numeric capture group such as ([0-9.]+), ([0-9]+), or ([+-]?[0-9.]+).',
		};
	}

	const rawPrefix = body.slice(0, captureIndex);
	const rawSuffix = body.slice(captureIndex + matchedCapture.length);
	const prefixRes = unescapeLiteralSegment(rawPrefix);
	const suffixRes = unescapeLiteralSegment(rawSuffix);
	if (!prefixRes.ok || !suffixRes.ok) {
		return {
			ok: false,
			error: 'metricRegex prefix/suffix may only contain literal characters and simple escapes.',
		};
	}

	return {
		ok: true,
		matcher: {
			source: trimmed,
			anchorStart,
			anchorEnd,
			prefix: prefixRes.value,
			suffix: suffixRes.value,
			allowDecimal: captureSpec.allowDecimal,
			allowSign: captureSpec.allowSign,
		},
	};
}

/**
 * Deterministic guard for Pattern 3 Best-of-N: parses and allowlists `evalCmd` without a shell,
 * enforces `2 <= N <= 5` (or `<= 20` with `allowLarge`), bounds timeout, and compiles `metricRegex`
 * into a linear-time matcher.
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

	let evalSteps: EvalCommandStep[] = [];
	if (opts.syntaxCheck) {
		const chk = opts.syntaxCheck(evalCmd);
		if (!chk.ok) {
			return {
				ok: false,
				code: 'invalid_eval_cmd',
				message: `Invalid --eval command syntax: ${chk.error ?? 'syntax error'}`,
			};
		}
		const parsed = parseEvalCommand(evalCmd);
		if (parsed.ok) {
			evalSteps = parsed.steps;
		}
	} else {
		const parsed = parseEvalCommand(evalCmd);
		if (!parsed.ok) {
			return {
				ok: false,
				code: 'invalid_eval_cmd',
				message: `Invalid --eval command: ${parsed.error}`,
			};
		}
		evalSteps = parsed.steps;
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

	let compiledMetric: MetricMatcher | null = null;
	if (input.metricRegex !== undefined && input.metricRegex.trim() !== '') {
		const metricRes = compileMetricMatcher(input.metricRegex);
		if (!metricRes.ok) {
			return {
				ok: false,
				code: 'invalid_metric_regex',
				message: metricRes.error,
			};
		}
		compiledMetric = metricRes.matcher;
	}

	return {
		ok: true,
		n,
		evalCmd,
		evalSteps,
		evalTimeoutMs,
		metricRegex: compiledMetric,
	};
}

function scanNumericPrefix(
	line: string,
	startIdx: number,
	allowDecimal: boolean,
	allowSign: boolean,
): { endIdx: number; value: number } | null {
	let i = startIdx;
	if (allowSign && i < line.length && (line[i] === '+' || line[i] === '-')) {
		i += 1;
	}
	let digits = 0;
	let sawDot = false;
	while (i < line.length) {
		const code = line.charCodeAt(i);
		if (code >= 48 && code <= 57) {
			digits += 1;
			i += 1;
		} else if (allowDecimal && !sawDot && line[i] === '.') {
			sawDot = true;
			i += 1;
		} else {
			break;
		}
	}
	if (digits === 0) return null;
	const val = Number(line.slice(startIdx, i));
	return Number.isFinite(val) ? { endIdx: i, value: val } : null;
}

export function extractMetricFromOutput(
	output: string,
	matcher: MetricMatcher | RegExp | null,
): number | null {
	if (!matcher) return null;
	const tail = output.length > METRIC_TAIL_CHARS ? output.slice(-METRIC_TAIL_CHARS) : output;
	if (matcher instanceof RegExp) {
		const m = matcher.exec(tail);
		if (!m) return null;
		const numStr = (m[1] ?? m[0] ?? '').trim();
		const val = Number(numStr);
		return Number.isFinite(val) ? val : null;
	}

	const lines = tail.split(/\r?\n/);
	for (const line of lines) {
		if (matcher.anchorStart) {
			if (!line.startsWith(matcher.prefix)) continue;
			const num = scanNumericPrefix(
				line,
				matcher.prefix.length,
				matcher.allowDecimal,
				matcher.allowSign,
			);
			if (!num) continue;
			if (!line.startsWith(matcher.suffix, num.endIdx)) continue;
			if (matcher.anchorEnd && num.endIdx + matcher.suffix.length !== line.length) continue;
			return num.value;
		}

		let searchFrom = 0;
		while (searchFrom <= line.length) {
			const idx = matcher.prefix ? line.indexOf(matcher.prefix, searchFrom) : searchFrom;
			if (idx === -1) break;
			const numStart = idx + matcher.prefix.length;
			const num = scanNumericPrefix(line, numStart, matcher.allowDecimal, matcher.allowSign);
			if (num && line.startsWith(matcher.suffix, num.endIdx)) {
				if (!matcher.anchorEnd || num.endIdx + matcher.suffix.length === line.length) {
					return num.value;
				}
			}
			searchFrom = idx + 1;
		}
	}
	return null;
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
	const probe = wrapWithSandbox('true', [], {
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
		const parsed = parseEvalCommand(evalCmd);
		if (!parsed.ok) {
			return {
				passed: false,
				exitCode: 2,
				output: `Invalid --eval command: ${parsed.error}`,
				durationMs: Math.max(1, Date.now() - startedAt),
			};
		}

		const chunks: string[] = [];
		let lastExitCode: number | null = 0;

		for (const step of parsed.steps) {
			const elapsed = Date.now() - startedAt;
			const remainingMs = Math.max(100, timeoutMs - elapsed);
			const wrapped = wrapWithSandbox(step.bin, step.args, {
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
					timeout: remainingMs,
					maxBuffer: MAX_EVAL_BUFFER_BYTES,
					shell: false,
				});
				const stepOut = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
				if (stepOut) chunks.push(stepOut);
				lastExitCode = res.status ?? null;
				if (res.status !== 0) {
					return {
						passed: false,
						exitCode: lastExitCode,
						output: chunks.join('\n'),
						durationMs: Math.max(1, Date.now() - startedAt),
					};
				}
			} finally {
				wrapped.cleanup?.();
			}
		}

		return {
			passed: lastExitCode === 0,
			exitCode: lastExitCode,
			output: chunks.join('\n'),
			durationMs: Math.max(1, Date.now() - startedAt),
		};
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
					isolate: true,
					contextId: `${contextId}-${item.id}`,
					sourceHarness,
					executionOrigin: 'shadow-benchmark',
					resolvedCandidate: resolvedCand ?? undefined,
					allowSimulator: allowSim,
				},
				{
					...deps.hooks,
					// The user knows the whole contest by this id, not its single attempts.
					onRun: (status) => deps.hooks?.onRun?.({ ...status, taskId }),
				},
				hubStore,
			);
		}

		let collected = { diff: candRes.diff ?? '', changedFiles: candRes.changedFiles ?? [] };
		if (item.ws.mode !== 'virtual') {
			try {
				collected = collectWorkspaceDiff(item.ws);
			} catch (err) {
				candRes = { ...candRes, ok: false, text: toErrorMessage(err) };
			}
		}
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

	const winnerRaw = winner ? (scoredRaw.find((s) => s.score.id === winner.id) ?? null) : null;
	// Without approval the winner is applied here. One that does not apply still waits for the user.
	const applied =
		winnerRaw && rawInput.requireApproval === false
			? applyWorkspacePatch(repoDir, winnerRaw.diff, winnerRaw.item.ws.mode)
			: null;
	const requireApproval = !applied?.ok;

	// Clean up all losing worktrees immediately; keep winner worktree ONLY if staging for review_patch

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
			statusText: `Best-of-${validated.n} winner (${winner.id}) awaiting review_patch approval.${applied ? ` It was not applied: ${applied.message}` : ''}`,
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
		statusText: winner
			? `Best-of-${validated.n} winner (${winner.id}) applied.`
			: 'Best-of-N without winner',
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
