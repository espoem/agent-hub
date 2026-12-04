# Dokumentace architektury — Agent Hub Coordinator

Tento dokument popisuje kompletní systémovou architekturu **Agent Hub Coordinatoru (v2.0)** — lokálního i federovatelného multi-harness koordinátoru pro `Claude Code`, `Google Antigravity` (včetně MCP Apps), `OpenCode`, `Pi Agent`, `GitHub Copilot`, `Zed (ACP)` a lokální modely (`Ollama` / `LM Studio` / `llama.cpp`).

---

## 1. Architektonické principy

1. **Zero-Implicit-State disciplína** — Veškerý provozní stav (úkoly, breakery, kvóty, politiky, sandbox konfigurace, DAG běhy, federovaní peeři, sdílená paměť) je perzistován v `node:sqlite` (režim WAL) a validován přes Zod v4 schémata.
2. **ToS-Safe by Default** — Modul `src/core/tosCompliance.ts` hlídá podmínky použití každého harnessu. Výchozí režim `cross-harness-official-cli` umožňuje koordinaci odlišných neupravených oficiálních CLI binárek (včetně `agy -p` jako subagenta dle aktualizované Clause 6, ACP a MCP Apps) přes per-vendor FIFO frontu (max 1 souběžné volání / vendor), blokuje raw model proxy / extrakci OAuth tokenů a bezobslužný `cron` / `git-hook` bez API klíče; pro podnikové nasazení je dostupný režim `strict-api-only`.
3. **Defense-in-Depth pro úpravy kódu** — Role `coder` a izolované úlohy kombinují dočasný `git worktree`, konfigurovatelný sandbox (`srt`, `microsandbox`, `docker`, `podman`, `bwrap`, `seatbelt`), automatický Test & Lint Gate, detekci worktree konfliktů a povinný human-in-the-loop review (včetně selektivní aplikace hunků).
4. **Singleton daemon a tenké bridge klienty** — Express 5 server na jednotném portu `3000` (lokálně vázaný na `127.0.0.1`) si atomicky zamkne `daemon.lock` (`O_CREAT | O_EXCL`, práva `0600`), takže na stroji běží vždy nejvýše jedna centrální instance sdílející jednu FIFO frontu, `WarmPool` a `CronScheduler`. Všechny MCP harnessy používají výhradně `agent-hub-http`, a i stdio klienti (`--mcp`, `--acp`) fungují jako tenké bridge procesy napojené na jediný HTTP daemon (s jeho automatickým spuštěním).

---

## 2. Celková architektura a vrstvy systému

```mermaid
flowchart TB
  subgraph Clients["Klientské harnessy a rozhraní"]
    CC["Claude Code"]
    AGY["Google Antigravity (+ MCP Apps)"]
    OC["OpenCode"]
    PI["Pi Agent"]
    COP["GitHub Copilot / VS Code"]
    ZED["Zed (ACP stdio)"]
    WEB["SolidJS 2.x Web UI"]
  end

  subgraph Transports["Transportní vrstva (server.ts + src/transports)"]
    MCP["MCP Streamable HTTP (/mcp) & stdio"]
    A2A["A2A HTTP + SSE (/a2a, /.well-known/agent-card.json)"]
    ACP["ACP JSON-RPC stdio"]
    REST["REST API + Live SSE (/api/*)"]
  end

  subgraph Core["Orchestrační jádro (src/core)"]
    TS["taskService + Routing Policy DSL"]
    TOS["ToS Compliance Guard"]
    RUN["Runner + EWMA + Circuit Breaker + Warm Pool"]
    DAG["DAG Orchestrátor (Kahn + paralelní vlny)"]
    FED["A2A Federace (HTTPS + authEnvVar)"]
    MEM["Paměť (FTS5 + vektor + TTL + Handoff + .ahub)"]
    FIN["FinOps rozpočty + Scout Cache + OTLP"]
    SEC["DLP Guard + SHA-256 Hash-Chain + Patch Gate"]
    SCH["Cron / Git Hook Scheduler + Plugin SDK"]
  end

  subgraph Isolation["Izolace a Sandbox (src/core/sandbox.ts)"]
    WT["Git Worktree (izolované větve)"]
    SB["Sandbox: srt · microsandbox · docker · podman · bwrap · seatbelt"]
  end

  subgraph Storage["Perzistence (Node.js 26 node:sqlite)"]
    DB[("SQLite WAL (data/agent-hub.sqlite)")]
    CFG[("config/agents.json + plugins/")]
  end

  CC & AGY & OC & PI & COP --> MCP
  AGY -.->|"ext-apps widget"| REST
  ZED --> ACP
  WEB --> REST
  Clients -.->|"vzdálené huby"| A2A

  MCP & A2A & ACP & REST --> TS
  TS --> TOS --> RUN
  TS --> DAG --> RUN
  TS --> FED
  RUN --> MEM & FIN & SEC
  SCH --> RUN
  RUN --> WT --> SB
  Core --> DB
  Core --> CFG
```

