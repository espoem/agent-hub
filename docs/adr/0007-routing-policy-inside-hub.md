# Routing policy lives inside Agent Hub, not in a restored skill

The standalone `orchestrating` skill was retired on 2026-12-11 after Agent Hub passed its Parity Exit Gate, but the gate verified transport and dispatch structure, not routing judgment: `delegate_role` accepts no tier, domain, or preferred runtime, DAG nodes carry only a role string, and `coordinate` auto mode defaults to scout/implementer. The skill's policy knowledge (pattern selection, tier promotion, cross-family review, per-runtime fallbacks) therefore had no home, and roots bypassed the hub with native subagents. We decided to move that policy into the hub itself — deterministic routing rules plus a bounded classifier branch, recorded in the Provenance Ledger — rather than restore the skill, because a policy that lives only in a root prompt is invisible to audit, tests, and every harness that does not load the skill.

## Decisions

- **Domain routing**: callers may pass a `domain` label from a closed set (`security`, `ui`, `data-migration`, `backend-api`, `research-docs`, `testing`); absence means role defaults, never a free-form string. When no label is supplied, a classifier branch may fill it in: a local lexical classifier over label exemplars (deterministic, offline, millisecond-scale) plus an optional model classifier that runs only when its backend is healthy. The branch is fail-open with a 2.5 s budget, no retry, a circuit breaker after 3 failures, and a 15-minute result cache; any timeout, breaker trip, or out-of-set answer falls back to role defaults, and the outcome is written to the Provenance Ledger. Verified on this workstation 2026-12-15: `agy` with gemini-4-hydrogen classified 3/3 sample tasks in 7.5 s, OpenCode Go free model 3/3 in 3.4 s (both too slow to run unbounded per dispatch, hence the budget), OpenRouter inference returns HTTP 403 key-limit in 0.25 s, and no Google API key is present in the environment.
- **Pattern selection**: deterministic rules over dispatch signals (`task_type`, declared lane ownership, `eval_cmd`, high-risk triggers, target files) select the orchestration pattern; the `dispatcher` role is consulted only for a single dispatch whose signals are ambiguous. This ports the archived `patterns.md` / `delegation-policy.md` tables into code where golden fixtures can pin them.
- **Configuration source of truth**: the TypeScript Model Catalog and role profiles in `orchestrationConfig.ts` are authoritative because they are type-checked. `config/agents.json` keeps only operator overrides (backend binaries, quotas, sandbox, allowed roots) and is validated against the TypeScript catalog at daemon start and in tests; drift fails closed instead of silently changing dispatch.
- **Capability probe**: health reporting must reflect auth validity and model availability (auth status / model-list metadata, cached 15 minutes), not mere binary existence, and must agree with circuit-breaker state so a green probe never masks an unavailable model.

## Considered Options

- Restoring a thin `orchestrating` skill as a policy overlay over the hub. Rejected: it re-creates the invisible-to-audit layer that caused the bypass, and roots that skip loading it get no policy at all.
- Model-only domain classification per dispatch. Rejected: measured CLI latency (3–8 s) exceeds any safe synchronous budget against an unavailable API, which is exactly the stall the caller raised; the 2.5 s fail-open budget with breaker and cache is the compromise.
- `config/agents.json` as the authoritative catalog with TypeScript validation. Rejected by the operator in favor of typed definitions; JSON remains for machine-specific operator overrides only.
- A real inference ping per backend in the capability probe. Rejected: it burns quota for signal that auth/model-list metadata plus breaker state already provides.

## Consequences

- Routing inputs (`tier`, `domain`, preferred runtime/model) become part of the dispatch contract on `delegate_role`, DAG nodes, and `coordinate`, and every resolved decision is replayable from the Provenance Ledger.
- The archived skill under `~/.agents/archive/orchestrating/` stays an archive and golden-fixture oracle; no runtime path may depend on it.
- Startup and test validation now fail closed on catalog/config drift, so model changes require editing the typed catalog (and operator overrides only where machines differ).
