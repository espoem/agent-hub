import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDefu } from 'defu';
import which from 'which';
import { toErrorMessage } from './errors';
import { listHarnessConfigs } from './harnesses';
import { confinePath } from './sandbox';
import { assertSafeLocalLlmUrl } from './security';
import type { HubConfig, MemoryEntry } from './types';

// Keep incoming arrays as-is (do not concatenate CLI args arrays on repeated syncs)
const mergeConfigJson = createDefu((obj, key, value) => {
	if (Array.isArray(obj[key]) && Array.isArray(value)) {
		return true;
	}
});

// --- Automated Config Sync for 6+ Harnesses ---

export interface HarnessSyncPlanItem {
	harnessId: string;
	name: string;
	targetFile: string;
	status: 'create' | 'update' | 'unchanged';
	content: string;
}

const HARNESS_TARGET_FILES: Record<string, string> = {
	'claude-code': '.mcp.json',
	antigravity: '.agents/mcp_config.json',
	opencode: 'opencode.json',
	pi: '.pi/mcp.json',
	copilot: '.vscode/mcp.json',
	amp: '.amp/settings.json',
	codex: '.codex/mcp.json',
	acp: '.zed/agent-hub-acp.json',
};

const LEGACY_STDIO_KEYS = new Set(['agent-hub-stdio', 'agent-hub-local', 'agent-hub']);

function pruneLegacyStdioEntries(obj: Record<string, unknown>): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...obj };
	for (const containerKey of ['mcpServers', 'mcp', 'servers']) {
		const section = copy[containerKey];
		if (section && typeof section === 'object' && !Array.isArray(section)) {
			const cleaned: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(section as Record<string, unknown>)) {
				if (LEGACY_STDIO_KEYS.has(k)) continue;
				cleaned[k] = v;
			}
			copy[containerKey] = cleaned;
		}
	}
	return copy;
}

export function buildHarnessSyncPlan(
	publicUrl: string,
	cliEntryPath: string,
	repoRoot: string = process.cwd(),
): HarnessSyncPlanItem[] {
	const configs = listHarnessConfigs(publicUrl, cliEntryPath);
	return configs.map((h) => {
		const relTarget = HARNESS_TARGET_FILES[h.id] || `.agent-hub/${h.id}.json`;
		const absTarget = confinePath(join(repoRoot, relTarget), repoRoot);
		let finalContent = h.snippet.trim();
		let status: HarnessSyncPlanItem['status'] = 'create';

		if (existsSync(absTarget)) {
			const currentRaw = readFileSync(absTarget, 'utf8').trim();
			try {
				const existingParsed: unknown = JSON.parse(currentRaw);
				const incomingParsed: unknown = JSON.parse(finalContent);
				if (
					existingParsed
					&& typeof existingParsed === 'object'
					&& !Array.isArray(existingParsed)
					&& incomingParsed
					&& typeof incomingParsed === 'object'
					&& !Array.isArray(incomingParsed)
				) {
					// Prune legacy duplicate agent-hub-stdio/agent-hub-local entries while preserving user MCP servers
					const prunedExisting = pruneLegacyStdioEntries(existingParsed as Record<string, unknown>);
					// defu gives priority to incoming keys while recursively preserving existing keys & blocking prototype pollution
					const merged = mergeConfigJson(incomingParsed as Record<string, unknown>, prunedExisting);
					finalContent = JSON.stringify(merged, null, 2);
					const normalizedExisting = JSON.stringify(existingParsed, null, 2);
					status = normalizedExisting === finalContent ? 'unchanged' : 'update';
				} else {
					status = currentRaw === finalContent ? 'unchanged' : 'update';
				}
			} catch {
				status = currentRaw === finalContent ? 'unchanged' : 'update';
			}
		}

		return {
			harnessId: h.id,
			name: h.name,
			targetFile: relTarget,
			status,
			content: finalContent,
		};
	});
}