### Mapa adresářů a klíčových modulů

| Cesta | Odpovědnost |
| :--- | :--- |
| `server.ts` | Express 5 HTTP singleton daemon (lockfile `daemon.lock`), Zod validace, Bearer auth pro `/mcp`, `/a2a` a `/api/*`, montáž Vite/dist UI. |
| `src/core/daemon.ts` | Atomický singleton lockfile (`0600`), auto-recovery mrtvých PID, `ensureDaemonRunning()`, `stopDaemon()`, přenosné cesty `AGENT_HUB_HOME` / `~/.agent-hub`. |
| `src/core/taskService.ts` | Centrální orchestrace úkolů: Routing Policy DSL, dispatch, Test & Lint Gate, selektivní aplikace hunků. |
| `src/core/runner.ts` | Exekuce strategií (`fallback`, `race`, `council`), adaptivní EWMA řazení, per-vendor FIFO fronta, Warm Pool, Shadow A/B benchmark. |
| `src/core/sandbox.ts` | Konfigurovatelný sandbox (`srt`, `microsandbox`, `docker`, `podman`, `bwrap`, `seatbelt`), live sondy, preview a úklid temp souborů. |
| `src/core/dag.ts` | Kahnův topologický plánovač, paralelní vlny, sdílená paměť a worktree rollback při selhání. |
| `src/core/federation.ts` | A2A multi-hub registrace, URL validace (HTTPS + zákaz cloud metadata), probe Agent Card a delegace s lokálním fallbackem. |
| `src/core/store.ts` | SQLite WAL úložiště (`node:sqlite`), FTS5 + vektorové hledání, SHA-256 hash-chain, breakery, kvóty, checkpointy. |
| `src/core/security.ts` | DLP redakce tajemství, SHA-256 hash-chain verifikace, AES-256-GCM šifrování `.ahub` balíčků paměti. |
| `src/core/tosCompliance.ts` | Per-harness ToS politika, audit konfigurace a runtime guard proti porušení podmínek účtu. |
| `src/transports/mcpServer.ts` | MCP Streamable HTTP server, MCP Prompts, Resource Subscriptions a MCP App (`ui://agent-hub/diff-review`). |
| `src/transports/stdioProxy.ts` | Tenký MCP stdio-to-HTTP bridge přeposílající JSON-RPC do centrálního HTTP daemona. |
| `src/transports/a2aHttp.ts` | A2A HTTP + SSE server a `/.well-known/agent-card.json`. |
| `src/transports/acpStdio.ts` | Agent Client Protocol (ACP) přes JSON-RPC stdio pro Zed/JetBrains (ve výchozím režimu bridge na centrální HTTP daemon). |
| `src/cli/hub.ts` | CLI rozhraní (`--start`, `--stop`, `--status`, `--mcp`, `--http`, `--acp`, `--sync-harnesses`, `--sync-instructions`, `--verify-chain`, `--health-probe`, `--stats`). |

---

## 3. Sekvenční diagram zpracování úkolu a fallbacku

