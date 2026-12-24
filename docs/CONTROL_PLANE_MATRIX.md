# Agent Control Plane Pattern Matrix

This matrix maps every pattern ID from the Batches 8 & 9 proposal onto the actual repository seams and tests. It is a decision record, not a claim that every proposal item is implemented. Status values are `covered` (existing implementation + evidence), `strengthened` (implemented and tested in this change), `partial — deferred` (some controls exist; named gap remains), `gap — deferred` (not implemented; decision recorded), and `N/A`.

## Measured baseline

| Check | Before change | After change |
| --- | --- | --- |
| `npm test` | 189 tests pass, 0 fail | 194 tests pass, 0 fail (expanded control-plane coverage) |
| `npm run lint` | exit 0 | exit 0 |
| `npm run build` | not re-run before edits (starts clean) | exit 0 (copies lock to `dist-server/config/`) |
| `npm run hub -- --verify-chain` | not re-run before edits | valid: 550 events checked, 0 broken |
| `npm run mcp-lock` | lockfile absent | deterministic 25-tool v2 full-definition manifest written from SDK `tools/list` output |

The operator's "50x" request is treated as a directional outcome, not an unmeasured multiplier claim. The measurable result is four new fail-closed controls at real trust boundaries plus a complete gap matrix.

## Matrix