export function applyHarnessSync(
	publicUrl: string,
	cliEntryPath: string,
	repoRoot: string = process.cwd(),
	selectedHarnessIds?: string[],
): { written: string[]; unchanged: string[]; plan: HarnessSyncPlanItem[] } {
	const plan = buildHarnessSyncPlan(publicUrl, cliEntryPath, repoRoot).filter(
		(item) => !selectedHarnessIds?.length || selectedHarnessIds.includes(item.harnessId),
	);
	const written: string[] = [];
	const unchanged: string[] = [];

	for (const item of plan) {
		if (item.status === 'unchanged') {
			unchanged.push(item.targetFile);
			continue;
		}
		const absTarget = confinePath(join(repoRoot, item.targetFile), repoRoot);
		mkdirSync(dirname(absTarget), { recursive: true });
		writeFileSync(absTarget, `${item.content.trim()}\n`, 'utf8');
		written.push(item.targetFile);
	}
	return { written, unchanged, plan };
}

// --- Canonical Project Instructions Sync (AGENTS.md / CLAUDE.md / copilot-instructions) ---

export interface InstructionTarget {
	id: 'agents-md' | 'claude-md' | 'copilot-md' | 'opencode-md';
	label: string;
	targetFile: string;
	harness: string;
	content: string;
	status: 'create' | 'update' | 'unchanged';
}

function formatMemorySectionList(items: MemoryEntry[], emptyText: string): string {
	return items.length > 0
		? items.map((m) => `- **${m.title}** _(${m.sourceHarness})_: ${m.content}`).join('\n')
		: `- ${emptyText}`;
}

export function buildProjectInstructions(
	memories: MemoryEntry[],
	cfg: HubConfig,
	repoRoot: string = process.cwd(),
): InstructionTarget[] {
	const canonicalMemories = memories.filter(
		(m) => m.pinned || m.scope === 'project' || m.scope === 'global',
	);
	const constraints = canonicalMemories.filter((m) => m.kind === 'constraint');
	const decisions = canonicalMemories.filter((m) => m.kind === 'decision');
	const patterns = canonicalMemories.filter((m) => m.kind === 'code_pattern' || m.kind === 'fact');

	const roleLines = Object.entries(cfg.roleProfiles).map(([roleId, rc]) => {
		const chain = (rc.backends ?? rc.members ?? []).join(' -> ');
		return `- \`${roleId}\` (${rc.strategy}${rc.isolate ? ', git worktree + INPUT_REQUIRED' : ''}): ${chain}`;
	});

	const body = [
		'<!-- Generated from Agent Hub Unified Memory -->',
		'',
		'## Architectural Constraints & Rules',
		formatMemorySectionList(constraints, 'No explicit constraints recorded yet.'),
		'',
		'## Key Project Decisions',
		formatMemorySectionList(decisions, 'No architectural decisions recorded yet.'),
		'',
		'## Verified Patterns & Facts',
		formatMemorySectionList(patterns.slice(0, 8), 'No entries yet.'),
		'',
		'## Agent Hub Roles & Fallback Chains',
		...roleLines,
		'',
		'## Cross-Harness Handoff Protocol',
		'- When reaching 85% quota or switching harnesses, call the `session_handoff` or `memory_write` MCP tool.',
		'- All code writes by the `implementer` role must go through an isolated `git worktree` and human approval (`review_patch`).',
		'',
		'## ToS Compliance Rules (Account Protection & Supported Interfaces)',
		'- Never extract or proxy OAuth tokens from consumer subscriptions (Claude Pro/Max, Antigravity, Copilot, OpenCode Go), and never use Antigravity as a raw model proxy for external agent loops.',
		'- User-initiated coordination across distinct official CLI binaries (including unmodified `agy -p` as a subagent per updated Clause 6) runs with at most 1 concurrent call per vendor via a FIFO queue; route unattended cron jobs and git hooks to API keys or `local-llm`.',
		'- For Google Antigravity, prefer the default agent with `AGENTS.md` / `SKILL.md` (the `--agent` flag since v1.5.17 consumes ~4x quota); on 401/403 errors, respect the 30m protective lockout and do not pass `force=true`.',
	].join('\n');

	const specs: Array<{
		id: InstructionTarget['id'];
		label: string;
		targetFile: string;
		harness: string;
		header: string;
	}> = [
		{
			id: 'agents-md',
			label: 'AGENTS.md (OpenCode / Pi / Antigravity / Universal)',
			targetFile: 'AGENTS.md',
			harness: 'opencode / pi / antigravity',
			header: '# AGENTS.md — Canonical Project Instructions (Agent Hub)\n',
		},
		{
			id: 'claude-md',
			label: 'CLAUDE.md (Claude Code)',
			targetFile: 'CLAUDE.md',
			harness: 'claude-code',
			header: '# CLAUDE.md — Claude Code Instructions (Agent Hub)\n',
		},
		{
			id: 'copilot-md',
			label: '.github/copilot-instructions.md (GitHub Copilot)',
			targetFile: '.github/copilot-instructions.md',
			harness: 'copilot',
			header: '# GitHub Copilot Instructions (Agent Hub)\n',
		},
		{
			id: 'opencode-md',
			label: '.opencode/instructions.md (OpenCode)',
			targetFile: '.opencode/instructions.md',
			harness: 'opencode',
			header: '# OpenCode Project Instructions (Agent Hub)\n',
		},
	];

	return specs.map((spec) => {
		const content = `${spec.header}\n${body}\n`;
		const absTarget = confinePath(join(repoRoot, spec.targetFile), repoRoot);
		let status: InstructionTarget['status'] = 'create';
		if (existsSync(absTarget)) {
			const prev = readFileSync(absTarget, 'utf8');
			status = prev.trim() === content.trim() ? 'unchanged' : 'update';
		}
		return {
			id: spec.id,
			label: spec.label,
			targetFile: spec.targetFile,
			harness: spec.harness,
			content,
			status,
		};
	});
}

