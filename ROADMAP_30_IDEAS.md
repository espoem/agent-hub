# Roadmapa rozšíření Agent Hubu — 30 funkčních nápadů (Rada 4 agentů)

Tento dokument obsahuje **30 konkrétních funkčních nápadů** na další rozvoj multi-harness koordinátoru agentů (**Agent Hub**). Každý nápad nezávisle ohodnotila **Rada 4 specializovaných agentů** na škále **1–10** ze dvou pohledů:

- **Důležitost (`D`)** — jak zásadně funkce zlepšuje spolehlivost fallbacků, přechody mezi harnessy (`agy`, `claude`, `opencode`, `pi`, `copilot`), jednotnou paměť, logování nebo bezpečnost.
- **Proveditelnost (`P`)** — jak čistě a realisticky lze funkci postavit na stávajícím stacku (TypeScript, Node.js 26 + `node:sqlite`, MCP / MCP Apps, A2A, ACP, SolidJS 2.x).
- **Prioritní skóre (`Skóre`)** = `0.6 × Důležitost + 0.4 × Proveditelnost`.

## Členové rady 4 agentů

| Agent v radě | Role a optika hodnocení |
| :--- | :--- |
| **1. Architekt systémů** (`Arch`) | Čistota vrstev, deterministické fallbacky, přenositelnost stavu napříč harnessy. |
| **2. Bezpečnostní inženýr** (`Sec`) | OS sandbox, ochrana tajemství, auditovatelnost a human-in-the-loop schvalování. |
| **3. DX & Harness integrátor** (`DX`) | Pohodlí vývojáře napříč `agy`, `claude`, `opencode`, `pi`, `copilot`, editory a MCP Apps. |
| **4. FinOps & Výkonnostní analytik** (`Fin`) | Řízení kvót, latence (TTFT), tokenová efektivita a cena provozu. |

---

## Souhrnné pořadí podle důležitosti a proveditelnosti (všech 30/30 položek `S` + `M` + `L` implementováno)