| Pattern | Area | Status | Evidence and decision |
| --- | --- | --- | --- |
| #909 | Agent Control Plane | covered | Single daemon (`src/core/daemon.ts`, `server.ts`), SQLite WAL state (`src/core/store.ts`), transport parity tests (`src/core/orchestratingParity.test.ts`). |
| #832 | DNS Rebinding Defense | strengthened | `src/core/perimeter.ts` rejects unlisted `Host` and non-allowlisted `Origin` with 403 before body parsing/rate limiting/store access; mounted first in both `server.ts` and the singleton headless `src/cli/hub.ts` daemon. Hosts come from loopback, `APP_URL`, exact `AGENT_HUB_ALLOWED_HOSTS`, or a concrete non-wildcard bind IP; wildcard binds add no hosts and warn when no external host is configured. Opaque `Origin: null` is limited to GET/HEAD of `/mcp-app.html` and `/assets/*`; exact-match CORS/preflight (no wildcard, no credentials) is emitted only for allowlisted origins. Tested with 403/CORS/null-origin/port-80/pre-parse assertions in `src/core/controlPlane.test.ts`. |
| #809 | CSPRNG | covered | `node:crypto` `randomUUID`/`randomBytes` across daemon locks, tokens, bundles, and capability `jti` (`src/core/capabilityTokens.ts`, `src/core/security.ts`, `src/core/daemon.ts`). |
| #810 | Ed25519 Signatures | strengthened | `src/core/capabilityTokens.ts` signs scoped Nesting Lease capability tokens with Ed25519; tamper, wrong-key, and expiry tests in `src/core/controlPlane.test.ts`; existing lease tests in `src/core/runnerGovernance.test.ts` pass. |
| #806 | Domain Separation | strengthened | Signed bytes include `hub-cap:v1:`; MCP lock hashes include `hub-mcp-tool-lock:v2:` (`src/core/capabilityTokens.ts`, `src/core/mcpToolLock.ts`); tests verify a payload signed without the domain prefix is rejected and domain-separated hashes differ from undomained hashes. |
| #929 | MCP | covered | Streamable HTTP and stdio bridge (`src/transports/mcpServer.ts`, `src/transports/stdioProxy.ts`), transport/lease tests in `src/core/mcpApps.test.ts`, `src/core/orchestratingParity.test.ts`, `src/core/runnerGovernance.test.ts`. |
| #987 | Tool Poisoning & Rug-Pull Mitigation | strengthened | `config/mcp-lock.json` (version 2) pins the complete SDK-advertised definition (`name`, `title`, `description`, draft-7 input/output schemas, `annotations`, `execution`, `_meta`, and future fields) under `hub-mcp-tool-lock:v2:` with `definitionSha256` entries; `src/core/mcpToolLock.ts` enforces exact catalog-set equality. `src/transports/mcpServer.ts` wraps `tools/list` and `tools/call` protocol handlers (catching `registerTool`, legacy `tool()`, and `RegisteredTool.update` drift), seals eagerly during construction, and attaches session/listener state only after lock validation. `server.ts` and `src/cli/hub.ts` load/validate the manifest once before listening; the generator resolves package root and hashes actual `tools/list` output; `npm run build` copies the lock to `dist-server/config/`. Tested in `src/core/controlPlane.test.ts` including field sensitivity, schema draft-7, mutation/tool bypass, missing/corrupt/wrong domain/version/hash, and leak-free failed construction. |
| #932 | Tool-Catalog Pruning | gap — deferred | All 27 MCP tools are statically registered; no lazy `find_tools` catalog. Deferred because the tool count is bounded and the lockfile now makes additions reviewable. |
| #902 | A2A Federation | covered | `src/transports/a2aHttp.ts`, `src/core/federation.ts`; loopback delegation and local fallback tests in `src/core/lFeatures.test.ts`, transport tests in `src/core/orchestratingParity.test.ts`. |
| #903 | Agent Cards | covered | `/.well-known/agent-card.json` and `buildAgentCard` in `src/transports/a2aHttp.ts`; imported/tested in `src/core/sFeatures.test.ts` and `src/core/orchestratingParity.test.ts`. |
| #831 | SSRF Defense | strengthened | `src/core/federation.ts` blocks private/loopback/link-local/metadata/reserved IP literals and resolved DNS answers, including IPv4-mapped, IPv4-compatible, IPv4-translated, NAT64, 6to4, documentation, benchmarking, multicast, and site-local ranges. `src/core/federationTransport.ts` replaces preflight-then-fetch with a redirect-refusing `node:http`/`node:https` transport pinned to the validated DNS addresses via a custom socket `lookup`, sharing one deadline across DNS/connect/headers/body and capping the body at 1 MiB. Tests cover ranges, zero transport calls on private DNS answers, pinning, hanging-resolver timeout, and un-followed 302 redirects in `src/core/controlPlane.test.ts`. Residual limitation: the OS resolver is trusted at resolution time, a public peer can itself proxy to internal services, and peers relying on redirects must configure the final URL. |
| #988 | Delegated OBO Scoping | gap — deferred | Outbound A2A uses an env-var Bearer token, not a per-task scoped OBO token. Deferred until a remote token-issuer contract exists; a local pseudo-token would add false assurance. |
| #983 | The Lethal Trifecta | partial — deferred | Existing Context Firewall, isolated worktrees, patch approval, and the network limits of virtual machines reduce risk, but no explicit `clean` → `untrusted_external` taint state machine exists. Deferred to avoid a prose-only guarantee. |
| #984 | Dual-LLM Quarantine | gap — deferred | No tool-less quarantined parser role in the model catalog; adding a role without a real untrusted ingestion boundary would be unused code. |
| #985 | CaMeL Provenance | partial — deferred | Provenance ledger and Context Firewall exist (`src/core/contextFirewall.ts`, `src/core/store.ts`, `src/core/contextIsolation.test.ts`); per-context-block provenance tags are not yet enforced. |
| #986 | Indirect Injection Defense | partial — deferred | DLP, Context Firewall, and network limits exist; no document quarantine path. Tracks #983/#984 decision. |
| #840, #845 | Kernel Sandboxing | covered | Unattended work runs in a virtual machine (`src/core/execution/devvm.ts`), reading on the host in cplt or srt after a live test (`src/core/safeLaunch.ts`); tested in `src/core/vmAgent.test.ts`, `src/core/runSafety.test.ts`, `src/core/safeLaunch.test.ts`, and by `scripts/execution-golden.ts`. |
| #856, #940 | Ephemeral Workspaces | covered | Isolated `git worktree` workspaces with cleanup and rollback (`src/core/workspace.ts`, `src/core/dag.ts`, `src/core/bestOfN.ts`); tested in `src/core/laneCheck.test.ts`, `src/core/bestOfN.test.ts`, `src/core/lFeatures.test.ts`. |
| #994 | Action Risk Tiers | partial — deferred | Role-based isolation, Human-in-the-Loop approval, High-Risk Triggers exist; no numeric Tier 0–3 gate middleware. Deferred because current tools are high-level orchestration calls rather than arbitrary host actions. |
| #912 | KV-Cache Prefix Stability | gap — deferred | Context firewall/handoff boundaries exist, but no byte-identical prompt-prefix cache control or measurement. Deferred; requires provider-level prompt assembly evidence. |
| #900 | Sub-Agent Isolation | covered | Context Firewall allowlists and Nesting Leases (`src/core/contextFirewall.ts`, `src/core/nestingLease.ts`); tests in `src/core/contextIsolation.test.ts`, `src/core/runnerGovernance.test.ts`. |
| #945 | Multi-Provider Fallback | covered | Fallback strategy, breakers, cooldowns, and EWMA ranking in `src/core/runner.ts`; tests in `src/core/router.test.ts`, `src/core/mFeatures.test.ts`, `src/core/runnerGovernance.test.ts`. |
| #993 | PII Scrubbing | partial — deferred | DLP redacts secrets/keys/tokens before SQLite persistence and bundle encryption (`src/core/security.ts`, `src/core/sFeatures.test.ts`); generic email/phone PII rules are not enabled to avoid corrupting repo paths/identifiers without an operator policy. |
| #904 | Stateful Checkpointing | covered | Immutable SQLite checkpoints and replay (`src/core/store.ts`, CLI `--create-checkpoint`); tests in `src/core/mFeatures.test.ts`. Note: context-level checkpoints, not per-turn session snapshots. |
| #999 | Hash-Chained Ledger | covered | SHA-256 chained `events` table and `verifyHashChainRecords`; `npm run hub -- --verify-chain`; tamper property test in `src/core/invariants.test.ts`, CLI tests in `src/core/mFeatures.test.ts`. |
| #996 | Memory Poisoning Defense | partial — deferred | DLP, TTL/bound-file staleness, checkpoint replay, and provenance fields exist; no provenance-gated long-term memory write authority. Requires a trust classification for every memory producer. |
| #977 | Loop Breakers | partial — deferred | Provider circuit breakers with half-open probes and cooldown decay are covered (`src/core/store.ts`, `src/core/tosCompliance.ts`, `src/core/invariants.test.ts`); repeated identical tool-call thrash detection is not implemented. |
| #111 | Bounded Autonomy | partial — deferred | Nesting depth/fan-out caps, per-vendor FIFO queues, quotas, and FinOps caps exist; no per-run step/cost ceiling in session state. |
| #934 | Output Truncation | covered | Transcript byte cap (`src/core/store.ts`) and summary truncation (`src/core/contextFirewall.ts`); DLP + 256KB cap test in `src/core/contextIsolation.test.ts`. |
| #936 | Dry-Run Diff over SSE | partial — deferred | Patch staging and SSE/event surfaces exist (`src/core/taskService.ts`, `src/transports/a2aHttp.ts`, `server.ts`), but no dedicated Tier 2 dry-run diff frame contract. |
| #937 | Signed Human Approval + Idempotency Key | partial — deferred | Human approval via `review_patch` with selective hunks and audit events is covered (`src/core/taskService.ts`, tests in `src/core/reviewFixes.test.ts`, `src/core/mFeatures.test.ts`); approval signatures and idempotency keys are not persisted. |
| #989 | Exfiltration Lock | partial — deferred | MCP App CSP origin allowlist (`src/transports/mcpServer.ts`, `src/core/mcpApps.test.ts`) and federation SSRF guards exist; no taint-triggered egress re-approval lock or global UI `img-src 'self'` header. |
| #992 | Prompt-Leakage Hygiene | partial — deferred | Runtime probes use a sanitized env allowlist (`src/core/runtimeCatalog.ts`, tested in `src/core/orchestrationConfig.test.ts`); runner strips `AGENT_HUB_TOKEN` for non-nested workers but still inherits other host environment variables (`src/core/runner.ts`). Full child env allowlisting is deferred because configured CLI harnesses may require provider credentials from the environment; needs an operator credential policy. |
| #995 | Non-Human Agent Identity | strengthened | Nesting Lease tokens are short-lived Ed25519 capability tokens (`hub-cap:v1:`) carrying non-empty `sub`, root/task IDs, depth, valid route, allowed tools, `iat`/`exp`; standalone verification rejects malformed, future-issued, non-positive-lifetime, and expired claims. Tool allowlisting is enforced inside the MCP `tools/call` handler and for JSON-RPC batch arrays, with lease-token parity in the headless daemon; tokens remain revocable and hash-only in memory. Tests in `src/core/controlPlane.test.ts`, `src/core/runnerGovernance.test.ts`. |
| #948 | Role/Model Matrix | covered | Catalog-backed role profiles and tier/effort resolution in `src/core/orchestrationConfig.ts`, `src/core/routingDecision.ts`; tested in `src/core/orchestrationConfig.test.ts`, `src/core/routingDecision.test.ts`. |
| #944 | VCR Cassette Replay & Crash Recovery | partial — deferred | Worker-run recovery on startup and checkpoints are covered (`src/core/store.ts`, `src/core/runnerGovernance.test.ts`, `src/core/mFeatures.test.ts`); no recorded VCR cassette replay or idempotency-key crash-resume contract. |
| #990 | Guardrail gate comment reference | N/A | Appears only in the reference code comment, with no separate prose requirement in the proposal. |