export function applyProjectInstructionsSync(
	memories: MemoryEntry[],
	cfg: HubConfig,
	repoRoot: string = process.cwd(),
	selectedIds?: string[],
): { written: string[]; unchanged: string[]; targets: InstructionTarget[] } {
	const targets = buildProjectInstructions(memories, cfg, repoRoot).filter(
		(t) => !selectedIds?.length || selectedIds.includes(t.id),
	);
	const written: string[] = [];
	const unchanged: string[] = [];

	for (const t of targets) {
		if (t.status === 'unchanged') {
			unchanged.push(t.targetFile);
			continue;
		}
		const absTarget = confinePath(join(repoRoot, t.targetFile), repoRoot);
		mkdirSync(dirname(absTarget), { recursive: true });
		writeFileSync(absTarget, t.content, 'utf8');
		written.push(t.targetFile);
	}

	return { written, unchanged, targets };
}

// --- Active Health Probe for CLI Binaries, Warm Daemons, Local LLM & HALF-OPEN Breakers ---

export interface HealthProbeItem {
	agentId: string;
	harness: string;
	kind: 'cli' | 'warm-daemon' | 'openrouter' | 'local-llm' | 'simulator';
	status: 'healthy' | 'degraded' | 'unavailable';
	latencyMs: number;
	detail: string;
	breakerRecovered?: boolean;
}

async function pingLocalUrl(
	url: string,
	timeoutMs = 1200,
): Promise<{ ok: boolean; status?: number; error?: string }> {
	try {
		assertSafeLocalLlmUrl(url);
		const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
		return { ok: res.ok, status: res.status };
	} catch (err) {
		return { ok: false, error: toErrorMessage(err) };
	}
}

