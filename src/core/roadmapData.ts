import type { CouncilIdea } from './types';

interface RawIdea {
	id: string;
	title: string;
	category: CouncilIdea['category'];
	description: string;
	effort: 'S' | 'M' | 'L';
	councilVotes: CouncilIdea['councilVotes'];
	verdict: string;
}

const RAW_IDEAS: RawIdea[] = [
	{
		id: 'IDEA-01',
		title: 'Automatic Quota Exhaustion Detection and Predictive Pre-Handoff',
		category: 'Routing & Fallback',
		description:
			'At 85% of a rolling window (e.g., Claude Code 5h limit), the hub pre-builds a handoff capsule in unified memory and smoothly redirects the next step to Antigravity, OpenCode, or Pi Agent without interrupting the thread.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 9.6, feasibility: 9.4 },
			security: { importance: 8.2, feasibility: 9.0 },
			dx: { importance: 9.8, feasibility: 9.2 },
			finops: { importance: 9.7, feasibility: 9.5 },
		},
		verdict: 'Highest ROI — immediately eliminates hard outages when working across harnesses.',
	},
	{
		id: 'IDEA-02',
		title: 'Unified Checkpoint & Replay from the Event Log',
		category: 'Handoff & Memory',
		description:
			'Pauses an in-progress task in one harness (e.g., Claude Code), creates an immutable snapshot (memory state + git patch + event cursor), and resumes in another harness (OpenCode / Pi / Copilot) with a single command.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 9.8, feasibility: 8.6 },
			security: { importance: 8.8, feasibility: 8.5 },
			dx: { importance: 9.7, feasibility: 8.4 },
			finops: { importance: 8.7, feasibility: 8.7 },
		},
		verdict: 'Core building block for seamless cross-harness switching in practice.',
	},
	{
		id: 'IDEA-03',
		title: 'FTS5 + Vector Hybrid Search in Unified Memory',
		category: 'Handoff & Memory',
		description:
			'Extends SQLite memory with built-in FTS5 full-text indexes and optional local embeddings (cosine similarity) for accurate retrieval of architectural decisions and code patterns across projects.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 9.2, feasibility: 8.8 },
			security: { importance: 8.4, feasibility: 9.1 },
			dx: { importance: 9.3, feasibility: 8.7 },
			finops: { importance: 8.9, feasibility: 8.6 },
		},
		verdict:
			'SQLite FTS5 ships directly in Node.js 26 with zero external services and sharply improves context quality.',
	},
	{
		id: 'IDEA-04',
		title: 'Interactive MCP App Diff & Approval Widget Inside Chat',
		category: 'MCP & Harnesses',
		description:
			'Full MCP App component (@modelcontextprotocol/ext-apps) rendered directly inside Claude Code / Google Antigravity / Copilot / MCP clients with side-by-side diffs, hunk selection, and Approve / Revise / Reject actions.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 8.9, feasibility: 8.8 },
			security: { importance: 9.3, feasibility: 8.7 },
			dx: { importance: 9.7, feasibility: 8.5 },
			finops: { importance: 7.9, feasibility: 8.6 },
		},
		verdict: 'Dramatically speeds up human-in-the-loop review without leaving the client harness.',
	},
	{
		id: 'IDEA-05',
		title: 'Secret Filter and DLP Guard in Event Log and Memory',
		category: 'Security & Sandbox',
		description:
			'Automatic redaction of API keys, JWTs, private keys, and .env values before writing to the unified event log, shared memory, or injecting handoff context into an external harness.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 8.8, feasibility: 9.4 },
			security: { importance: 9.9, feasibility: 9.3 },
			dx: { importance: 8.1, feasibility: 9.2 },
			finops: { importance: 8.0, feasibility: 9.3 },
		},
		verdict: 'Low effort, critical security win — prevents secret leakage across models.',
	},
	{
		id: 'IDEA-06',
		title: 'Semantic Context Compaction on Handoff',
		category: 'Handoff & Memory',
		description:
			'Before handing off a thread to a model with a smaller context window or tight quota, a fast low-cost agent produces structured summarization (goals, changed files, blockers, open tests).',
		effort: 'S',
		councilVotes: {
			architect: { importance: 8.9, feasibility: 9.1 },
			security: { importance: 7.8, feasibility: 9.0 },
			dx: { importance: 9.1, feasibility: 8.8 },
			finops: { importance: 9.6, feasibility: 9.1 },
		},
		verdict: 'Cuts token consumption during handoffs by 50-70% and preserves expensive quotas.',
	},
	{
		id: 'IDEA-07',
		title: 'Configurable Task-Based Fallback Profiles (Routing Policy DSL)',
		category: 'Routing & Fallback',
		description:
			'Declarative rules such as "if task edits files under auth/ -> require sandbox + approval + review panel; if read-only -> race across low-cost models".',
		effort: 'M',
		councilVotes: {
			architect: { importance: 9.1, feasibility: 8.7 },
			security: { importance: 9.2, feasibility: 8.6 },
			dx: { importance: 8.7, feasibility: 8.5 },
			finops: { importance: 9.0, feasibility: 8.8 },
		},
		verdict: 'Replaces manual role selection with smart repository-level policy.',
	},
	{
		id: 'IDEA-08',
		title: 'Automated Config Generator for 6+ Harnesses (CLI Sync)',
		category: 'MCP & Harnesses',
		description:
			'Running `hub sync-harnesses` generates or safely updates configurations for Claude Code, Google Antigravity, OpenCode, Pi Agent, GitHub Copilot (.vscode/mcp.json), and Zed ACP in one step.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 8.4, feasibility: 9.5 },
			security: { importance: 7.9, feasibility: 9.2 },
			dx: { importance: 9.8, feasibility: 9.6 },
			finops: { importance: 8.1, feasibility: 9.4 },
		},
		verdict: 'Massive onboarding and daily ergonomics win with minimal complexity.',
	},
	{
		id: 'IDEA-09',
		title: 'Automated Verification Gate (Test & Lint Gate) Before Approval',
		category: 'Security & Sandbox',
		description:
			'After an isolated agent finishes in a worktree, the hub runs the configured `test` and `lint` commands; on failure it feeds the error output back to the agent (or fallback agent) before human review.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 9.3, feasibility: 8.5 },
			security: { importance: 8.9, feasibility: 8.6 },
			dx: { importance: 9.2, feasibility: 8.4 },
			finops: { importance: 8.2, feasibility: 8.3 },
		},
		verdict: 'Significantly reduces broken patches submitted for approval.',
	},
	{
		id: 'IDEA-10',
		title: 'Budget Caps and FinOps Alerts (Daily/Weekly Limits per Harness)',
		category: 'Observability & FinOps',
		description:
			'Tracks estimated cost and tokens per role, project, and harness with soft warnings and hard fallback to a free tier (OpenRouter free / local model).',
		effort: 'S',
		councilVotes: {
			architect: { importance: 8.1, feasibility: 9.2 },
			security: { importance: 7.6, feasibility: 9.0 },
			dx: { importance: 8.4, feasibility: 9.1 },
			finops: { importance: 9.8, feasibility: 9.4 },
		},
		verdict: 'Essential when running parallel race and multi-agent review strategies.',
	},
	{
		id: 'IDEA-11',
		title: 'OpenTelemetry (OTLP) Export from the Unified Event Log',
		category: 'Observability & FinOps',
		description:
			'Maps every task, fallback hop, TTFT latency, and MCP tool invocation onto standard OTel traces/spans for Grafana Tempo, Jaeger, or Phoenix.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 8.5, feasibility: 9.1 },
			security: { importance: 8.0, feasibility: 8.9 },
			dx: { importance: 8.2, feasibility: 8.9 },
			finops: { importance: 9.0, feasibility: 9.0 },
		},
		verdict: 'Lightweight bridge over the existing traceId that unlocks enterprise observability.',
	},
	{
		id: 'IDEA-12',
		title: 'Adaptive Fallback Chain Ordering by Live Success Rate and TTFT',
		category: 'Routing & Fallback',
		description:
			'Dynamically scores agents within a tier using rolling success rate, median TTFT, and remaining quota over the last 60 minutes (EWMA score).',
		effort: 'M',
		councilVotes: {
			architect: { importance: 8.8, feasibility: 8.4 },
			security: { importance: 7.5, feasibility: 8.8 },
			dx: { importance: 8.6, feasibility: 8.5 },
			finops: { importance: 9.3, feasibility: 8.6 },
		},
		verdict: 'Cuts response latency during peak traffic without manual edits to agents.json.',
	},
	{
		id: 'IDEA-13',
		title: 'Selective Hunk Application (Hunk-Level Patch Review)',
		category: 'Security & Sandbox',
		description:
			'In both the Web UI and MCP App, lets reviewers approve specific files or individual git hunks from a proposed diff and reject or request revisions for the rest.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 8.3, feasibility: 8.0 },
			security: { importance: 9.1, feasibility: 8.1 },
			dx: { importance: 9.2, feasibility: 7.9 },
			finops: { importance: 7.4, feasibility: 8.2 },
		},
		verdict: 'Major safety improvement for larger multi-file code edits.',
	},
	{
		id: 'IDEA-14',
		title: 'Local LLM Fallback Tier (Ollama / LM Studio / llama.cpp)',
		category: 'Routing & Fallback',
		description:
			'Offline last-resort tier in every role that takes over when internet access drops or cloud quotas are exhausted simultaneously.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 8.4, feasibility: 9.3 },
			security: { importance: 9.0, feasibility: 9.2 },
			dx: { importance: 8.2, feasibility: 9.1 },
			finops: { importance: 8.8, feasibility: 9.3 },
		},
		verdict: 'Simple OpenAI-compatible HTTP integration with 100% local data privacy.',
	},
	{
		id: 'IDEA-15',
		title: 'Conflict Detection Across Parallel Git Worktree Tasks',
		category: 'Security & Sandbox',
		description:
			'Monitors overlapping modified files across concurrent isolated agents and warns early about impending merge conflicts or offers a 3-way merge preview.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 8.9, feasibility: 8.1 },
			security: { importance: 8.4, feasibility: 8.2 },
			dx: { importance: 8.8, feasibility: 8.0 },
			finops: { importance: 7.8, feasibility: 8.3 },
		},
		verdict:
			'Indispensable when running multiple implementer agents concurrently on one repository.',
	},
	{
		id: 'IDEA-16',
		title: 'Project Instructions Sync (AGENTS.md / .agents/ / Copilot / OpenCode)',
		category: 'MCP & Harnesses',
		description:
			'Reads canonical AGENTS.md and .agents/ sources plus hub memory and updates managed blocks in AGENTS.md, .github/copilot-instructions.md, and .opencode/instructions.md non-destructively.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 8.2, feasibility: 9.4 },
			security: { importance: 7.8, feasibility: 9.2 },
			dx: { importance: 9.4, feasibility: 9.5 },
			finops: { importance: 7.6, feasibility: 9.3 },
		},
		verdict: 'Eliminates fragmented instruction files across the repository.',
	},
	{
		id: 'IDEA-17',
		title: 'Hierarchical DAG Orchestrator (Planner -> Parallel Sub-Tasks -> Integrator)',
		category: 'Collaboration & Workflow',
		description:
			'Decomposes complex objectives into a dependency graph (DAG) where each node can run on a distinct role/harness with shared memory and final diff integration.',
		effort: 'L',
		councilVotes: {
			architect: { importance: 9.4, feasibility: 6.8 },
			security: { importance: 8.2, feasibility: 6.7 },
			dx: { importance: 9.0, feasibility: 7.0 },
			finops: { importance: 8.5, feasibility: 6.9 },
		},
		verdict: 'High strategic impact, requiring careful handling of partial failures and rollbacks.',
	},
	{
		id: 'IDEA-18',
		title: 'Memory Lifecycle: TTL, Versioning, and Stale-Fact Detection',
		category: 'Handoff & Memory',
		description:
			'Memory entries bound to specific files or git commits are automatically flagged for revalidation when those files change so agents never rely on stale facts.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 8.7, feasibility: 8.2 },
			security: { importance: 8.1, feasibility: 8.3 },
			dx: { importance: 8.6, feasibility: 8.0 },
			finops: { importance: 8.4, feasibility: 8.2 },
		},
		verdict: 'Prevents gradual degradation of shared memory in long-lived projects.',
	},
	{
		id: 'IDEA-19',
		title: 'OS Sandbox Network Quarantine (Per-Role Domain Allowlist)',
		category: 'Security & Sandbox',
		description:
			'Extends Seatbelt/bwrap sandboxes with outbound network filtering: e.g., `implementer` can reach only localhost/package registries while `scout` stays strictly read-only.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 8.0, feasibility: 7.4 },
			security: { importance: 9.7, feasibility: 7.2 },
			dx: { importance: 7.2, feasibility: 7.1 },
			finops: { importance: 7.3, feasibility: 7.8 },
		},
		verdict: 'Strong defense against prompt-injection exfiltration; requires OS-specific tuning.',
	},
	{
		id: 'IDEA-20',
		title: 'Cryptographically Chained Audit Log (Hash-Chain Tamper Evidence)',
		category: 'Security & Sandbox',
		description:
			'Each row in the `events` table stores the SHA-256 hash of the previous record for verifiable immutability of approved and rejected agent actions.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 7.6, feasibility: 9.4 },
			security: { importance: 9.2, feasibility: 9.5 },
			dx: { importance: 7.0, feasibility: 9.2 },
			finops: { importance: 7.2, feasibility: 9.4 },
		},
		verdict: 'Trivial to implement with `node:crypto` and highly valued in regulated teams.',
	},
	{
		id: 'IDEA-21',
		title: 'Semantic Cache for Read-Only `scout` Role Queries',
		category: 'Observability & FinOps',
		description:
			'Caches read-only exploration answers keyed by the current git tree hash; repeated queries across harnesses return under 10 ms without spending quota.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 7.9, feasibility: 8.9 },
			security: { importance: 7.5, feasibility: 8.8 },
			dx: { importance: 8.5, feasibility: 8.9 },
			finops: { importance: 9.4, feasibility: 9.1 },
		},
		verdict: 'Quick win for speed and quota savings when switching between editors.',
	},
	{
		id: 'IDEA-22',
		title: 'Bidirectional MCP Resource Subscriptions for Live State Sharing',
		category: 'MCP & Harnesses',
		description:
			'Uses MCP `resources/subscribe` notifications so connected harnesses see memory updates, open circuit breakers, and pending patches in real time without polling.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 8.6, feasibility: 8.0 },
			security: { importance: 7.8, feasibility: 8.2 },
			dx: { importance: 8.8, feasibility: 7.8 },
			finops: { importance: 8.1, feasibility: 8.4 },
		},
		verdict: 'Leverages modern MCP Streamable HTTP capabilities and cuts redundant tool calls.',
	},
	{
		id: 'IDEA-23',
		title: 'Active Health Probe for HALF-OPEN Breakers and Warm Daemons',
		category: 'Routing & Fallback',
		description:
			'Lightweight periodic probe checks CLI binary availability, warm daemons (opencode serve), and API endpoints before a live user request hits them.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 8.0, feasibility: 9.1 },
			security: { importance: 7.4, feasibility: 9.0 },
			dx: { importance: 8.3, feasibility: 9.0 },
			finops: { importance: 8.2, feasibility: 8.8 },
		},
		verdict: 'Prevents unnecessary timeout waits on dead daemons.',
	},
	{
		id: 'IDEA-24',
		title: 'Reusable Prompt & Workflow Template Library (MCP Prompts)',
		category: 'Collaboration & Workflow',
		description:
			'Exposes team workflows (e.g., Security Audit, Migration Plan, PR Review) via standard MCP `prompts/list` and `prompts/get` across all connected harnesses.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 7.7, feasibility: 9.3 },
			security: { importance: 7.8, feasibility: 9.1 },
			dx: { importance: 8.9, feasibility: 9.4 },
			finops: { importance: 7.4, feasibility: 9.2 },
		},
		verdict:
			'Unified set of slash-commands shared across Claude Code, Antigravity, OpenCode, and Copilot.',
	},
	{
		id: 'IDEA-25',
		title: 'Benchmark & A/B Evaluation Mode (Shadow Run Across Harnesses)',
		category: 'Observability & FinOps',
		description:
			'Runs the same prompt in parallel across two harnesses in isolated worktrees and compares test outcomes, diff size, TTFT, and reviewer panel scores.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 8.2, feasibility: 7.9 },
			security: { importance: 7.5, feasibility: 8.0 },
			dx: { importance: 8.4, feasibility: 7.8 },
			finops: { importance: 8.6, feasibility: 7.7 },
		},
		verdict: 'Data-driven selection of which harness should be primary for each role.',
	},
	{
		id: 'IDEA-26',
		title: 'Autonomous Background Task Scheduler (Cron & Git Hook Triggers)',
		category: 'Collaboration & Workflow',
		description:
			'Triggers roles (e.g., nightly dependency audit or pre-push review) from local cron schedules or git hooks, recording everything in the unified event log.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 7.8, feasibility: 8.4 },
			security: { importance: 8.0, feasibility: 8.0 },
			dx: { importance: 8.2, feasibility: 8.3 },
			finops: { importance: 7.7, feasibility: 8.2 },
		},
		verdict: 'Turns the hub from a reactive router into a proactive repository assistant.',
	},
	{
		id: 'IDEA-27',
		title: 'Portable Memory Bundle Export and Import (Encrypted Archive)',
		category: 'Handoff & Memory',
		description:
			'Transfers project context and selected memories between work and home machines as an encrypted `.ahub` archive with integrity verification.',
		effort: 'S',
		councilVotes: {
			architect: { importance: 7.5, feasibility: 9.0 },
			security: { importance: 8.5, feasibility: 8.8 },
			dx: { importance: 8.1, feasibility: 8.9 },
			finops: { importance: 7.0, feasibility: 9.1 },
		},
		verdict: 'Simple way to move knowledge across developer workstations without cloud sync.',
	},
	{
		id: 'IDEA-28',
		title: 'Multi-Hub Federation over A2A (Team / Remote Workers)',
		category: 'Collaboration & Workflow',
		description:
			'Allows a local hub to delegate selected roles to a remote hub (such as a GPU build server) over secured A2A HTTP+SSE with mTLS or Bearer authentication.',
		effort: 'L',
		councilVotes: {
			architect: { importance: 8.6, feasibility: 6.5 },
			security: { importance: 8.4, feasibility: 6.2 },
			dx: { importance: 7.9, feasibility: 6.6 },
			finops: { importance: 8.3, feasibility: 6.8 },
		},
		verdict:
			'Powerful for larger teams, introducing distributed complexity and network security needs.',
	},
	{
		id: 'IDEA-29',
		title:
			'Configurable Sandbox Backend (srt, Microsandbox microVM, Docker/Podman, Seatbelt, bwrap)',
		category: 'Security & Sandbox',
		description:
			'Fully configurable isolation with backend selection and auto-preference ordering: Anthropic Sandbox Runtime (srt with network proxy allowlist and srt-settings.json), Microsandbox (msb hardware microVM with Sandboxfile), rootless Docker/Podman, macOS Seatbelt, and Linux bwrap.',
		effort: 'L',
		councilVotes: {
			architect: { importance: 8.8, feasibility: 8.2 },
			security: { importance: 9.6, feasibility: 8.5 },
			dx: { importance: 8.5, feasibility: 8.1 },
			finops: { importance: 7.8, feasibility: 8.0 },
		},
		verdict:
			'Maximum isolation from OS proxy sandboxes (srt) to hardware microVMs (microsandbox) across all OSes.',
	},
	{
		id: 'IDEA-30',
		title: 'Plugin SDK for Custom Harness Adapters and Community Strategies',
		category: 'MCP & Harnesses',
		description:
			'Typed TypeScript `HarnessPlugin` interface loaded from `./plugins/` so new CLI agents, custom stream parsers, or voting strategies can be added without modifying core.',
		effort: 'M',
		councilVotes: {
			architect: { importance: 8.4, feasibility: 7.7 },
			security: { importance: 7.6, feasibility: 7.4 },
			dx: { importance: 8.5, feasibility: 7.9 },
			finops: { importance: 7.5, feasibility: 7.8 },
		},
		verdict: 'Ensures long-term ecosystem extensibility as new AI harnesses emerge.',
	},
];

