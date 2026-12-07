export interface Council5Agent {
	id: 'architect' | 'ux_designer' | 'security' | 'dx_integrator' | 'finops';
	name: string;
	role: string;
	stance: string;
}

export interface Council5Decision {
	id: string;
	topic: string;
	surface: string;
	consensus: string;
	dissentResolved: string;
	ideasCovered: string[];
}

export interface UserStoryItem {
	id: string;
	persona: string;
	ideaIds: string[];
	story: string;
	uiSurface: string;
	acceptanceCriteria: string[];
	councilApproval: string;
}

export const COUNCIL_5_AGENTS: Council5Agent[] = [
	{
		id: 'architect',
		name: 'Systems Architect',
		role: 'Core modularity and data flows',
		stance:
			'Split the 13 small-effort features into 3 clean domain modules (security, finops, sync) without bloating the router.',
	},
	{
		id: 'ux_designer',
		name: 'Product UX Designer',
		role: 'Information architecture and UI clarity',
		stance:
			'Do not add 13 separate tabs; preserve 6 calm sections and place each capability directly at the user decision point.',
	},
	{
		id: 'security',
		name: 'Security Engineer',
		role: 'DLP, cryptography, and SSRF/path-traversal defense',
		stance:
			'Automatic DLP redaction before every SQLite write, AES-256-GCM + scrypt for .ahub bundles, and strict loopback enforcement for local LLMs.',
	},
	{
		id: 'dx_integrator',
		name: 'DX & Harness Integrator',
		role: 'Multi-harness workflows (agy, claude, opencode, pi, copilot)',
		stance:
			'One-step sync for harness configs and canonical AGENTS.md/.agents/ instructions, plus a shared MCP Prompts library without manual copy-paste.',
	},
	{
		id: 'finops',
		name: 'FinOps & Performance Analyst',
		role: 'Quotas, budgets, caching, and OTLP observability',
		stance:
			'Predictive pre-handoff at 85%, hard budget caps with automatic fallback to free/local tiers, and measurable savings in tokens and latency.',
	},
];

export const COUNCIL_5_UI_DECISIONS: Council5Decision[] = [
	{
		id: 'UX-01',
		topic: 'Contextual integration of 13 features without navigation clutter',
		surface: 'Whole app (6 sidebar sections)',
		consensus:
			'All 5 reviewers rejected splitting navigation into 12+ tabs. Each small-effort feature lives inside an existing workspace: Overview (prompt templates, pre-handoff signal, Scout Cache), Agents & Fallbacks (Health Probe, FinOps budgets, Local LLM), Unified Event Log (SHA-256 integrity, DLP metrics, OTLP export), Memory & Handoff (Semantic Compaction, DLP guard, encrypted .ahub bundle), Harnesses & MCP App (CLI Sync, Instructions Sync, MCP Prompts).',
		dissentResolved:
			'FinOps initially requested a dedicated Costs tab; UX Designer and Systems Architect placed budget controls directly alongside the quota and breaker tables in Agents & Fallbacks.',
		ideasCovered: ['IDEA-01', 'IDEA-10', 'IDEA-14', 'IDEA-23', 'IDEA-21'],
	},
	{
		id: 'UX-02',
		topic: 'Security feedback without disruptive pop-ups',
		surface: 'Unified Event Log + Memory & Handoff',
		consensus:
			'DLP redaction runs transparently on the server on every write and reports the count of redacted secrets inline. SHA-256 hash-chain verification is available via a single button in the log header next to OTLP JSON export.',
		dissentResolved:
			'Security Engineer asked to block writes whenever a secret is detected; DX Integrator pushed through automatic redaction with an audit record so active agent runs do not stall.',
		ideasCovered: ['IDEA-05', 'IDEA-20', 'IDEA-11', 'IDEA-27'],
	},
	{
		id: 'UX-03',
		topic: 'Semantic compaction as an opt-out toggle with live savings readout',
		surface: 'Memory & Handoff -> Harness Handoff',
		consensus:
			'The handoff capsule generator provides a Semantic Compaction checkbox (enabled by default) and immediately displays the estimated token difference and percentage saved next to the envelope.',
		dissentResolved:
			'Systems Architect wanted access to the full uncompressed capsule for deep debugging — the toggle lets operators switch between full and compacted envelopes at any time.',
		ideasCovered: ['IDEA-06'],
	},
	{
		id: 'UX-04',
		topic: 'Unified harness and project-instruction sync with safe preview',
		surface: 'Harnesses & MCP App',
		consensus:
			'Before writing files (.mcp.json, opencode.json, .vscode/mcp.json, AGENTS.md, .github/copilot-instructions.md, .opencode/instructions.md), the UI always shows exact status (create / update / unchanged / error) and supports dry-run preview or targeted writes inside the repository.',
		dissentResolved:
			'Security Engineer required strict path confinement to the repository root and default dry-run mode in both UI and CLI (`--sync-harnesses --write`).',
		ideasCovered: ['IDEA-08', 'IDEA-16', 'IDEA-24'],
	},
];

