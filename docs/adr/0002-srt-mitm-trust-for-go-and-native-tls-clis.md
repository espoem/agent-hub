# ADR-0002: srt MITM trust for Go and Security-framework CLIs

- **Status:** Superseded by [ADR-0015](0015-one-isolation-decided-by-the-hub.md), which removes the sandbox backends and network policies
- **Date:** 2026-12-09
- **Scope:** `src/core/sandbox.ts`, `src/core/runner.ts`, `config/agents.json`

## Context

`srt` (`@anthropic-ai/sandbox-runtime` 0.0.83) terminates TLS in-process and points the sandboxed process at a bundle containing its MITM CA plus the host roots through environment variables (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, ...). Node and Bun clients honor that bundle. `agy` (Go) and `copilot` (native-tls) validate through the macOS Security framework and `trustd`, which the sandbox denies by default, so both rejected the CA (`OSStatus -26276` for agy). srt documents `enableWeakerNetworkIsolation` as the supported knob: it allows `com.apple.trustd.agent` and warns that this opens a potential data-exfiltration vector through trustd.

## Decision

Add a per-backend `enableWeakerNetworkIsolation` flag, plumbed through `wrapWithSandbox`, `buildSrtSettings`, and `POST /api/sandbox/preview`. Enable it only for the two backends that need it (`antigravity`, `copilot`), never globally.

Live smoke on 2026-12-09 under faithful srt settings generated from the shipped backend config: `agy -p` and `copilot -p` both exited 0 and answered `PONG` with the flag; both failed TLS before it.

## Consequences

- trustd agent access is reachable for those two CLIs only. The exfiltration trade-off is accepted for them and documented here.
- If a CLI changes its TLS stack, or trustd access becomes unacceptable, remove the backend from isolated chains instead of widening the setting.