function avg(nums: number[]): number {
	return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10;
}

export const COUNCIL_MEMBERS = [
	{
		id: 'architect',
		name: 'Systems Architect',
		focus: 'Layering, fallback resilience, and context portability',
	},
	{
		id: 'security',
		name: 'Security Engineer',
		focus: 'Sandboxing, secret protection, auditing, and write controls',
	},
	{
		id: 'dx',
		name: 'DX & Harness Integrator',
		focus: 'Smooth workflows across agy, claude, opencode, pi, copilot, and MCP Apps',
	},
	{
		id: 'finops',
		name: 'FinOps & Performance Analyst',
		focus: 'Quotas, TTFT latency, token efficiency, and Node.js 26 feasibility',
	},
] as const;

export const ROADMAP_IDEAS: CouncilIdea[] = RAW_IDEAS.map((item) => {
	const v = item.councilVotes;
	const importance = avg([
		v.architect.importance,
		v.security.importance,
		v.dx.importance,
		v.finops.importance,
	]);
	const feasibility = avg([
		v.architect.feasibility,
		v.security.feasibility,
		v.dx.feasibility,
		v.finops.feasibility,
	]);
	const compositeScore = Math.round((importance * 0.6 + feasibility * 0.4) * 100) / 100;
	return {
		...item,
		rank: 0,
		importance,
		feasibility,
		compositeScore,
		implemented: item.effort === 'S' || item.effort === 'M' || item.effort === 'L',
	};
})
	.toSorted((a, b) => {
		if (b.compositeScore !== a.compositeScore) return b.compositeScore - a.compositeScore;
		if (b.importance !== a.importance) return b.importance - a.importance;
		return b.feasibility - a.feasibility;
	})
	.map((item, idx) => ({
		...item,
		rank: idx + 1,
	}));
