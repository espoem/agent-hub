# Think Tank — Kolo 2: 30 produkčních nápadů na vylepšení a rozšíření Agent Hubu

Po kompletním dokončení všech **30/30 položek v1 roadmapy** (`IDEA-01` až `IDEA-30` napříč skupinami `S`, `M` i `L`, včetně konfigurovatelného sandboxu pro `srt` a `microsandbox`, DAG orchestrátoru a A2A federace) provedla **Rada 4 produkčních agentů** druhé kolo think tanku zaměřené čistě na **produkční provoz, vysokou dostupnost (HA), zero-trust bezpečnost, enterprise governance a škálování**.

- **Důležitost (`D`)** — dopad na produkční spolehlivost, bezpečnost, auditovatelnost nebo týmovou adopci (1–10).
- **Proveditelnost (`P`)** — čistota implementace na stacku Node.js >= 26, TypeScript, Express 5, MCP/A2A/ACP a SolidJS 2.x (1–10).
- **Prioritní skóre (`Skóre`)** = `0.6 × Důležitost + 0.4 × Proveditelnost`.

## Členové Rady 4 produkčních agentů

| Agent v radě | Role a optika hodnocení |
| :--- | :--- |
| **1. Architekt spolehlivosti (`HA`)** | Odolnost proti výpadkům, idempotence, replikace dat a zero-downtime nasazení. |
| **2. Bezpečnost, RBAC & Compliance (`Sec`)** | Zero-trust identita (mTLS/OIDC), policy-as-code firewall, audity SOC 2 / ISO 27001 / EU AI Act. |
| **3. SRE & Platform inženýr (`SRE`)** | SLO/error budgety, chaos testy, warm microVM fondy a provozní runbooky. |
| **4. Produkt & Enterprise FinOps (`Fin`)** | Chargeback na PR/týmy, nativní CI/PR integrace, deterministické regrese a týmová adopce. |

---

## Souhrnné pořadí 30 produkčních nápadů (`PROD-01` až `PROD-30`)