```mermaid
sequenceDiagram
  autonumber
  participant U as Uživatel / Harness
  participant API as REST / MCP / A2A
  participant POL as Routing Policy & ToS Guard
  participant RUN as Runner (EWMA + Breaker)
  participant SB as Git Worktree + Sandbox
  participant GATE as Test & Lint Gate
  participant DB as SQLite WAL + Hash-Chain

  U->>API: dispatch(role, prompt, contextId, targetFiles)
  API->>POL: Vyhodnotit pravidla DSL + ToS Compliance
  alt Porušení ToS (např. cron/fanout na předplatném)
    POL-->>API: Blokace + důvod (tos_blocked)
    API-->>U: 400 / bezpečné zamítnutí bez volání CLI
  else Povoleno
    POL->>RUN: Efektivní role, izolace, síťová politika
    RUN->>DB: Kontrola Scout Cache, FinOps rozpočtu a kvót (>= 85 % pre-handoff)
    RUN->>DB: Načíst sdílenou paměť (FTS5 + hybrid) a handoff kapsli
    RUN->>SB: Vytvořit izolovaný worktree + obalit příkaz (srt / msb / container)
    SB-->>RUN: Výstup agenta + unified diff (při 429 -> breaker OPEN + fallback další agent)
    opt Izolovaný zápis (role coder / isolate=true)
      RUN->>GATE: Spustit test & lint nad worktree + detekce worktree konfliktů
      GATE-->>RUN: VerificationGateReport (pass/fail)
      RUN->>DB: Uložit úkol ve stavu INPUT_REQUIRED (čeká na review)
      API-->>U: Diff + Hunky (Web UI nebo MCP App widget)
      U->>API: review(approve / revise / reject, selectedHunks)
      API->>DB: Aplikovat schválené hunky + uklidit worktree + SHA-256 audit
    end
    API-->>U: Dokončený výsledek + OTLP traceId
  end
```

---

## 4. Stavové automaty úkolu a Circuit Breakeru

```mermaid
stateDiagram-v2
  state "Životní cyklus úkolu (TaskRecord)" as TaskSM {
    [*] --> queued
    queued --> running : Spuštění runneru
    running --> completed : Read-only / bez schválení OK
    running --> input_required : Izolovaný diff připraven (po Gate)
    running --> failed : Všichni agenti v řetězci selhali
    input_required --> completed : Schváleno (vše / vybrané hunky)
    input_required --> running : Revize se zpětnou vazbou
    input_required --> rejected : Zamítnuto + úklid worktree
    completed --> [*]
    rejected --> [*]
    failed --> [*]
  }

  state "Circuit Breaker agenta" as BreakerSM {
    [*] --> CLOSED
    CLOSED --> OPEN : failures >= failureThreshold (nebo 429/quota)
    OPEN --> HALF_OPEN : Uplynul exponenciální cooldown
    HALF_OPEN --> CLOSED : Úspěšný požadavek nebo Active Health Probe
    HALF_OPEN --> OPEN : Další selhání (2x cooldown až maxCooldownMs)
  }
```

---

## 5. Architektura konfigurovatelného Sandboxu (`srt` & `microsandbox`)

```mermaid
flowchart LR
  REQ["Příkaz agenta + workDir + NetworkPolicy"] --> CFG["Načtení SandboxRuntimeConfig z SQLite"]
  CFG --> MODE{"defaultMode / override"}
  MODE -->|"auto"| PROBE["probeSandboxBackends() podle autoPreference"]
  MODE -->|"srt"| SRT
  MODE -->|"microsandbox"| MSB
  MODE -->|"docker / podman"| CTR
  MODE -->|"bwrap"| BWRAP
  MODE -->|"seatbelt"| SBX
  MODE -->|"none"| NONE["Přímé spuštění bez sandboxu (shell: false)"]

  PROBE -->|"1. dostupný"| SRT["Anthropic srt"]
  PROBE -->|"2. dostupný"| MSB["Microsandbox (msb)"]
  PROBE -->|"3. dostupný"| BWRAP["Linux bwrap"]
  PROBE -->|"4. dostupný"| SBX["macOS sandbox-exec"]
  PROBE -->|"5./6. dostupný"| CTR["Docker / Podman"]

  SRT --> SRT_OUT["Dočasný srt-settings.json (allow/deny domény, denyRead ~/.ssh/.env) + cleanup() po exitu"]
  MSB --> MSB_OUT["msb run --image --cpus --memory --volume workDir:/workspace + Sandboxfile YAML náhled"]
  CTR --> CTR_OUT["--rm --cap-drop=ALL --read-only --security-opt no-new-privileges --network=none|bridge"]
```