export const COUNCIL_5_USER_STORIES: UserStoryItem[] = [
	{
		id: 'US-01',
		persona: 'Developer switching between Claude Code and Antigravity / OpenCode',
		ideaIds: ['IDEA-01', 'IDEA-06'],
		story:
			'As a developer, I want the hub to warn me at 85% of the primary agent rolling quota and pre-build a semantically compacted handoff capsule so I can continue on a fallback harness without breaking thread continuity and at half the token cost.',
		uiSurface: 'Overview & Dispatch + Memory & Handoff',
		acceptanceCriteria: [
			'When quota usage reaches >= 85%, a predictive pre-handoff event fires in agent metadata and during dispatch.',
			'The compacted handoff capsule visibly displays % saved and estimated tokens.',
			'The receiving agent gets clean context without duplicate boilerplate.',
		],
		councilApproval: 'Approved 5/5 (Arch · UX · Sec · DX · Fin)',
	},
	{
		id: 'US-02',
		persona: 'Security-minded tech lead',
		ideaIds: ['IDEA-05', 'IDEA-20'],
		story:
			'As a tech lead, I want certainty that no API key, JWT, or private key ever lands in shared memory or logs, and that I can cryptographically verify the integrity of the entire audit trail at any time.',
		uiSurface: 'Unified Event Log + Memory & Handoff',
		acceptanceCriteria: [
			'Writing text containing an API key or JWT to memory or logs is automatically redacted before persistence ([REDACTED:...]).',
			'Every new row in the events table stores a SHA-256 hash chained from the previous entry.',
			'The Verify SHA-256 Chain action confirms validity of all rows or highlights tampered sequence numbers.',
		],
		councilApproval: 'Approved 5/5 (Arch · UX · Sec · DX · Fin)',
	},
	{
		id: 'US-03',
		persona: 'Engineer working offline or under a strict budget cap',
		ideaIds: ['IDEA-10', 'IDEA-14', 'IDEA-23'],
		story:
			'As an engineer, I want to configure daily and weekly budget caps per harness, run an active health probe across all CLIs and local LLMs (Ollama / LM Studio), and know that hitting the cap automatically routes tasks to a free or local offline tier.',
		uiSurface: 'Agents & Fallbacks',
		acceptanceCriteria: [
			'Per-harness budgets can be edited and persisted in SQLite with soft warning and hard fallback to free/local tiers.',
			'A one-click active health probe checks binaries, warm daemons, and local LLM endpoints, recovering HALF-OPEN breakers.',
			'The local LLM tier communicates strictly over localhost/loopback OpenAI-compatible endpoints.',
		],
		councilApproval: 'Approved 5/5 (Arch · UX · Sec · DX · Fin)',
	},
	{
		id: 'US-04',
		persona: 'Developer using 4+ AI tools in a single repository',
		ideaIds: ['IDEA-08', 'IDEA-16', 'IDEA-24'],
		story:
			'As a developer, I want to synchronize MCP configs for all harnesses in one step, project canonical AGENTS.md and .agents/ rules plus pinned memory into Copilot and OpenCode instructions, and launch shared prompt templates from both UI and MCP.',
		uiSurface: 'Harnesses & MCP App + Overview & Dispatch',
		acceptanceCriteria: [
			'The CLI Sync preview shows config file status across all 6 harnesses and supports safe writing.',
			'The instructions generator updates managed blocks in AGENTS.md, .github/copilot-instructions.md, and .opencode/instructions.md from canonical AGENTS.md, .agents/, and shared SQLite memory without overwriting unmanaged prose.',
			'The library of 5+ MCP Prompt templates is exposed via MCP prompts/list and runnable in one click from the UI.',
		],
		councilApproval: 'Approved 5/5 (Arch · UX · Sec · DX · Fin)',
	},
	{
		id: 'US-05',
		persona: 'Platform engineer managing observability and multi-machine workflows',
		ideaIds: ['IDEA-11', 'IDEA-21', 'IDEA-27'],
		story:
			'As a platform engineer, I want to accelerate repeated read-only scout queries with a semantic cache, export events as standard OpenTelemetry OTLP traces, and transfer shared memory across laptops in an encrypted .ahub archive.',
		uiSurface: 'Overview + Unified Event Log + Memory & Handoff',
		acceptanceCriteria: [
			'Repeated scout queries against the same repository tree hash return from cache in under 10 ms tagged Cache HIT.',
			'The unified log can be inspected and downloaded in one click as standard OTLP/JSON (resourceSpans).',
			'Exporting .ahub encrypts memory with AES-256-GCM + scrypt and SHA-256 integrity; importing with the correct passphrase merges safely.',
		],
		councilApproval: 'Approved 5/5 (Arch · UX · Sec · DX · Fin)',
	},
];