| # | ID | Produkční nápad | Kategorie | D | P | Skóre | Rozsah | Cílová vrstva |
| :-: | :--- | :--- | :--- | :-: | :-: | :-: | :-: | :--- |
| **1** | `PROD-03` | Automatické zálohování SQLite WAL (Online Backup API + PITR snapshoty) | Produkční spolehlivost & HA | **9.2** | **9.2** | **9.20** | S | `src/core/store.ts` · `src/cli/hub.ts` |
| **2** | `PROD-01` | Zero-Downtime Hot-Reload konfigurace s atomickým rollbackem | Produkční spolehlivost & HA | **9.1** | **9.4** | **9.22** | S | `src/core/store.ts` · `server.ts` |
| **3** | `PROD-02` | Idempotentní klíče úloh a Dead-Letter Queue (DLQ) pro selhané běhy | Produkční spolehlivost & HA | **9.1** | **9.1** | **9.10** | S | `src/core/taskService.ts` · `src/core/store.ts` |
| **4** | `PROD-07` | Webhook & ChatOps notifikace incidentů a schválení (Slack / Teams / PagerDuty) | Observabilita, SLO & FinOps | **9.0** | **9.2** | **9.08** | S | `src/core/taskService.ts` · `server.ts` |
| **5** | `PROD-06` | SLO & Error-Budget Burn-Rate alerting pro role a harnessy | Observabilita, SLO & FinOps | **8.9** | **9.2** | **9.02** | S | `src/core/finops.ts` · `server.ts` |
| **6** | `PROD-11` | Strukturované výstupy (JSON Schema Enforcement + auto-repair smyčka) | Orchestrace & Distribuce | **8.8** | **9.1** | **8.92** | S | `src/core/runner.ts` · `src/core/dag.ts` |
| **7** | `PROD-12` | Automatický SBOM, kontrola zranitelností a licencí na agent diffu | Bezpečnost, RBAC & Compliance | **8.7** | **9.0** | **8.82** | S | `src/core/patchReview.ts` · `src/core/taskService.ts` |
| **8** | `PROD-08` | GitHub / GitLab PR Bot a nativní Check-Run brána | DX, Enterprise Integrace & Governance | **9.0** | **8.6** | **8.84** | M | `src/transports/` · `src/core/patchReview.ts` |
| **9** | `PROD-14` | Deterministický Replay Regression Harness pro CI (Golden Tasks) | DX, Enterprise Integrace & Governance | **9.0** | **8.5** | **8.80** | M | `src/core/*.test.ts` · `src/cli/hub.ts` |
| **10** | `PROD-20` | Chaos Engineering & Fault-Injection sada pro fallbacky a breakery | Produkční spolehlivost & HA | **8.6** | **9.0** | **8.76** | S | `src/core/runner.ts` · `src/core/federation.ts` |
| **11** | `PROD-04` | Prompt Injection & Tool-Call Policy Firewall (OPA / Declarative Guard) | Bezpečnost, RBAC & Compliance | **9.1** | **8.2** | **8.74** | M | `src/core/security.ts` · `src/core/policies.ts` |
| **12** | `PROD-28` | Generátor Compliance Evidence balíčků (SOC 2 / ISO 27001 / EU AI Act) | Bezpečnost, RBAC & Compliance | **8.5** | **9.1** | **8.74** | S | `src/core/security.ts` · `src/core/tosCompliance.ts` |
| **13** | `PROD-05` | Hardware-backed Secret Broker (OS Keychain / Vault / 1Password CLI) | Bezpečnost, RBAC & Compliance | **8.9** | **8.5** | **8.74** | M | `src/core/security.ts` · `src/core/federation.ts` |
| **14** | `PROD-13` | FinOps Chargeback & atribuce nákladů na git větev, PR a tým | Observabilita, SLO & FinOps | **8.2** | **9.3** | **8.64** | S | `src/core/finops.ts` · `src/core/store.ts` |
| **15** | `PROD-24` | Air-Gapped Enterprise režim a lokální registr modelů (vLLM / Ollama Pool) | Sandbox & Izolace v2 | **8.8** | **8.3** | **8.60** | M | `src/core/runner.ts` · `src/core/sandbox.ts` |
| **16** | `PROD-18` | Podepsané kotvení auditního logu a WORM export (S3 Object Lock / Sigstore) | Bezpečnost, RBAC & Compliance | **8.6** | **8.4** | **8.52** | M | `src/core/security.ts` · `src/core/store.ts` |
| **17** | `PROD-23` | Per-Tenant Fair-Share plánovač fronty a adaptivní backpressure | Orchestrace & Distribuce | **8.7** | **8.3** | **8.54** | M | `src/core/taskService.ts` · `src/core/scheduler.ts` |
| **18** | `PROD-10` | Warm Microsandbox Snapshot Pool (sub-300ms start microVM) | Sandbox & Izolace v2 | **9.0** | **7.8** | **8.52** | M | `src/core/sandbox.ts` · `src/core/runner.ts` |
| **19** | `PROD-21` | Canary nasazení a Shadow Traffic pro změny v agents.json a politikách | Produkční spolehlivost & HA | **8.7** | **8.1** | **8.46** | M | `src/core/runner.ts` · `src/core/policies.ts` |
| **20** | `PROD-19` | Interaktivní DAG Canvas s pozastavením, úpravou a znovuspouštěním uzlu | Orchestrace & Distribuce | **8.6** | **8.3** | **8.48** | M | `src/core/dag.ts` · `DagOrchestratorPanel.tsx` |
| **21** | `PROD-15` | mTLS & SPIFFE/SPIRE vzájemná autentizace pro A2A Federaci | Bezpečnost, RBAC & Compliance | **8.7** | **8.0** | **8.42** | M | `src/core/federation.ts` · `src/transports/a2aHttp.ts` |
| **22** | `PROD-22` | Egress Proxy účtování a přesná telemetrie tokenů pro srt sandbox | Sandbox & Izolace v2 | **8.7** | **8.0** | **8.42** | M | `src/core/sandbox.ts` · `src/core/finops.ts` |
| **23** | `PROD-26` | Session Recording & Time-Travel Debugger pro běhy agentů | Observabilita, SLO & FinOps | **8.7** | **8.1** | **8.46** | M | `src/core/store.ts` · `EventLogView.tsx` |
| **24** | `PROD-17` | Dynamický AST Context Budgeter (chytré ořezávání zdrojových souborů) | Orchestrace & Distribuce | **8.5** | **8.3** | **8.42** | M | `src/core/runner.ts` · `src/core/sync.ts` |
| **25** | `PROD-25` | Knihovna vlastních evaluačních brán (LLM-as-a-Judge & Rubric Gate) | DX, Enterprise Integrace & Governance | **8.5** | **8.4** | **8.46** | M | `src/core/plugins.ts` · `src/core/taskService.ts` |
| **26** | `PROD-09` | RBAC, Multi-Tenant Workspaces a OIDC / SSO autentizace | Bezpečnost, RBAC & Compliance | **9.2** | **7.5** | **8.52** | L | `server.ts` · `src/core/store.ts` |
| **27** | `PROD-16` | Externí HA úložiště (PostgreSQL / LibSQL-Turso adaptér) s čtecími replikami | Produkční spolehlivost & HA | **9.2** | **7.5** | **8.52** | L | `src/core/store.ts` |
| **28** | `PROD-30` | Kubernetes Operator & Helm Chart pro škálovatelné A2A Worker Pooly | Produkční spolehlivost & HA | **8.9** | **7.6** | **8.38** | L | `deploy/helm` · `src/transports/a2aHttp.ts` |
| **29** | `PROD-29` | Obousměrný LSP & IDE Diagnostics Bridge pro MCP/ACP klienty | DX, Enterprise Integrace & Governance | **8.1** | **7.9** | **8.02** | M | `src/transports/mcpServer.ts` · `acpStdio.ts` |
| **30** | `PROD-27` | Multi-Region A2A Geo-Routing s výběrem peeru podle latence a zatížení | Orchestrace & Distribuce | **8.7** | **7.2** | **8.10** | L | `src/core/federation.ts` · `src/core/runner.ts` |

