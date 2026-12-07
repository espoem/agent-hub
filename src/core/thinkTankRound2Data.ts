export type ProdIdeaCategory =
	| 'Production Reliability & HA'
	| 'Security, RBAC & Compliance'
	| 'Sandbox & Isolation v2'
	| 'Observability, SLO & FinOps'
	| 'Orchestration & Distribution'
	| 'DX, Enterprise Integration & Governance';

export interface ProdCouncilVote {
	importance: number;
	feasibility: number;
}

export interface ProdCouncilIdea {
	id: string;
	rank: number;
	title: string;
	category: ProdIdeaCategory;
	effort: 'S' | 'M' | 'L';
	targetLayer: string;
	description: string;
	productionImpact: string;
	verdict: string;
	importance: number;
	feasibility: number;
	compositeScore: number;
	councilVotes: {
		reliability: ProdCouncilVote;
		security: ProdCouncilVote;
		sre: ProdCouncilVote;
		productFinops: ProdCouncilVote;
	};
}

interface RawProdIdea {
	id: string;
	title: string;
	category: ProdIdeaCategory;
	effort: 'S' | 'M' | 'L';
	targetLayer: string;
	description: string;
	productionImpact: string;
	verdict: string;
	councilVotes: ProdCouncilIdea['councilVotes'];
}

export const PROD_COUNCIL_MEMBERS = [
	{
		id: 'reliability',
		name: 'Reliability Architect (HA)',
		focus: 'Fault tolerance, idempotency, data replication, and zero-downtime deployments',
	},
	{
		id: 'security',
		name: 'Security, RBAC & Compliance',
		focus: 'Zero-trust identity (mTLS/OIDC), policy-as-code firewall, and SOC 2 / EU AI Act audits',
	},
	{
		id: 'sre',
		name: 'SRE & Platform Engineer',
		focus:
			'SLOs and error budgets, chaos testing, container/microVM pools, and operational runbooks',
	},
	{
		id: 'productFinops',
		name: 'Product & Enterprise FinOps',
		focus:
			'Per-PR and per-team chargeback, native CI/PR integration, deterministic regressions, and adoption',
	},
] as const;