export interface Council7Agent {
	id:
		| 'architect'
		| 'ux_designer'
		| 'security'
		| 'dx_integrator'
		| 'finops'
		| 'sre_distributed'
		| 'sandbox_kernel';
	name: string;
	role: string;
	stance: string;
}

export const COUNCIL_7_AGENTS: Council7Agent[] = [
	...COUNCIL_5_AGENTS,
	{
		id: 'sre_distributed',
		name: 'SRE & Distributed Systems',
		role: 'DAG waves, rollbacks, federation, and failover resilience',
		stance:
			'Deterministic Kahn topological DAG planning with worktree cleanup on failure and automatic local fallback when an A2A peer is unreachable.',
	},
	{
		id: 'sandbox_kernel',
		name: 'Sandbox & MicroVM Specialist',
		role: 'srt, Microsandbox (msb), Docker/Podman, Seatbelt, bwrap',
		stance:
			'Configurable backend preference chain: Anthropic srt (proxy allowlist + srt-settings.json), Microsandbox microVM (Sandboxfile + vCPU/RAM limits), and rootless containers without shell injection.',
	},
];

export const COUNCIL_7_GROUP_L_DECISIONS: Council5Decision[] = [
	{
		id: 'L-01',
		topic: 'Configurable Sandbox Runtime: srt, Microsandbox (msb), and Containers',
		surface: 'Agents & Fallbacks -> Sandbox Configurator',
		consensus:
			'All 7 architecture reviewers approved a unified SandboxRuntimeConfig stored in SQLite with a configurable autoPreference order (default srt -> microsandbox -> bwrap -> seatbelt -> docker -> podman), live binary probing, and dry-run previews for srt-settings.json, Sandboxfile YAML, and CLI argv.',
		dissentResolved:
			'Sandbox Specialist asked for a hard failure when a binary is missing; SRE and UX Designer enforced clear preview warnings and predictable auto-fallback so local development never stalls.',
		ideasCovered: ['IDEA-29'],
	},
	{
		id: 'L-02',
		topic: 'Hierarchical DAG Orchestrator with Parallel Waves and Rollback',
		surface: 'Overview & Dispatch -> Hierarchical DAG Orchestrator',
		consensus:
			'Kahn topological sorting guarantees acyclicity before execution, independent nodes in a wave run concurrently with shared memory and ToS guardrails (dag-node blocks parallel burst on consumer subscriptions), and abortOnFailure cleans up all created worktrees.',
		dissentResolved:
			'FinOps warned against uncontrolled fan-out; Systems Architect and SRE capped graphs at 16 nodes with a final integrator node for clean synthesis.',
		ideasCovered: ['IDEA-17'],
	},
	{
		id: 'L-03',
		topic: 'A2A Federation of Remote Agent Hub Instances Without Secret Leakage',
		surface: 'Agents & Fallbacks -> A2A Federation (Remote Workers)',
		consensus:
			'Remote peers are verified via live /.well-known/agent-card.json probes, require HTTPS (HTTP allowed only for localhost testing), block cloud metadata IP ranges, and never persist Bearer tokens in SQLite — storing only the env variable name (authEnvVar) read strictly on the server.',
		dissentResolved:
			'DX Integrator asked for quick token paste in the UI; Security Engineer and Systems Architect required environment-variable references and automatic local fallback when peers are unavailable.',
		ideasCovered: ['IDEA-28'],
	},
];