export async function runActiveHealthProbes(
	cfg: HubConfig,
	breakerStatusOf: (agentId: string) => 'closed' | 'open' | 'half-open',
	onHalfOpenRecovered?: (agentId: string) => void,
): Promise<{ probedAt: string; results: HealthProbeItem[] }> {
	const results: HealthProbeItem[] = [];

	for (const [agentId, a] of Object.entries(cfg.backends)) {
		const t0 = Date.now();
		const brState = breakerStatusOf(agentId);

		if (a.type === 'simulator') {
			results.push({
				agentId,
				harness: a.harness,
				kind: 'simulator',
				status: 'healthy',
				latencyMs: Math.max(1, Date.now() - t0),
				detail: 'Built-in resilient simulation layer ready in Node.js memory.',
			});
			continue;
		}

		if (a.type === 'openrouter') {
			const hasKey = Boolean(process.env.OPENROUTER_API_KEY?.trim());
			results.push({
				agentId,
				harness: a.harness,
				kind: 'openrouter',
				status: hasKey ? 'healthy' : 'degraded',
				latencyMs: Math.max(1, Date.now() - t0),
				detail: hasKey
					? `OPENROUTER_API_KEY configured (${a.models?.length ?? 0} free models in chain).`
					: 'OPENROUTER_API_KEY is not set — automatic fallback will be used during delegation.',
			});
			continue;
		}

		if (a.type === 'local-llm') {
			const base = (
				process.env.LOCAL_LLM_BASE_URL
				|| a.baseUrl
				|| 'http://127.0.0.1:11434/v1'
			).replace(/\/+$/, '');
			const ping = await pingLocalUrl(`${base}/models`, 1200);
			let recovered = false;
			if (ping.ok && brState === 'half-open') {
				onHalfOpenRecovered?.(agentId);
				recovered = true;
			}
			results.push({
				agentId,
				harness: a.harness,
				kind: 'local-llm',
				status: ping.ok ? 'healthy' : 'unavailable',
				latencyMs: Math.max(1, Date.now() - t0),
				detail: ping.ok
					? `Local OpenAI-compatible server responding at ${base}/models (HTTP ${ping.status}).`
					: `Local LLM (${base}) is not running — start Ollama, LM Studio, or llama.cpp server.`,
				breakerRecovered: recovered,
			});
			continue;
		}

		// CLI agent (+ optional warm daemon probe via cross-platform `which` package)
		const binPath = a.cmd ? await which(a.cmd, { nothrow: true }) : null;
		const binFound = Boolean(binPath);
		let warmNote = '';
		if (a.warm?.healthUrl) {
			const warmPing = await pingLocalUrl(a.warm.healthUrl, 900);
			warmNote = warmPing.ok
				? ` | Warm daemon running (${a.warm.healthUrl})`
				: ` | Warm daemon inactive (${a.warm.healthUrl})`;
		}
		let recovered = false;
		if (binFound && brState === 'half-open') {
			onHalfOpenRecovered?.(agentId);
			recovered = true;
		}
		results.push({
			agentId,
			harness: a.harness,
			kind: a.warm ? 'warm-daemon' : 'cli',
			status: binFound ? 'healthy' : 'unavailable',
			latencyMs: Math.max(1, Date.now() - t0),
			detail: binFound
				? `Binary "${a.cmd}" found (${binPath})${warmNote}`
				: `Binary "${a.cmd}" not found in PATH${warmNote} — automatically falling back.`,
			breakerRecovered: recovered,
		});
	}

	return {
		probedAt: new Date().toISOString(),
		results,
	};
}

// --- Reusable Prompt & Workflow Templates Library (MCP Prompts) ---

export interface PromptTemplate {
	id: string;
	title: string;
	category: 'Audit' | 'Migration' | 'Review' | 'Handoff' | 'Refactoring';
	recommendedRole: 'architect' | 'implementer' | 'scout' | 'reviewer';
	description: string;
	arguments: Array<{ name: string; label: string; placeholder: string; required: boolean }>;
	render: (args: Record<string, string>) => string;
}