| # | ID | Funkční nápad | Kategorie | Důležitost | Proveditelnost | Skóre | Náročnost | Stav | Hlasy rady (D/P: Arch · Sec · DX · Fin) |
| :-: | :--- | :--- | :--- | :-: | :-: | :-: | :-: | :-: | :--- |
| **1** | `IDEA-01` | Automatická detekce vyčerpání kvót a prediktivní pre-handoff | Routing & Fallback | **9.3** | **9.3** | **9.30** | S | **Hotovo** | 9.6/9.4 · 8.2/9.0 · 9.8/9.2 · 9.7/9.5 |
| **2** | `IDEA-02` | Jednotný Checkpoint & Replay z logu událostí | Handoff & Paměť | **9.3** | **8.6** | **9.02** | M | **Hotovo** | 9.8/8.6 · 8.8/8.5 · 9.7/8.4 · 8.7/8.7 |
| **3** | `IDEA-06` | Kontextová komprese (Semantic Compaction) při handoffu | Handoff & Paměť | **8.9** | **9.0** | **8.94** | S | **Hotovo** | 8.9/9.1 · 7.8/9.0 · 9.1/8.8 · 9.6/9.1 |
| **4** | `IDEA-05` | Sekretový filtr a DLP guard v logu událostí i paměti | Bezpečnost & Sandbox | **8.7** | **9.3** | **8.94** | S | **Hotovo** | 8.8/9.4 · 9.9/9.3 · 8.1/9.2 · 8.0/9.3 |
| **5** | `IDEA-03` | FTS5 + vektorový hybridní vyhledávač v jednotné paměti | Handoff & Paměť | **9.0** | **8.8** | **8.92** | M | **Hotovo** | 9.2/8.8 · 8.4/9.1 · 9.3/8.7 · 8.9/8.6 |
| **6** | `IDEA-08` | Automatický generátor konfigurací pro 6+ harnessů (CLI sync) | MCP & Harnessy | **8.6** | **9.4** | **8.92** | S | **Hotovo** | 8.4/9.5 · 7.9/9.2 · 9.8/9.6 · 8.1/9.4 |
| **7** | `IDEA-04` | Interaktivní MCP App Diff & Approval Widget přímo v chatu | MCP & Harnessy | **9.0** | **8.7** | **8.88** | M | **Hotovo** | 8.9/8.8 · 9.3/8.7 · 9.7/8.5 · 7.9/8.6 |
| **8** | `IDEA-07` | Konfigurovatelné fallback profily podle typu úlohy (Routing Policy DSL) | Routing & Fallback | **9.0** | **8.6** | **8.84** | M | **Hotovo** | 9.1/8.7 · 9.2/8.6 · 8.7/8.5 · 9.0/8.8 |
| **9** | `IDEA-14` | Lokální LLM fallback vrstva (Ollama / LM Studio / llama.cpp) | Routing & Fallback | **8.6** | **9.2** | **8.84** | S | **Hotovo** | 8.4/9.3 · 9.0/9.2 · 8.2/9.1 · 8.8/9.3 |
| **10** | `IDEA-10` | Rozpočtové stropy a FinOps alarmy (denní/týdenní limity na harness) | Observabilita & FinOps | **8.5** | **9.2** | **8.78** | S | **Hotovo** | 8.1/9.2 · 7.6/9.0 · 8.4/9.1 · 9.8/9.4 |
| **11** | `IDEA-09` | Automatická verifikační brána (Test & Lint Gate) před INPUT_REQUIRED | Bezpečnost & Sandbox | **8.9** | **8.5** | **8.74** | M | **Hotovo** | 9.3/8.5 · 8.9/8.6 · 9.2/8.4 · 8.2/8.3 |
| **12** | `IDEA-16` | Synchronizace projektových instrukcí (AGENTS.md / CLAUDE.md / copilot-instructions) | MCP & Harnessy | **8.3** | **9.4** | **8.74** | S | **Hotovo** | 8.2/9.4 · 7.8/9.2 · 9.4/9.5 · 7.6/9.3 |
| **13** | `IDEA-11` | OpenTelemetry (OTLP) export z jednotného logu událostí | Observabilita & FinOps | **8.4** | **9.0** | **8.64** | S | **Hotovo** | 8.5/9.1 · 8.0/8.9 · 8.2/8.9 · 9.0/9.0 |
| **14** | `IDEA-12` | Adaptivní řazení fallback řetězce podle živé úspěšnosti a TTFT | Routing & Fallback | **8.6** | **8.6** | **8.60** | M | **Hotovo** | 8.8/8.4 · 7.5/8.8 · 8.6/8.5 · 9.3/8.6 |
| **15** | `IDEA-21` | Sémantická cache pro read-only dotazy role `scout` | Observabilita & FinOps | **8.3** | **8.9** | **8.54** | S | **Hotovo** | 7.9/8.9 · 7.5/8.8 · 8.5/8.9 · 9.4/9.1 |
| **16** | `IDEA-24` | Knihovna znovupoužitelných Prompt & Workflow šablon (MCP Prompts) | Kolaborace & Workflow | **8.0** | **9.3** | **8.52** | S | **Hotovo** | 7.7/9.3 · 7.8/9.1 · 8.9/9.4 · 7.4/9.2 |
| **17** | `IDEA-23` | Zdravotní sonda (Active Health Probe) pro HALF-OPEN breakery a warm démony | Routing & Fallback | **8.0** | **9.0** | **8.40** | S | **Hotovo** | 8.0/9.1 · 7.4/9.0 · 8.3/9.0 · 8.2/8.8 |
| **18** | `IDEA-18` | Životní cyklus paměti: TTL, verze, detekce zastaralých faktů | Handoff & Paměť | **8.5** | **8.2** | **8.38** | M | **Hotovo** | 8.7/8.2 · 8.1/8.3 · 8.6/8.0 · 8.4/8.2 |
| **19** | `IDEA-20` | Kryptograficky zřetězený auditní log (Hash-Chain Tamper Evidence) | Bezpečnost & Sandbox | **7.7** | **9.4** | **8.38** | S | **Hotovo** | 7.6/9.4 · 9.2/9.5 · 7.0/9.2 · 7.2/9.4 |
| **20** | `IDEA-13` | Selektivní aplikace hunků (Hunk-Level Patch Review) | Bezpečnost & Sandbox | **8.5** | **8.1** | **8.34** | M | **Hotovo** | 8.3/8.0 · 9.1/8.1 · 9.2/7.9 · 7.4/8.2 |
| **21** | `IDEA-15` | Detekce konfliktů při paralelních git worktree úlohách | Bezpečnost & Sandbox | **8.5** | **8.1** | **8.34** | M | **Hotovo** | 8.9/8.1 · 8.4/8.2 · 8.8/8.0 · 7.8/8.3 |
| **22** | `IDEA-27` | Export a import přenosného balíčku paměti (Encrypted Memory Bundle) | Handoff & Paměť | **7.8** | **9.0** | **8.28** | S | **Hotovo** | 7.5/9.0 · 8.5/8.8 · 8.1/8.9 · 7.0/9.1 |
| **23** | `IDEA-22` | Obousměrná MCP Resource Subscriptions pro živé sdílení stavu | MCP & Harnessy | **8.3** | **8.1** | **8.22** | M | **Hotovo** | 8.6/8.0 · 7.8/8.2 · 8.8/7.8 · 8.1/8.4 |
| **24** | `IDEA-25` | Benchmark & A/B evaluační režim (Shadow Run mezi harnessy) | Observabilita & FinOps | **8.2** | **7.9** | **8.08** | M | **Hotovo** | 8.2/7.9 · 7.5/8.0 · 8.4/7.8 · 8.6/7.7 |
| **25** | `IDEA-17` | Hierarchický DAG orchestrátor (Plánovač -> Paralelní sub-úkoly -> Integrátor) | Kolaborace & Workflow | **8.8** | **6.9** | **8.04** | L | **Hotovo** | 9.4/6.8 · 8.2/6.7 · 9.0/7.0 · 8.5/6.9 |
| **26** | `IDEA-26` | Plánovač autonomních úloh na pozadí (Cron & Git Hook Triggers) | Kolaborace & Workflow | **7.9** | **8.2** | **8.02** | M | **Hotovo** | 7.8/8.4 · 8.0/8.0 · 8.2/8.3 · 7.7/8.2 |
| **27** | `IDEA-30` | Pluginový SDK pro vlastní harness adaptéry a komunitní strategie | MCP & Harnessy | **8.0** | **7.7** | **7.88** | M | **Hotovo** | 8.4/7.7 · 7.6/7.4 · 8.5/7.9 · 7.5/7.8 |
| **28** | `IDEA-19` | Síťová karanténa v OS sandboxu (allowlist domén na úrovni role) | Bezpečnost & Sandbox | **8.0** | **7.4** | **7.76** | M | **Hotovo** | 8.0/7.4 · 9.7/7.2 · 7.2/7.1 · 7.3/7.8 |
| **29** | `IDEA-28` | Federace více instancí Agent Hubu přes A2A (Team / Remote Workers) | Kolaborace & Workflow | **8.3** | **6.5** | **7.58** | L | **Hotovo** | 8.6/6.5 · 8.4/6.2 · 7.9/6.6 · 8.3/6.8 |
| **30** | `IDEA-29` | Konfigurovatelný Sandbox backend (`srt`, Microsandbox microVM, Docker/Podman, Seatbelt, bwrap) | Bezpečnost & Sandbox | **8.7** | **8.2** | **8.50** | L | **Hotovo** | 8.8/8.2 · 9.6/8.5 · 8.5/8.1 · 7.8/8.0 |

---

## Navazující dokumentace a Think Tank — Kolo 2

- **Think Tank — Kolo 2 (30 produkčních nápadů `PROD-01` až `PROD-30`)**: [`docs/THINK_TANK_ROUND_2.md`](docs/THINK_TANK_ROUND_2.md)
- **Dokumentace architektury (6 Mermaid diagramů)**: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- **Provozní SRE Runbook (`INC-01` až `INC-08`)**: [`docs/RUNBOOK.md`](docs/RUNBOOK.md)
- **Uživatelský návod**: [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md)
- **Rada 5 & Rada 7 UX / User Stories**: [`COUNCIL_5_UX_STORIES.md`](COUNCIL_5_UX_STORIES.md)