---

## 6. Hierarchický DAG orchestrátor a A2A Multi-Hub Federace

```mermaid
flowchart TB
  OBJ["Komplexní zadání (DAG Objective)"] --> KAHN["validateAndPlanDag(): Kahnův topologický plánovač"]
  KAHN -->|"Cyklus / neznámá závislost"| ERR["Zamítnutí 400 před spuštěním"]
  KAHN -->|"Platný DAG"| W0["Vlna 0: Plánovač (architect / scout)"]
  W0 --> W1

  subgraph W1["Vlna 1: Paralelní podúkoly (ToS-safe kontrola fan-outu)"]
    N1["Uzel A (např. backend / scout)"]
    N2["Uzel B (např. testy / review)"]
  end

  W1 -->|"Selhání + abortOnFailure=true"| RB["Rollback: úklid všech worktree vln + status=rolled-back"]
  W1 -->|"Vše OK"| W2["Vlna 2: Integrátor (sloučení poznatků + sdílená paměť)"]

  N1 -.->|"Volitelná A2A federace"| FED{"assertSafeFederationUrl() HTTPS + bez cloud metadata"}
  FED -->|"Bearer z process.env[authEnvVar]"| REM["Vzdálený Agent Hub (/a2a tasks/send)"]
  REM -->|"Timeout / chyba"| LOC["Automatický lokální fallback (local runner)"]
```

---

## 7. Datový model SQLite WAL (`data/agent-hub.sqlite`)

```mermaid
erDiagram
  TASKS {
    text id PK
    text context_id
    text role
    text handled_by
    text state
    text diff_text
    text pending_json
    text created_at
  }
  EVENTS {
    integer seq PK
    text id
    text trace_id
    text context_id
    text harness
    text event_type
    text prev_hash
    text entry_hash
    integer redacted_count
  }
  MEMORIES {
    text id PK
    text scope
    text kind
    text context_id
    text title
    text content
    integer pinned
    integer stale
    integer ttl_seconds
  }
  HANDOFFS {
    text id PK
    text context_id
    text from_harness
    text to_harness
    text summary
    text created_at
  }
  CHECKPOINTS {
    text id PK
    text context_id
    integer event_seq
    text memory_ids_json
    text git_head
  }
  BREAKERS {
    text key PK
    integer failures
    integer trips
    integer open_until
  }
  DAG_RUNS {
    text id PK
    text context_id
    text objective
    text status
    text plan_json
    text results_json
  }
  FEDERATION_PEERS {
    text id PK
    text name
    text url
    text auth_mode
    text auth_env_var
    text last_status
  }
  SANDBOX_CONFIG {
    text id PK
    text config_json
    text updated_at
  }

  TASKS ||--o{ EVENTS : "generuje události (trace_id)"
  MEMORIES ||--o{ HANDOFFS : "komprimuje do kapsle"
  EVENTS ||--o{ CHECKPOINTS : "ukotvuje kurzor (event_seq)"
  DAG_RUNS ||--o{ EVENTS : "loguje vlny a rollback"
  FEDERATION_PEERS ||--o{ EVENTS : "loguje sondy a delegaci"
```

---

## 8. Bezpečnostní architektura (Shrnutí)

- **Bez shellové interpolace**: Všechny podprocesy (`git`, CLI agenti, `srt`, `msb`, `docker`, `podman`, `bwrap`, `sandbox-exec`) běží přes `spawn(..., { shell: false })` s přísnou validací cest a argumentů.
- **Ochrana cest (`confinePath`)**: Uživatelské pracovní adresáře jsou omezeny uvnitř kořene projektu proti path traversal útokům.
- **Žádné tajemství v DB/UI**: DLP filtr rediguje klíče před zápisem; A2A federace ukládá výhradně název proměnné prostředí (`authEnvVar`).
- **Ochrana federace**: Povoluje pouze HTTPS (s výjimkou lokálního vývojového loopbacku) a blokuje interní cloudové metadata adresy (`169.254.169.254`, `metadata.google.internal`, `fd00:ec2::254`).