*(Přesné strojové řazení podle kompozitního skóre se stejnými daty je synchronizováno v `src/core/thinkTankRound2Data.ts` a interaktivně dostupné v rozhraní v sekci **Roadmapa → Think Tank — Kolo 2**.)*

---

## Doporučené vlny produkční implementace (v2.1 – v3.0)

### Vlna v2.1 — Okamžité produkční pojistky (`S`, 9 položek)
- **Spolehlivost**: `PROD-01` (Hot-Reload + rollback), `PROD-02` (Idempotency-Key + DLQ), `PROD-03` (Online SQLite Backup + PITR), `PROD-20` (Chaos Fault-Injection).
- **Observabilita & FinOps**: `PROD-06` (SLO & Burn-Rate alerting), `PROD-07` (Slack/Teams/PagerDuty Webhooky), `PROD-13` (Chargeback na PR/větev).
- **Bezpečnost & Determinismus**: `PROD-11` (JSON Schema + auto-repair), `PROD-12` (SBOM/CVE/Licence gate), `PROD-28` (Compliance Evidence balíček).

### Vlna v2.2 — Bezpečnostní, sandboxové a týmové zrání (`M`, 16 položek)
- **Zero-Trust & Sandbox**: `PROD-04` (Prompt Injection & Policy Firewall), `PROD-05` (Vault/Keychain Secret Broker), `PROD-10` (Warm Microsandbox Snapshot Pool), `PROD-15` (mTLS/SPIFFE pro A2A), `PROD-18` (WORM auditní kotvení), `PROD-22` (srt Egress Telemetry), `PROD-24` (Air-Gapped režim).
- **Workflow & Kvalita**: `PROD-08` (GitHub/GitLab PR Bot), `PROD-14` (CI Replay Regression Harness), `PROD-17` (AST Context Budgeter), `PROD-19` (Interaktivní DAG Canvas), `PROD-21` (Canary/Shadow Traffic), `PROD-23` (Fair-Share Queue), `PROD-25` (Rubric Gate), `PROD-26` (Time-Travel Debugger), `PROD-29` (LSP Diagnostics Bridge).

### Vlna v3.0 — Enterprise Cluster & Multi-Region (`L`, 4 položky)
- `PROD-09` (RBAC + OIDC/SSO Multi-Tenant), `PROD-16` (PostgreSQL / LibSQL HA adaptér), `PROD-30` (Kubernetes Operator + Helm Chart), `PROD-27` (Multi-Region A2A Geo-Routing).