const RAW_PROD_IDEAS: RawProdIdea[] = [
	{
		id: 'PROD-01',
		title: 'Zero-Downtime Config Hot-Reload with Atomic Rollback',
		category: 'Production Reliability & HA',
		effort: 'S',
		targetLayer: 'src/core/store.ts · server.ts',
		description:
			'Watches config/agents.json for changes with full Zod + ToS validation before applying, versioned config generations, and automatic rollback to the last healthy revision on error.',
		productionImpact:
			'Eliminates hub restarts when updating models, quotas, or sandbox rules and avoids dropping active SSE/MCP connections.',
		verdict: 'Immediate production win with minimal risk and high daily operational value.',
		councilVotes: {
			reliability: { importance: 9.5, feasibility: 9.4 },
			security: { importance: 8.8, feasibility: 9.2 },
			sre: { importance: 9.6, feasibility: 9.5 },
			productFinops: { importance: 8.6, feasibility: 9.3 },
		},
	},
	{
		id: 'PROD-02',
		title: 'Idempotent Task Keys and Dead-Letter Queue (DLQ) for Failed Runs',
		category: 'Production Reliability & HA',
		effort: 'S',
		targetLayer: 'src/core/taskService.ts · src/core/store.ts',
		description:
			'Every request from MCP, A2A, cron, or DAG nodes carries an Idempotency-Key preventing duplicate execution; permanently failed tasks land in a DLQ for inspection and safe replay.',
		productionImpact:
			'Prevents double token billing and git worktree collisions during client network retries.',
		verdict: 'Foundational production pattern for reliable distributed calls across MCP and A2A.',
		councilVotes: {
			reliability: { importance: 9.7, feasibility: 9.1 },
			security: { importance: 8.4, feasibility: 9.0 },
			sre: { importance: 9.4, feasibility: 9.2 },
			productFinops: { importance: 9.0, feasibility: 9.0 },
		},
	},
	{
		id: 'PROD-03',
		title: 'Automated SQLite WAL Backups (Online Backup API + PITR Snapshots)',
		category: 'Production Reliability & HA',
		effort: 'S',
		targetLayer: 'src/core/store.ts · src/cli/hub.ts',
		description:
			'Periodic consistent snapshots of the live database via SQLite VACUUM INTO / backup API, optional AES-256-GCM encryption, retention policies, and a CLI command for point-in-time recovery.',
		productionImpact:
			'Guarantees RPO under 15 minutes and safe recovery of memory, the audit hash chain, and DAG run history without blocking writes.',
		verdict: 'Essential operational resilience baseline before team-wide deployment.',
		councilVotes: {
			reliability: { importance: 9.6, feasibility: 9.3 },
			security: { importance: 9.1, feasibility: 9.1 },
			sre: { importance: 9.7, feasibility: 9.2 },
			productFinops: { importance: 8.2, feasibility: 9.0 },
		},
	},
	{
		id: 'PROD-04',
		title: 'Prompt Injection & Tool-Call Policy Firewall (OPA / Declarative Guard)',
		category: 'Security, RBAC & Compliance',
		effort: 'M',
		targetLayer: 'src/core/security.ts · src/core/policies.ts',
		description:
			'Inspection layer before every tool execution and diff write that detects indirect prompt injection from repositories or logs and enforces declarative rules (OPA/Rego or JSON policy) over paths, commands, and exfiltration patterns.',
		productionImpact:
			'Sharply reduces the risk of agent compromise from malicious README files or issue comments during autonomous runs.',
		verdict:
			'Critical security milestone for production use of autonomous agents on real repositories.',
		councilVotes: {
			reliability: { importance: 8.8, feasibility: 8.1 },
			security: { importance: 9.9, feasibility: 8.3 },
			sre: { importance: 8.7, feasibility: 8.2 },
			productFinops: { importance: 8.8, feasibility: 8.0 },
		},
	},
	{
		id: 'PROD-05',
		title: 'Hardware-Backed Secret Broker (OS Keychain / Vault / 1Password CLI)',
		category: 'Security, RBAC & Compliance',
		effort: 'M',
		targetLayer: 'src/core/security.ts · src/core/federation.ts',
		description:
			'Replaces static keys in .env with short-lived secrets fetched at runtime from macOS Keychain, Linux Secret Service, HashiCorp Vault, or 1Password CLI — never written to disk or inherited by sandboxed processes.',
		productionImpact:
			'Reduces the blast radius of a leaked .env file to zero and supports automated rotation of API and A2A federation keys.',
		verdict: 'Strong step toward enterprise secret hygiene without hurting local DX.',
		councilVotes: {
			reliability: { importance: 8.4, feasibility: 8.3 },
			security: { importance: 9.8, feasibility: 8.6 },
			sre: { importance: 9.0, feasibility: 8.5 },
			productFinops: { importance: 8.3, feasibility: 8.4 },
		},
	},
	{
		id: 'PROD-06',
		title: 'SLO & Error-Budget Burn-Rate Alerting for Roles and Harnesses',
		category: 'Observability, SLO & FinOps',
		effort: 'S',
		targetLayer: 'src/core/finops.ts · server.ts',
		description:
			'Defines target SLOs (e.g., 99% success rate for implementer, p95 TTFT < 4s) with multi-window burn-rate calculations (5m / 1h) and early alerts before error budgets exhaust.',
		productionImpact:
			'Replaces reactive outage firefighting with proactive service-quality management and crisp SRE signals.',
		verdict: 'High-value addition built cleanly on top of existing SQLite telemetry.',
		councilVotes: {
			reliability: { importance: 9.1, feasibility: 9.2 },
			security: { importance: 7.8, feasibility: 9.0 },
			sre: { importance: 9.6, feasibility: 9.3 },
			productFinops: { importance: 8.9, feasibility: 9.1 },
		},
	},
	{
		id: 'PROD-07',
		title: 'Webhook & ChatOps Incident and Approval Notifications (Slack / Teams / PagerDuty)',
		category: 'Observability, SLO & FinOps',
		effort: 'S',
		targetLayer: 'src/core/taskService.ts · server.ts',
		description:
			'HMAC-signed outbound webhooks for INPUT_REQUIRED, open breaker, DLP findings, FinOps caps, and DAG wave failures — including interactive patch approvals directly from Slack/Teams.',
		productionImpact:
			'Cuts human approval wait time (MTTR/MTTA) from hours to minutes while keeping a full audit trail.',
		verdict: 'Fast-to-ship integration with huge impact on team velocity.',
		councilVotes: {
			reliability: { importance: 8.6, feasibility: 9.2 },
			security: { importance: 8.5, feasibility: 9.0 },
			sre: { importance: 9.3, feasibility: 9.3 },
			productFinops: { importance: 9.4, feasibility: 9.2 },
		},
	},
	{
		id: 'PROD-08',
		title: 'GitHub / GitLab PR Bot and Native Check-Run Gate',
		category: 'DX, Enterprise Integration & Governance',
		effort: 'M',
		targetLayer: 'src/transports/ · src/core/patchReview.ts',
		description:
			'Direct Pull/Merge Request integration: publishes Test & Lint Gate results, ToS audit status, cost summaries, and multi-agent review feedback as GitHub Check Runs with inline hunk comments.',
		productionImpact:
			'Embeds Agent Hub outputs directly into standard PR workflows without manual diff copying.',
		verdict: 'Most-requested team integration for adopting the hub in production CI/CD pipelines.',
		councilVotes: {
			reliability: { importance: 8.5, feasibility: 8.5 },
			security: { importance: 9.0, feasibility: 8.4 },
			sre: { importance: 8.6, feasibility: 8.6 },
			productFinops: { importance: 9.7, feasibility: 8.7 },
		},
	},
	{
		id: 'PROD-09',
		title: 'RBAC, Multi-Tenant Workspaces, and OIDC / SSO Authentication',
		category: 'Security, RBAC & Compliance',
		effort: 'L',
		targetLayer: 'server.ts · src/core/store.ts',
		description:
			'Isolated projects/tenants with roles (Viewer, Developer, Approver, Admin), user authentication via OIDC (Google, Okta, GitHub, Entra ID), and attribution of every patch approval to a verified identity.',
		productionImpact:
			'Allows running a shared team Agent Hub without sharing a single global Bearer token.',
		verdict: 'Prerequisite for enterprise deployments with more than five developers.',
		councilVotes: {
			reliability: { importance: 8.8, feasibility: 7.4 },
			security: { importance: 9.9, feasibility: 7.6 },
			sre: { importance: 8.7, feasibility: 7.5 },
			productFinops: { importance: 9.5, feasibility: 7.3 },
		},
	},
	{
		id: 'PROD-10',
		title: 'Warm Microsandbox Snapshot Pool (Sub-300ms microVM Boot)',
		category: 'Sandbox & Isolation v2',
		effort: 'M',
		targetLayer: 'src/core/sandbox.ts · src/core/runner.ts',
		description:
			'Pre-warmed pool of Microsandbox (`msb`) snapshots with a shared read-only base image and copy-on-write overlay for instant isolated agent launch without second-scale boot latency.',
		productionImpact:
			'Drops hardware microVM isolation overhead below 300ms so it can be enabled by default even for rapid iterations.',
		verdict: 'Removes the primary friction blocking widespread microVM sandboxing in daily work.',
		councilVotes: {
			reliability: { importance: 8.9, feasibility: 7.8 },
			security: { importance: 9.4, feasibility: 8.0 },
			sre: { importance: 9.0, feasibility: 7.7 },
			productFinops: { importance: 8.8, feasibility: 7.6 },
		},
	},
	{
		id: 'PROD-11',
		title: 'Structured Outputs (JSON Schema Enforcement + Auto-Repair Loop)',
		category: 'Orchestration & Distribution',
		effort: 'S',
		targetLayer: 'src/core/runner.ts · src/core/dag.ts',
		description:
			'Optional validation of agent responses against Zod / JSON Schema; on format violations, runs an automated targeted repair pass with a minimal prompt before handing off to the next DAG node.',
		productionImpact:
			'Eliminates silent breakage in automated pipelines and raises determinism when passing data across harnesses.',
		verdict: 'Low effort with an immediate boost to DAG and synthesis reliability.',
		councilVotes: {
			reliability: { importance: 9.3, feasibility: 9.1 },
			security: { importance: 8.2, feasibility: 9.0 },
			sre: { importance: 8.6, feasibility: 9.1 },
			productFinops: { importance: 9.1, feasibility: 9.0 },
		},
	},
	{
		id: 'PROD-12',
		title: 'Automated SBOM, Vulnerability, and License Check on Agent Diffs',
		category: 'Security, RBAC & Compliance',
		effort: 'S',
		targetLayer: 'src/core/patchReview.ts · src/core/taskService.ts',
		description:
			'Extends Test & Lint Gate to inspect newly added dependencies in package.json/lockfiles (checking CVEs, restricted licenses like GPL/AGPL, and typosquatting packages before human review).',
		productionImpact:
			'Blocks hallucinated or vulnerable packages (slopsquatting) from entering production repositories.',
		verdict: 'High-leverage supply-chain protection wired cleanly into the existing gate.',
		councilVotes: {
			reliability: { importance: 8.4, feasibility: 9.0 },
			security: { importance: 9.6, feasibility: 9.1 },
			sre: { importance: 8.3, feasibility: 8.9 },
			productFinops: { importance: 8.5, feasibility: 9.0 },
		},
	},
	{
		id: 'PROD-13',
		title: 'FinOps Chargeback & Cost Attribution per Git Branch, PR, and Team',
		category: 'Observability, SLO & FinOps',
		effort: 'S',
		targetLayer: 'src/core/finops.ts · src/core/store.ts',
		description:
			'Attributes actual and estimated token consumption and USD cost to repository, branch, ticket ID, and user metadata with monthly CSV/JSON reports and cost anomaly detection.',
		productionImpact:
			'Gives leadership and engineering teams clear visibility into ROI across harnesses and roles.',
		verdict: 'Quick extension over the existing telemetry and budgets tables.',
		councilVotes: {
			reliability: { importance: 7.6, feasibility: 9.3 },
			security: { importance: 7.4, feasibility: 9.2 },
			sre: { importance: 8.2, feasibility: 9.1 },
			productFinops: { importance: 9.7, feasibility: 9.4 },
		},
	},
	{
		id: 'PROD-14',
		title: 'Deterministic Replay Regression Harness for CI (Golden Tasks)',
		category: 'DX, Enterprise Integration & Governance',
		effort: 'M',
		targetLayer: 'src/core/lFeatures.test.ts · src/cli/hub.ts',
		description:
			'Stores real production tasks and expected outcomes (routing decisions, policy verdicts, sandbox settings, approved patches) as a golden suite run in CI before upgrading prompts or models.',
		productionImpact:
			'Catches regressions in routing, ToS rules, and output quality before deploying new configurations.',
		verdict: 'Essential engineering discipline for sustainable long-term AI operations.',
		councilVotes: {
			reliability: { importance: 9.4, feasibility: 8.5 },
			security: { importance: 8.6, feasibility: 8.6 },
			sre: { importance: 9.1, feasibility: 8.5 },
			productFinops: { importance: 8.9, feasibility: 8.4 },
		},
	},
	{
		id: 'PROD-15',
		title: 'mTLS & SPIFFE/SPIRE Mutual Authentication for A2A Federation',
		category: 'Security, RBAC & Compliance',
		effort: 'M',
		targetLayer: 'src/core/federation.ts · src/transports/a2aHttp.ts',
		description:
			'Full mutual TLS with short-lived X.509 certificates (SPIFFE IDs), client certificate verification on the /a2a endpoint, and automated rotation without long-lived Bearer tokens.',
		productionImpact:
			'Closes zero-trust network security between local developer hubs and remote GPU/build workers.',
		verdict: 'Natural production upgrade over the existing A2A federation.',
		councilVotes: {
			reliability: { importance: 8.5, feasibility: 8.0 },
			security: { importance: 9.7, feasibility: 8.2 },
			sre: { importance: 8.8, feasibility: 7.9 },
			productFinops: { importance: 7.9, feasibility: 7.8 },
		},
	},
	{
		id: 'PROD-16',
		title: 'External HA Storage (PostgreSQL / LibSQL-Turso Adapter) with Read Replicas',
		category: 'Production Reliability & HA',
		effort: 'L',
		targetLayer: 'src/core/store.ts',
		description:
			'Introduces a `HubStorageAdapter` interface so local development uses zero-config `node:sqlite` while production clusters can switch to shared PostgreSQL or LibSQL with HA failover.',
		productionImpact:
			'Removes the single-node local SQLite constraint when horizontally scaling a team hub.',
		verdict: 'Key architectural seam for multi-replica cloud deployments.',
		councilVotes: {
			reliability: { importance: 9.6, feasibility: 7.4 },
			security: { importance: 8.7, feasibility: 7.8 },
			sre: { importance: 9.4, feasibility: 7.6 },
			productFinops: { importance: 8.9, feasibility: 7.2 },
		},
	},
	{
		id: 'PROD-17',
		title: 'Dynamic AST Context Budgeter (Smart Source-File Trimming)',
		category: 'Orchestration & Distribution',
		effort: 'M',
		targetLayer: 'src/core/runner.ts · src/core/sync.ts',
		description:
			'Instead of injecting whole files into prompts, builds a compact AST map of symbols, signatures, and touched functions sized precisely to the target harness context budget.',
		productionImpact:
			'Reduces input token consumption by 40-65% and improves accuracy on smaller or local models.',
		verdict: 'Significant performance and cost multiplier across every role.',
		councilVotes: {
			reliability: { importance: 8.6, feasibility: 8.2 },
			security: { importance: 7.5, feasibility: 8.5 },
			sre: { importance: 8.1, feasibility: 8.3 },
			productFinops: { importance: 9.6, feasibility: 8.2 },
		},
	},
	{
		id: 'PROD-18',
		title: 'Signed Audit Log Anchoring & WORM Export (S3 Object Lock / Sigstore)',
		category: 'Security, RBAC & Compliance',
		effort: 'M',
		targetLayer: 'src/core/security.ts · src/core/store.ts',
		description:
			'Periodic signing of the events table root SHA-256 hash (Ed25519 / KMS) and immutable export to WORM storage (S3 Object Lock / GCS Bucket Lock) for external forensic verification.',
		productionImpact:
			'Prevents even an attacker with local disk access from silently rewriting the SQLite database.',
		verdict: 'Elevates the local hash chain to regulated-industry audit standards.',
		councilVotes: {
			reliability: { importance: 8.2, feasibility: 8.4 },
			security: { importance: 9.5, feasibility: 8.5 },
			sre: { importance: 8.4, feasibility: 8.3 },
			productFinops: { importance: 8.1, feasibility: 8.2 },
		},
	},
	{
		id: 'PROD-19',
		title: 'Interactive DAG Canvas with Pause, Edit, and Single-Node Replay',
		category: 'Orchestration & Distribution',
		effort: 'M',
		targetLayer: 'src/core/dag.ts · src/ui/components/DagOrchestratorPanel.tsx',
		description:
			'Extends the DAG orchestrator with live wave visualization, node status indicators, pausing between waves, editing a node prompt, and replaying only the failed subtree without rerunning completed waves.',
		productionImpact:
			'Saves costly reruns when the third wave of a large refactor fails and streamlines debugging.',
		verdict: 'Highest-impact ergonomic upgrade on top of the DAG orchestration engine.',
		councilVotes: {
			reliability: { importance: 8.8, feasibility: 8.3 },
			security: { importance: 7.9, feasibility: 8.4 },
			sre: { importance: 8.5, feasibility: 8.2 },
			productFinops: { importance: 9.2, feasibility: 8.1 },
		},
	},
	{
		id: 'PROD-20',
		title: 'Chaos Engineering & Fault-Injection Suite for Fallbacks and Breakers',
		category: 'Production Reliability & HA',
		effort: 'S',
		targetLayer: 'src/core/runner.ts · src/core/federation.ts',
		description:
			'Controlled fault-injection scenarios (synthetic 429s, 8s latency, dropped SSE streams, sandbox crashes, federated peer timeouts) for regular game-day validation of fallback chains.',
		productionImpact:
			'Verifies that fallback routes and worktree rollbacks actually work before a real provider outage hits.',
		verdict: 'Excellent cost-to-value ratio for maintaining high reliability.',
		councilVotes: {
			reliability: { importance: 9.0, feasibility: 9.0 },
			security: { importance: 8.0, feasibility: 8.9 },
			sre: { importance: 9.4, feasibility: 9.1 },
			productFinops: { importance: 7.8, feasibility: 8.9 },
		},
	},
	{
		id: 'PROD-21',
		title: 'Canary Rollouts and Shadow Traffic for agents.json and Policy Changes',
		category: 'Production Reliability & HA',
		effort: 'M',
		targetLayer: 'src/core/runner.ts · src/core/policies.ts',
		description:
			'Routes e.g. 10% of read-only requests to a new model or routing policy while automatically comparing TTFT, error rates, and quality before a 100% cutover.',
		productionImpact:
			'Prevents fleet-wide quality regressions when migrating to new CLI harness versions or models.',
		verdict: 'Battle-tested production rollout pattern applied directly to multi-harness routing.',
		councilVotes: {
			reliability: { importance: 9.1, feasibility: 8.1 },
			security: { importance: 8.0, feasibility: 8.2 },
			sre: { importance: 9.0, feasibility: 8.2 },
			productFinops: { importance: 8.8, feasibility: 8.0 },
		},
	},
	{
		id: 'PROD-22',
		title: 'Egress Proxy Accounting and Fine-Grained Telemetry for srt Sandbox',
		category: 'Sandbox & Isolation v2',
		effort: 'M',
		targetLayer: 'src/core/sandbox.ts · src/core/finops.ts',
		description:
			'Connects the Anthropic `srt` network proxy layer to hub FinOps accounting: logs every allowed and blocked connection (domain, byte volume, status) and surfaces disallowed egress attempts in the unified log.',
		productionImpact:
			'Gives security teams 100% visibility into the network behavior of every isolated agent.',
		verdict: 'Upgrades `srt` integration from a launcher into a fully auditable network gateway.',
		councilVotes: {
			reliability: { importance: 8.2, feasibility: 7.9 },
			security: { importance: 9.4, feasibility: 8.1 },
			sre: { importance: 8.6, feasibility: 8.0 },
			productFinops: { importance: 8.7, feasibility: 7.8 },
		},
	},
	{
		id: 'PROD-23',
		title: 'Per-Tenant Fair-Share Queue Scheduler and Adaptive Backpressure',
		category: 'Orchestration & Distribution',
		effort: 'M',
		targetLayer: 'src/core/taskService.ts · src/core/scheduler.ts',
		description:
			'Prevents a single large DAG wave or cron job from exhausting team quotas: introduces priority classes (interactive > PR review > background), weighted fair sharing, and HTTP 429 backpressure.',
		productionImpact: 'Keeps IDE interactive requests responsive even during peak batch workloads.',
		verdict: 'Essential when moving from a single-user local hub to a shared server.',
		councilVotes: {
			reliability: { importance: 9.0, feasibility: 8.2 },
			security: { importance: 7.9, feasibility: 8.4 },
			sre: { importance: 9.1, feasibility: 8.3 },
			productFinops: { importance: 8.6, feasibility: 8.1 },
		},
	},
	{
		id: 'PROD-24',
		title: 'Air-Gapped Enterprise Mode and Local Model Registry (vLLM / Ollama Pool)',
		category: 'Sandbox & Isolation v2',
		effort: 'M',
		targetLayer: 'src/core/runner.ts · src/core/sandbox.ts',
		description:
			'Hard kill-switch forbidding all outbound cloud API calls across config and sandbox layers, paired with load balancing across a local pool of vLLM/Ollama GPU nodes.',
		productionImpact:
			'Enables Agent Hub adoption in banking, defense, and sensitive proprietary codebases with zero data egress.',
		verdict: 'Unlocks an entirely new segment of highly regulated deployments.',
		councilVotes: {
			reliability: { importance: 8.4, feasibility: 8.3 },
			security: { importance: 9.6, feasibility: 8.5 },
			sre: { importance: 8.5, feasibility: 8.2 },
			productFinops: { importance: 8.8, feasibility: 8.1 },
		},
	},
	{
		id: 'PROD-25',
		title: 'Custom Evaluation Gate Library (LLM-as-a-Judge & Rubric Gate)',
		category: 'DX, Enterprise Integration & Governance',
		effort: 'M',
		targetLayer: 'src/core/plugins.ts · src/core/taskService.ts',
		description:
			'Extends the Plugin SDK with typed evaluation rubrics (security, code style, test coverage, docs) that score diffs before human review and block low-quality outputs.',
		productionImpact:
			'Reduces reviewer fatigue and standardizes technical quality across diverse AI models.',
		verdict: 'Builds naturally on top of the existing Plugin SDK and review architecture.',
		councilVotes: {
			reliability: { importance: 8.3, feasibility: 8.4 },
			security: { importance: 8.6, feasibility: 8.3 },
			sre: { importance: 7.8, feasibility: 8.4 },
			productFinops: { importance: 9.1, feasibility: 8.5 },
		},
	},
	{
		id: 'PROD-26',
		title: 'Session Recording & Time-Travel Debugger for Agent Runs',
		category: 'Observability, SLO & FinOps',
		effort: 'M',
		targetLayer: 'src/core/store.ts · src/ui/components/EventLogView.tsx',
		description:
			'Unified timeline combining the prompt, injected memories, routing decision, fallback hops, stdout/stderr chunk stream, sandbox output, and resulting diff into one replayable trace.',
		productionImpact:
			'Cuts root-cause analysis of "why did the agent make this bad edit" from tens of minutes to seconds.',
		verdict: 'Major boost to observability and developer trust in orchestration.',
		councilVotes: {
			reliability: { importance: 8.6, feasibility: 8.1 },
			security: { importance: 8.3, feasibility: 8.2 },
			sre: { importance: 8.9, feasibility: 8.0 },
			productFinops: { importance: 9.0, feasibility: 8.0 },
		},
	},
	{
		id: 'PROD-27',
		title: 'Multi-Region A2A Geo-Routing with Latency and Load Peer Selection',
		category: 'Orchestration & Distribution',
		effort: 'L',
		targetLayer: 'src/core/federation.ts · src/core/runner.ts',
		description:
			'Dynamically routes federated tasks across regional A2A peers based on live probe latency, current queue depth, and data residency rules (e.g., EU-only data processing).',
		productionImpact:
			'Provides geographic resilience and satisfies GDPR data-residency requirements.',
		verdict: 'Important for global teams and distributed GPU build farms.',
		councilVotes: {
			reliability: { importance: 8.8, feasibility: 7.2 },
			security: { importance: 8.9, feasibility: 7.4 },
			sre: { importance: 8.7, feasibility: 7.1 },
			productFinops: { importance: 8.4, feasibility: 7.0 },
		},
	},
	{
		id: 'PROD-28',
		title: 'Compliance Evidence Bundle Generator (SOC 2 / ISO 27001 / EU AI Act)',
		category: 'Security, RBAC & Compliance',
		effort: 'S',
		targetLayer: 'src/core/security.ts · src/core/tosCompliance.ts',
		description:
			'Generates a signed report for a chosen time window via one click or CLI command: SHA-256 chain verification, ToS compliance summary, DLP stats, sandbox profiles, and all human patch approvals.',
		productionImpact:
			'Saves dozens of hours during security audits and enterprise customer questionnaires.',
		verdict: 'Very lightweight layer over already-collected data with high business value.',
		councilVotes: {
			reliability: { importance: 7.5, feasibility: 9.2 },
			security: { importance: 9.3, feasibility: 9.1 },
			sre: { importance: 7.9, feasibility: 9.0 },
			productFinops: { importance: 9.1, feasibility: 9.2 },
		},
	},
	{
		id: 'PROD-29',
		title: 'Bidirectional LSP & IDE Diagnostics Bridge for MCP/ACP Clients',
		category: 'DX, Enterprise Integration & Governance',
		effort: 'M',
		targetLayer: 'src/transports/mcpServer.ts · src/transports/acpStdio.ts',
		description:
			'Connects to live type errors, warnings, and symbol references from Language Servers (TypeScript, Rust, Go, Python) so agents receive real-time diagnostics without running a full build.',
		productionImpact:
			'Reduces `implementer` repair iterations and speeds up passing the Test & Lint Gate.',
		verdict: 'Strong quality-of-life advantage for IDE-integrated developer workflows.',
		councilVotes: {
			reliability: { importance: 8.4, feasibility: 7.7 },
			security: { importance: 7.2, feasibility: 8.1 },
			sre: { importance: 7.6, feasibility: 7.8 },
			productFinops: { importance: 9.2, feasibility: 7.8 },
		},
	},
	{
		id: 'PROD-30',
		title: 'Kubernetes Operator & Helm Chart for Scalable A2A Worker Pools',
		category: 'Production Reliability & HA',
		effort: 'L',
		targetLayer: 'deploy/helm · src/transports/a2aHttp.ts',
		description:
			'Production Helm chart, liveness/readiness probes, PodSecurityStandards (restricted), queue-length HPA autoscaling, and preconfigured sidecar for Microsandbox / rootless containers.',
		productionImpact:
			'Standardizes Agent Hub deployment into corporate Kubernetes clusters with repeatable IaC.',
		verdict: 'Completes the transition from a local developer tool to a full enterprise platform.',
		councilVotes: {
			reliability: { importance: 8.9, feasibility: 7.6 },
			security: { importance: 8.8, feasibility: 7.5 },
			sre: { importance: 9.5, feasibility: 7.8 },
			productFinops: { importance: 8.5, feasibility: 7.4 },
		},
	},
];

function avg(nums: number[]): number {
	return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10;
}

export const THINK_TANK_ROUND_2_IDEAS: ProdCouncilIdea[] = RAW_PROD_IDEAS.map((item) => {
	const v = item.councilVotes;
	const importance = avg([
		v.reliability.importance,
		v.security.importance,
		v.sre.importance,
		v.productFinops.importance,
	]);
	const feasibility = avg([
		v.reliability.feasibility,
		v.security.feasibility,
		v.sre.feasibility,
		v.productFinops.feasibility,
	]);
	const compositeScore = Math.round((importance * 0.6 + feasibility * 0.4) * 100) / 100;
	return {
		...item,
		rank: 0,
		importance,
		feasibility,
		compositeScore,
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