## New module reference

- `src/core/perimeter.ts` — local Host/Origin perimeter policy and middleware.
- `src/core/capabilityTokens.ts` — Ed25519 signed, domain-separated capability token encode/verify helpers.
- `src/core/mcpToolLock.ts` — canonical MCP tool schema hashing, lockfile validation, and fail-closed verification.
- `config/mcp-lock.json` — checked-in lock manifest for all 27 registered MCP tools.
- `scripts/generate-mcp-lock.ts` — reviewed regeneration command (`npm run mcp-lock`).
- `src/core/controlPlane.test.ts` — seam tests for all four strengthened controls.

## Review remediation record (2026-12-16)

Full fan-out review (security boundaries, MCP lock, tests/docs, integration) plus a fresh-context verifier produced concrete findings; every accepted P0/P1/P2 finding was fixed with a seam test. Three independent elder advisors gave best-of-3 advice on hard decisions:

- **Perimeter policy (2/3 majority):** explicit `AGENT_HUB_ALLOWED_HOSTS`; wildcard binds add no hosts; `Origin: null` limited to safe public MCP App static GET/HEAD; exact-match CORS/preflight for configured origins only. Dissent (1/3): skip CORS and document cross-origin API as unsupported; the majority implementation still never grants null-origin API access.
- **MCP lock architecture (3/3):** full SDK-advertised definition hashing, protocol-boundary enforcement, eager startup validation, module-relative lock lookup, and copying the lock artifact into `dist-server/config/`.
- **Federation SSRF (2/3 majority):** implement socket-level DNS pinning with redirect refusal, expanded reserved/NAT64/6to4 ranges, and a shared DNS/connect/body deadline now. Dissent (1/3): defer pinned transport and ship redirect refusal, timeout budget, and blocklist expansion; majority implementation closes the remaining DNS TOCTOU gap instead of documenting it.
- **Also remediated:** JSON-RPC batch Nesting Lease allowlist bypass, headless daemon lease-token parity, capability-claim validation gaps, MCP listener/session leak on failed registration, `APP_URL` headless parity, port-80 loopback Origin normalization, and stale architecture/runbook wording.

Residual limits after remediation: the OS resolver is trusted at resolution time; a public peer can proxy to internal services; redirect-reliant peers must update their URL; MCP lock pins advertised definitions, not handler code; resources/prompts remain outside the lock; and documented deferred matrix rows remain deferred.