export const COUNCIL_7_GROUP_L_STORIES: UserStoryItem[] = [
	{
		id: 'US-L1',
		persona: 'Security engineer & developer running isolated agents',
		ideaIds: ['IDEA-29'],
		story:
			'As a developer, I want to switch and configure the sandbox backend across srt (domain allowlist, denyRead/denyWrite), Microsandbox microVM (image, vCPU, RAM, Sandboxfile), and Docker/Podman from the UI and API, and inspect the generated policy before execution.',
		uiSurface: 'Agents & Fallbacks -> Sandbox Configurator',
		acceptanceCriteria: [
			'Changes to defaultMode, autoPreference, srt domains, and Microsandbox resources persist in SQLite and take effect immediately in the runner.',
			'The Probe Backends button checks availability of srt, msb, bwrap, sandbox-exec, docker, and podman on PATH.',
			'Dry-run preview renders the exact command plus generated srt-settings.json or Sandboxfile YAML without spawning a process.',
		],
		councilApproval: 'Approved 7/7 (Arch · UX · Sec · DX · Fin · SRE · Kernel)',
	},
	{
		id: 'US-L2',
		persona: 'Tech lead coordinating complex multi-phase changes',
		ideaIds: ['IDEA-17'],
		story:
			'As a tech lead, I want to decompose a complex objective into a DAG (Planner -> Parallel Sub-Tasks -> Integrator), validate cycle-free waves up front, and automatically clean up isolated worktrees on partial failure.',
		uiSurface: 'Overview & Dispatch -> Hierarchical DAG Orchestrator',
		acceptanceCriteria: [
			'The DAG validator plans parallel waves and rejects cycles or missing dependencies.',
			'Each wave persists outputs to shared memory and passes them to downstream nodes up to the final integrator.',
			'DAG run history is persisted in SQLite and visible in the UI with per-node results.',
		],
		councilApproval: 'Approved 7/7 (Arch · UX · Sec · DX · Fin · SRE · Kernel)',
	},
	{
		id: 'US-L3',
		persona: 'Team engineer using a remote GPU or build Agent Hub',
		ideaIds: ['IDEA-28'],
		story:
			'As a team member, I want to register a remote Agent Hub instance via A2A, probe its Agent Card, and delegate selected roles to it with safe env-var authentication and local fallback.',
		uiSurface: 'Agents & Fallbacks -> A2A Federation',
		acceptanceCriteria: [
			'Peer registration requires HTTPS outside localhost, blocks cloud metadata IPs, and accepts only an env-var name instead of a raw token.',
			'Probing fetches /.well-known/agent-card.json and records health status, latency, and skill count.',
			'When a remote peer fails, delegation smoothly falls back to the local hub and logs the fallback reason.',
		],
		councilApproval: 'Approved 7/7 (Arch · UX · Sec · DX · Fin · SRE · Kernel)',
	},
];