export const PROMPT_TEMPLATES: PromptTemplate[] = [
	{
		id: 'security-audit',
		title: 'Module Security Audit',
		category: 'Audit',
		recommendedRole: 'reviewer',
		description:
			'Multi-agent security review of inputs, SQL queries, filesystem paths, authentication, and secret handling.',
		arguments: [
			{
				name: 'target_area',
				label: 'Target area / module',
				placeholder: 'src/transports/a2aHttp.ts',
				required: true,
			},
			{
				name: 'threat_focus',
				label: 'Primary threat focus',
				placeholder: 'input validation, SSRF, key leakage',
				required: false,
			},
		],
		render: (args) =>
			[
				`Perform a thorough security audit of: ${args.target_area || 'the entire project'}.`,
				args.threat_focus ? `Focus primarily on: ${args.threat_focus}.` : '',
				'Check: (1) SQL query parameterization, (2) path traversal protection, (3) secret handling and DLP redaction, (4) external URL validation, and (5) authorization on mutating endpoints.',
				'Structure output by severity (Critical / High / Medium) with concrete remediation steps.',
			]
				.filter(Boolean)
				.join('\n'),
	},
	{
		id: 'migration-plan',
		title: 'Architectural Migration Plan',
		category: 'Migration',
		recommendedRole: 'architect',
		description:
			'Phased zero-downtime refactoring or migration plan with defined fallbacks and rollback points.',
		arguments: [
			{
				name: 'from_state',
				label: 'Initial state',
				placeholder: 'single-threaded local storage',
				required: true,
			},
			{
				name: 'to_state',
				label: 'Target state',
				placeholder: 'SQLite WAL + FTS5 + encrypted export',
				required: true,
			},
		],
		render: (args) =>
			[
				`Design a phased migration plan from "${args.from_state || 'current state'}" to "${args.to_state || 'target architecture'}".`,
				'For each phase specify: changed contracts, verification tests (node:test), success criteria, and rollback procedure.',
			].join('\n'),
	},
	{
		id: 'pr-review',
		title: 'Multi-Harness PR & Diff Review',
		category: 'Review',
		recommendedRole: 'reviewer',
		description:
			'Fast diff review focusing on architecture, performance, type safety, and backwards compatibility.',
		arguments: [
			{
				name: 'scope',
				label: 'Change / PR summary',
				placeholder: 'Add FinOps budgets and hash-chain audit',
				required: true,
			},
		],
		render: (args) =>
			[
				`Perform a detailed code review for change: ${args.scope || 'latest patch in repository'}.`,
				'Verify: TypeScript type safety, edge-case bugs, performance impact, and public interface cleanliness.',
				'Split concrete recommendations into Merge Blockers vs. Optional Improvements.',
			].join('\n'),
	},
	{
		id: 'solidjs-refactor',
		title: 'SolidJS 2.x Reactivity Optimization',
		category: 'Refactoring',
		recommendedRole: 'implementer',
		description:
			'Inspect and refactor SolidJS 2.x components (keyed For, Show tracking scope, zero redundant DOM recreation).',
		arguments: [
			{
				name: 'component_path',
				label: 'Component path',
				placeholder: 'src/ui/components/AgentsView.tsx',
				required: true,
			},
		],
		render: (args) =>
			[
				`Review and optimize SolidJS 2.x component "${args.component_path || 'src/ui/App.tsx'}".`,
				'Ensure: proper keyed usage on <For>, no untracked signal reads inside <Show>, accessible native HTML elements, and zero React dependencies.',
			].join('\n'),
	},
	{
		id: 'incident-postmortem',
		title: 'Outage & Fallback Chain Postmortem',
		category: 'Audit',
		recommendedRole: 'scout',
		description:
			'Rapid root-cause investigation of tripped circuit breakers, exhausted quotas, and agents.json tuning recommendations.',
		arguments: [
			{
				name: 'incident_summary',
				label: 'Incident summary',
				placeholder: 'Repeated 429 rate limits on claude-sub during peak load',
				required: true,
			},
		],
		render: (args) =>
			[
				`Analyze the root cause and propose prevention steps for incident: ${args.incident_summary || 'primary quota exhaustion'}.`,
				'Evaluate rolling quota thresholds, 85% pre-handoff threshold, circuit breaker cooldowns, and fallback layer ordering including local LLM.',
			].join('\n'),
	},
];
