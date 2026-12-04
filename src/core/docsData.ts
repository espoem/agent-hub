export interface ArchitectureDiagramDoc {
  id: string;
  number: string;
  title: string;
  subtitle: string;
  description: string;
  mermaid: string;
  keyTakeaways: string[];
}

export interface RunbookIncident {
  id: string;
  severity: 'P1' | 'P2' | 'P3';
  title: string;
  symptoms: string[];
  diagnostics: string[];
  remediation: string[];
  prevention: string;
}

export interface RunbookSection {
  id: string;
  title: string;
  summary: string;
  commands: Array<{ label: string; command: string; note: string }>;
}

export interface UserGuideChapter {
  id: string;
  number: string;
  title: string;
  summary: string;
  steps: Array<{ heading: string; detail: string; command?: string }>;
  tips: string[];
}

export interface HubDocumentationBundle {
  generatedForVersion: string;
  markdownFiles: Array<{ path: string; title: string; description: string }>;
  architectureDiagrams: ArchitectureDiagramDoc[];
  architecturePrinciples: Array<{ title: string; detail: string }>;
  runbookChecks: RunbookSection[];
  runbookIncidents: RunbookIncident[];
  userGuideChapters: UserGuideChapter[];
}

export const ARCHITECTURE_DIAGRAMS: ArchitectureDiagramDoc[] = [
  {
    id: 'system-context',
    number: '01',
    title: 'Celková architektura a vrstvy Agent Hubu',
    subtitle: 'Klienti, transportní protokoly, orchestrační jádro, sandboxy a SQLite WAL',
    description:
      'Přehled všech vstupních bodů (AI harnessy, webové UI, MCP App widget), transportních protokolů, modulů v src/core a izolačních backendů.',
    mermaid: `flowchart TB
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
  Core --> CFG`,
    keyTakeaways: [
      'Jediný lokální singleton daemon (lockfile daemon.lock s právy 0600, Node.js >= 26 + Express 5 + SQLite WAL) obsluhuje Web UI, MCP, MCP Apps i A2A; --mcp a --acp fungují jako tenké bridge klienty nad stejnou FIFO frontou.',
      'Veškeré /api/* trasy (mimo /api/health), /mcp a /a2a jsou chráněny volitelným Bearer tokenem (AGENT_HUB_TOKEN), lokální server výchozím nastavením naslouchá jen na 127.0.0.1 a vstupy validuje Zod.',
      'DLP redakce tajemství a kryptografický SHA-256 hash-chain se aplikují centrálně při zápisu do paměti a jednotného logu.',
    ],
  },
  {
    id: 'task-lifecycle-sequence',
    number: '02',
    title: 'Sekvence zpracování úkolu, fallbacku a lidského schválení',
    subtitle: 'Od přijetí zadání po aplikaci vybraných hunků a auditní stopu',
    description:
      'Detailní tok jednoho úkolu od Routing Policy DSL a ToS kontroly přes Scout cache, prediktivní 85 % pre-handoff, izolaci v git worktree + sandboxu až po Test & Lint Gate a INPUT_REQUIRED.',
    mermaid: `sequenceDiagram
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
    opt Izolovaný zápis (role implementer / isolate=true)
      RUN->>GATE: Spustit test & lint nad worktree + detekce worktree konfliktů
      GATE-->>RUN: VerificationGateReport (pass/fail)
      RUN->>DB: Uložit úkol ve stavu INPUT_REQUIRED (čeká na review)
      API-->>U: Diff + Hunky (Web UI nebo MCP App widget)
      U->>API: review(approve / revise / reject, selectedHunks)
      API->>DB: Aplikovat schválené hunky + uklidit worktree + SHA-256 audit
    end
    API-->>U: Dokončený výsledek + OTLP traceId
  end`,
    keyTakeaways: [
      'Při dosažení 85 % klouzavého okna kvóty se automaticky vytvoří kompaktní handoff kapsle ještě před tvrdým rate-limitem.',
      'Selhání primárního agenta (exit code / 429 / timeout) otevře circuit breaker a plynule přepne na dalšího zdravého agenta v EWMA pořadí.',
      'Všechny zápisové změny v roli implementer projdou Test & Lint bránou a čekají na explicitní schválení celého diffu nebo vybraných hunků.',
    ],
  },
  {
    id: 'state-machines',
    number: '03',
    title: 'Stavové automaty úkolu a Circuit Breakeru',
    subtitle: 'Explicitní stavy bez skrytých přechodů',
    description:
      'Každý úkol i každý agentní breaker má jednoznačný konečný stavový automat uložený v SQLite WAL — při restartu procesu se stav deterministicky obnoví.',
    mermaid: `stateDiagram-v2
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
  }`,
    keyTakeaways: [
      'Neexistují žádné nezdokumentované stavy v paměti procesu — tabulky tasks a breakers v SQLite jsou jediným zdrojem pravdy.',
      'Aktivní zdravotní sonda (/api/health-probe) umí bezpečně zotavit breakery ve stavu HALF_OPEN bez čekání na ostrý požadavek uživatele.',
    ],
  },
  {
    id: 'sandbox-architecture',
    number: '04',
    title: 'Konfigurovatelný Sandbox (srt, Microsandbox, kontejnery, OS)',
    subtitle: 'Dynamická volba backendu, síťová karanténa a deterministický úklid',
    description:
      'Rozhodovací tok při obalení CLI příkazu agenta. Podporuje Anthropic Sandbox Runtime (srt), hardwarové microVM Microsandbox (msb), rootless Docker/Podman, Linux Bubblewrap i macOS Seatbelt.',
    mermaid: `flowchart LR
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
  CTR --> CTR_OUT["--rm --cap-drop=ALL --read-only --security-opt no-new-privileges --network=none|bridge"]`,
    keyTakeaways: [
      'Každý backend validuje cesty binárek, názvy obrazů i domény pomocí přísných Zod/regex pravidel a spouští procesy bez shellu (shell: false).',
      'Dočasný soubor srt-settings.json se vytváří s právy 0600 a v runner.ts se garantovaně maže při skončení procesu i při chybě spawnu.',
    ],
  },
  {
    id: 'dag-federation',
    number: '05',
    title: 'Hierarchický DAG orchestrátor a A2A Multi-Hub Federace',
    subtitle: 'Paralelní vlny s rollbackem + bezpečná delegace na vzdálené workery',
    description:
      'Rozklad komplexního cíle na topologicky seřazené vlny (Kahnův algoritmus) a volitelná delegace vybraných rolí na vzdálený hub přes zabezpečený A2A protokol s lokálním fallbackem.',
    mermaid: `flowchart TB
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
  REM -->|"Timeout / chyba"| LOC["Automatický lokální fallback (local runner)"]`,
    keyTakeaways: [
      'Výchozí režim `cross-harness-official-cli` umožňuje koordinovat odlišné oficiální CLI harnessy paralelně (1 souběžné volání / vendor přes FIFO frontu); bezobslužný cron bez API klíče zůstává blokován a režim `strict-api-only` blokuje i `dag_fanout_prohibited`.',
      'A2A federace nikdy neukládá tokeny do SQLite ani UI — ukládá jen název serverové proměnné prostředí (authEnvVar) a blokuje nešifrované HTTP mimo localhost.',
    ],
  },
  {
    id: 'data-model',
    number: '06',
    title: 'Datový model SQLite WAL (data/agent-hub.sqlite)',
    subtitle: 'Perzistence úkolů, kryptografického logu, paměti FTS5, DAG a federace',
    description:
      'Relační schéma spravované vestavěným modulem node:sqlite v Node.js 26 v režimu WAL (Write-Ahead Logging) pro souběžné čtení z Web UI, MCP, A2A i CLI.',
    mermaid: `erDiagram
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
  FEDERATION_PEERS ||--o{ EVENTS : "loguje sondy a delegaci"`,
    keyTakeaways: [
      'Tabulka events tvoří řetězený SHA-256 auditní log (prev_hash -> entry_hash), jehož neporušenost ověřuje /api/events/verify-chain.',
      'Virtuální tabulka memories_fts (SQLite FTS5) kombinuje BM25 fulltext s lehkým vektorovým skóre (cosine similarity) bez externí databáze.',
    ],
  },
];

export const ARCHITECTURE_PRINCIPLES: Array<{ title: string; detail: string }> = [
  {
    title: 'Zero-Implicit-State disciplína',
    detail:
      'Stav úkolů, breakerů, kvót, politik, sandbox konfigurace, DAG běhů i federovaných peerů žije v SQLite WAL a v typovaných Zod schématech — žádné nezdokumentované globální cache.',
  },
  {
    title: 'ToS-Safe by Default',
    detail:
      'Výchozí režim cross-harness-official-cli koordinuje odlišné neupravené oficiální CLI binárky (vč. agy -p jako subagenta dle aktualizované Clause 6) přes per-vendor FIFO frontu (max 1 souběžné volání / vendor), blokuje raw model proxy, OAuth shimy i bezobslužný cron bez API klíče.',
  },
  {
    title: 'Defense-in-Depth pro zápisy kódu',
    detail:
      'Každý zápis role implementer kombinuje izolovaný git worktree, konfigurovatelný sandbox (srt / Microsandbox / container / OS), Test & Lint Gate, detekci konfliktů a povinné schválení člověkem.',
  },
  {
    title: 'Standardní otevřené protokoly',
    detail:
      'Hub exponuje moderní MCP Streamable HTTP + MCP Apps (ext-apps), A2A HTTP+SSE s /.well-known/agent-card.json, Zed ACP přes stdio i OpenTelemetry OTLP/JSON export.',
  },
];

export const RUNBOOK_CHECKS: RunbookSection[] = [
  {
    id: 'startup',
    title: 'Start, build a provozní ověření',
    summary: 'Standardní příkazy pro vývojový i produkční běh na Node.js >= 26 (port 3000).',
    commands: [
      {
        label: 'Vývojový server (port 3000)',
        command: 'npm run dev',
        note: 'Spustí Express 5 + Vite middleware + CronScheduler a načte .env přes nativní process.loadEnvFile.',
      },
      {
        label: 'Produkční build a singleton daemon (dist-server)',
        command: 'npm run build && node dist-server/cli.mjs --start',
        note: 'Zkompiluje UI do dist/ i backend do dist-server/ (bez potřeby tsx za běhu) a spustí jediný centrální daemon.',
      },
      {
        label: 'Kontrola kvality a unit testy',
        command: 'npm run lint && npm test',
        note: 'Ověří TypeScript (tsc --noEmit), Biome lint (0 chyb/varování) a kompletní sadu node:test testů.',
      },
    ],
  },
  {
    id: 'health',
    title: 'Rychlá diagnostika a zdravotní sondy',
    summary: 'Ověření živosti singleton daemona, dostupnosti binárek, sandboxů a integrity auditního logu.',
    commands: [
      {
        label: 'HTTP health check a stav singleton daemona',
        command: 'curl -sS http://localhost:3000/api/health && node dist-server/cli.mjs --status',
        note: 'Vrací ok: true, singleton PID, verzi Node.js a URI MCP App.',
      },
      {
        label: 'Ověření SHA-256 hash-chainu',
        command: 'npm run hub -- --verify-chain',
        note: 'Zkontroluje kryptografickou kontinuitu všech řádků v tabulce events.',
      },
      {
        label: 'Aktivní sonda agentů a warm démonů',
        command: 'npm run hub -- --health-probe',
        note: 'Ověří CLI binárky, lokální LLM (127.0.0.1:11434) a případně zotaví HALF-OPEN breakery.',
      },
      {
        label: 'Export OTLP traceů a přehled statistik',
        command: 'npm run hub -- --stats && npm run hub -- --export-otlp > traces.otlp.json',
        note: 'Rychlý snapshot telemetrie a standardní OpenTelemetry JSON pro Grafana Tempo / Jaeger.',
      },
    ],
  },
  {
    id: 'maintenance',
    title: 'Zálohování, rotace tokenů a údržba',
    summary: 'Bezpečná údržba SQLite WAL databáze, šifrovaných záloh paměti a tajemství.',
    commands: [
      {
        label: 'Konzistentní online záloha SQLite',
        command: 'sqlite3 data/agent-hub.sqlite ".backup data/backup-$(date +%F).sqlite"',
        note: 'Bezpečně zálohuje WAL databázi za běhu bez nutnosti zastavovat server.',
      },
      {
        label: 'Detekce zastaralých pamětí (TTL / git změny)',
        command: 'npm run hub -- --detect-stale',
        note: 'Označí paměťové záznamy vázané na změněné soubory nebo po vypršení TTL k revalidaci.',
      },
      {
        label: 'Reset zaseknutého circuit breakeru',
        command: 'npm run hub -- --reset-breaker all',
        note: 'Ručně uzavře otevřené breakery po vyřešení výpadku externího poskytovatele.',
      },
    ],
  },
];

export const RUNBOOK_INCIDENTS: RunbookIncident[] = [
  {
    id: 'INC-01',
    severity: 'P2',
    title: 'Otevřený Circuit Breaker nebo 429 rate-limit bouře u primárního harnessu',
    symptoms: [
      'Úlohy přeskakují primárního agenta (např. claude-sub) na záložní vrstvu.',
      'V sekci Agenti a fallbacky svítí stav OPEN s odpočtem cooldownu nebo pre-handoff alert >= 85 %.',
    ],
    diagnostics: [
      'Zkontroluj /api/overview (pole agents[].breaker a agents[].quotaStatus) nebo spusť `npm run hub -- --stats`.',
      'Ověř v Jednotném logu poslední chybu (429, Retry-After, timeout).',
    ],
    remediation: [
      'Nech běžet automatický fallback (např. antigravity / opencode-go / local-llm) — handoff kapsle zachová kontext.',
      'Po obnovení kvóty u poskytovatele spusť `POST /api/health-probe` nebo `npm run hub -- --reset-breaker <agentId>`.',
    ],
    prevention: 'Udržuj preHandoffThreshold na 0.85 a nakonfigurovaný local-llm fallback (Ollama) pro offline kontinuitu.',
  },
  {
    id: 'INC-02',
    severity: 'P2',
    title: 'Úkol zamítnut ToS Compliance Guardem nebo Antigravity 403 (Clause 6 / FIFO)',
    symptoms: [
      'Úkol vrátí chybu ToS guardu (unattended_cron_prohibited, unofficial_binary_or_proxy_prohibited, same_harness_fanout_prohibited či dag_fanout_prohibited v režimu strict-api-only).',
      'Audit /api/tos/audit hlásí porušení kvůli neoficiální binárce/proxy pro Antigravity, duplicitnímu agentovi téhož vendora nebo varuje před --agent (~4× spotřeba kvóty).',
    ],
    diagnostics: [
      'Zavolej `GET /api/tos/audit` a `GET /api/queue` nebo otevři panel ToS a FIFO fronty v sekci Harnessy a MCP App.',
      'Ověř aktivní režim (`cross-harness-official-cli` vs `strict-api-only`), neupravenou binárku `agy` a absenci OAuth/proxy proměnných.',
    ],
    remediation: [
      'Pro uživatelem spuštěný multi-harness council/race/DAG ponech režim `cross-harness-official-cli` (max 1 souběžný běh / vendor přes FIFO frontu); pro Antigravity preferuj výchozího agenta s `AGENTS.md` / `SKILL.md` místo `--agent` a zvaž `useAiCredits: false`.',
      'Při 403 lockoutu u Antigravity nespouštěj retry: dle aktualizované Clause 6 je pozastavení izolované pouze na Antigravity/Gemini CLI (bez dopadu na Gmail/Drive/Photos); před odvoláním zkontroluj `myaccount.google.com/permissions`.',
      'Pro bezobslužný cron a git hooky používej API klíče nebo lokální vrstvy (`local-llm`, `openrouter-free`), nikoli osobní předplatné.',
    ],
    prevention: 'Po každé editaci config/agents.json spusť testy (`npm test`) a ověř 0 kritických ToS nálezů.',
  },
  {
    id: 'INC-03',
    severity: 'P1',
    title: 'Selhání Sandbox backendu (srt / microsandbox / docker / bwrap nedostupný)',
    symptoms: [
      'Spuštění role implementer selže s chybou nedostupné binárky nebo síťového blokování uvnitř sandboxu.',
      'Sonda sandboxů hlásí vybraný backend jako nedostupný.',
    ],
    diagnostics: [
      'Otevři Agenti a fallbacky -> Konfigurátor Sandboxu a klikni na „Ověřit binárky“ (`POST /api/sandbox/probe`).',
      'Použij „Náhled srt“ nebo „Náhled microsandbox“ (`POST /api/sandbox/preview`) ke kontrole vygenerovaného srt-settings.json / Sandboxfile.',
    ],
    remediation: [
      'Přepni defaultMode na `auto` se správným pořadím `autoPreference`, aby hub bezpečně zvolil dostupný backend.',
      'Pokud agent potřebuje stahovat balíčky, přidej konkrétní doménu do `srt.allowedDomains` (např. registry.npmjs.org) místo vypínání sandboxu.',
    ],
    prevention: 'Na CI/produkčních serverech ověř instalaci `srt` (`@anthropic-ai/sandbox-runtime`) nebo `msb` (Microsandbox) v rámci provisioning skriptu.',
  },
  {
    id: 'INC-04',
    severity: 'P1',
    title: 'Narušený SHA-256 Hash-Chain auditního logu nebo neočekávaný DLP nález',
    symptoms: [
      'Banner v Jednotném logu nebo `npm run hub -- --verify-chain` hlásí `valid: false` a konkrétní `brokenAtSeq`.',
      'Vysoký nárůst `totalRedactedSecrets` v DLP souhrnu.',
    ],
    diagnostics: [
      'Zavolej `GET /api/events/verify-chain` pro zjištění přesného pořadového čísla narušeného řádku.',
      'Prověř přístupová práva k `data/agent-hub.sqlite` a nedávné změny mimo proces serveru.',
    ],
    remediation: [
      'Okamžitě vytvoř forenzní kopii souboru `data/agent-hub.sqlite` (+ `-wal`, `-shm`).',
      'Pokud došlo k úniku tajemství v promptu, okamžitě rotuj dotyčný klíč u poskytovatele (DLP ho sice zamaskoval v DB, ale mohl projít vstupním logem klienta).',
    ],
    prevention: 'Nastav práva souboru DB na 0600, zapni `AGENT_HUB_TOKEN` a pravidelně zálohuj SQLite mimo pracovní adresář.',
  },
  {
    id: 'INC-05',
    severity: 'P2',
    title: 'Rostoucí SQLite WAL soubor nebo zpomalení zápisů',
    symptoms: [
      'Soubor `data/agent-hub.sqlite-wal` přesahuje desítky MB nebo dotazy na `/api/overview` překračují 500 ms.',
    ],
    diagnostics: [
      'Zkontroluj velikost souborů v `data/` (`ls -lh data/`) a počet běžících procesů držících otevřenou DB.',
    ],
    remediation: [
      'Ujisti se, že neběží duplicitní CLI proces s dlouhou otevřenou transakcí.',
      'Spusť kontrolovaný WAL checkpoint: `sqlite3 data/agent-hub.sqlite "PRAGMA wal_checkpoint(TRUNCATE);"` a poté `VACUUM;`.',
    ],
    prevention: 'Pravidelně spouštěj údržbu paměti (`--detect-stale`) a vyčisti starou Scout cache (`DELETE /api/cache/scout`).',
  },
  {
    id: 'INC-06',
    severity: 'P2',
    title: 'Merge konflikty nebo osiřelé git worktree po selhání DAG vlny',
    symptoms: [
      'Inspektor hunků hlásí překryv souborů mezi více čekajícími úkoly.',
      '`git worktree list` zobrazuje dočasné adresáře po násilném zabití procesu (SIGKILL).',
    ],
    diagnostics: [
      'Spusť `git worktree list` a zkontroluj čekající úkoly ve stavu `input-required` přes `/api/overview`.',
    ],
    remediation: [
      'V UI vyřeš konfliktní hunky selektivním schválením nebo zamítnutím staršího patche.',
      'Osiřelé worktree po pádu procesu vyčisti příkazem `git worktree prune`.',
    ],
    prevention: 'Pro DAG běhy nech zapnutý `abortOnFailure: true`, který při selhání vlny uklízí všechny worktree automaticky.',
  },
  {
    id: 'INC-07',
    severity: 'P3',
    title: 'Nedostupný federovaný A2A peer nebo chyba autentizace (401/timeout)',
    symptoms: [
      'Sonda peeru (`POST /api/federation/peers/:id/probe`) hlásí `unreachable` nebo HTTP 401.',
      'Federované úkoly padají do lokálního fallbacku.',
    ],
    diagnostics: [
      'Ověř, že vzdálený hub vrací `/.well-known/agent-card.json` a že je na serveru nastavena proměnná prostředí uvedená v `authEnvVar`.',
      'Zkontroluj, zda URL používá HTTPS (mimo localhost/127.0.0.1 je HTTP záměrně blokováno).',
    ],
    remediation: [
      'Doplň chybějící proměnnou prostředí v `.env` (např. `REMOTE_HUB_TOKEN=...`), restartuj server a znovu spusť A2A sondu.',
      'Do vyřešení výpadku nech zapnutý `fallbackToLocal: true`, aby úkoly plynule zpracoval lokální hub.',
    ],
    prevention: 'Pravidelně ověřuj zdraví peerů před spuštěním distribuovaných úloh a rotuj sdílené tokeny po domluveném okně.',
  },
  {
    id: 'INC-08',
    severity: 'P3',
    title: 'Překročený FinOps rozpočet nebo zaseknutý warm démon (opencode serve)',
    symptoms: [
      'FinOps panel hlásí tvrdý strop a přepnutí na free/lokální vrstvu, nebo `opencode` vrací chybu připojení na 127.0.0.1:4096.',
    ],
    diagnostics: [
      'Zkontroluj FinOps rozpočty (`GET /api/finops/budgets`) a stav `warmPool` v `/api/overview`.',
    ],
    remediation: [
      'Pro dočasné navýšení limitu uprav denní/týdenní strop v sekci Agenti a fallbacky -> FinOps rozpočty.',
      'Zaseknutý warm démon se při čistém restartu serveru (SIGINT/SIGTERM) sám ukončí; případně ověř port 4096 (`lsof -i :4096`).',
    ],
    prevention: 'Nastav konzervativní `softWarnRatio` (0.8) a ponech zapnutý `hardFallbackToFree`, aby rozpočet nikdy nečekaně nepřetekl.',
  },
];

export const USER_GUIDE_CHAPTERS: UserGuideChapter[] = [
  {
    id: 'quick-start',
    number: '01',
    title: 'Rychlý start za 5 minut',
    summary: 'Instalace závislostí, spuštění hubu na portu 3000 a odeslání prvního úkolu.',
    steps: [
      {
        heading: '1. Příprava prostředí',
        detail:
          'Ujisti se, že máš Node.js >= 26 a git. Volitelně zkopíruj `.env.example` do `.env` a nastav `AGENT_HUB_TOKEN` (pro zabezpečení mutačních tras) nebo `OPENROUTER_API_KEY`.',
        command: 'cp .env.example .env && npm install',
      },
      {
        heading: '2. Spuštění Agent Hubu',
        detail:
          'Spusť server — automaticky inicializuje SQLite WAL databázi (`data/agent-hub.sqlite`) a otevře rozhraní na http://localhost:3000.',
        command: 'npm run dev',
      },
      {
        heading: '3. První úkol a test fallbacku',
        detail:
          'V záložce „Přehled a spuštění“ zvol roli (např. `scout` pro rychlý průzkum nebo `implementer` pro izolovaný diff), zadej prompt a klikni na Spustit úkol. Pro bezpečný nácvik fallbacku zaškrtni simulaci limitu primárního agenta.',
      },
    ],
    tips: [
      'Bez nainstalovaných externích CLI binárek hub bezpečně přepne na vestavěný `local-simulator` nebo lokální `Ollama` (`local-llm`), takže všechny workflow fungují ihned.',
      'Stav živých událostí se aktualizuje automaticky přes SSE stream bez nutnosti ručně obnovovat stránku.',
    ],
  },
  {
    id: 'harnesses-sync',
    number: '02',
    title: 'Připojení harnessů a MCP App widgetu',
    summary: 'Jednotné napojení Claude Code, Google Antigravity, OpenCode, Pi Agent, Copilotu a Zedu.',
    steps: [
      {
        heading: '1. Jednoklikový CLI Sync konfigurací (pouze agent-hub-http)',
        detail:
          'V sekci „Harnessy a MCP App“ zkontroluj náhled generovaných konfigurací a klikni na Synchronizovat konfigurace, nebo spusť příkaz v terminálu. Všichni MCP klienti dostanou výhradně agent-hub-http (starší agent-hub-stdio se automaticky odmaže).',
        command: 'npm run hub -- --sync-harnesses --write',
      },
      {
        heading: '2. Google Antigravity & interaktivní MCP App',
        detail:
          'Agent Hub registruje MCP App (`ui://agent-hub/diff-review`) přes `@modelcontextprotocol/ext-apps`. V Google Antigravity, Claude Code nebo MCP klientech se tak po dokončení role `implementer` vykreslí interaktivní diff & approval widget přímo v chatu.',
      },
      {
        heading: '3. Jednotné instrukce projektu (AGENTS.md / CLAUDE.md)',
        detail:
          'Připnuté záznamy v paměti hubu můžeš jedním krokem promítnout do `AGENTS.md`, `CLAUDE.md` i `.github/copilot-instructions.md`, aby všechny nástroje dodržovaly stejná pravidla repozitáře.',
        command: 'npm run hub -- --sync-instructions --write',
      },
    ],
    tips: [
      'Panel „ToS Compliance Audit“ v sekci Harnessy hlídá, aby konfigurace neporušovala podmínky jednotlivých předplatných.',
    ],
  },
  {
    id: 'sandbox-srt-microsandbox',
    number: '03',
    title: 'Konfigurace Sandboxu (srt, Microsandbox, kontejnery)',
    summary: 'Nastavení úrovně izolace pro spouštěné CLI agenty a náhled vygenerovaných pravidel.',
    steps: [
      {
        heading: '1. Výběr výchozího režimu a pořadí pro `auto`',
        detail:
          'Otevři „Agenti a fallbacky“ -> „Konfigurátor Sandboxu“. Zvol buď `auto` (vybere první dostupný backend podle tvého pořadí v `autoPreference`), nebo vynucený backend (`srt`, `microsandbox`, `docker`, `podman`, `bwrap`, `seatbelt`).',
      },
      {
        heading: '2. Nastavení Anthropic `srt` (síťová proxy + FS restrikce)',
        detail:
          'Zadej povolené odchozí domény (`allowedDomains`, např. `registry.npmjs.org`, `github.com`) a chráněné cesty pro čtení/zápis (`denyRead`: `~/.ssh`, `~/.aws`, `.env`). Kliknutím na „Náhled srt“ ověříš přesný JSON soubor `srt-settings.json`.',
      },
      {
        heading: '3. Nastavení Microsandbox (`msb` microVM)',
        detail:
          'Vyber obraz (např. `node:26-trixie-slim`), počet CPU a limit RAM v MB. Tlačítko „Náhled microsandbox“ zobrazí výsledný `msb` příkaz i ekvivalentní `Sandboxfile` (YAML). Nezapomeň změny uložit do SQLite.',
      },
    ],
    tips: [
      'Tlačítko „Ověřit binárky“ provede živou sondu v PATH a přesně ukáže, které sandbox backendy jsou na tvém stroji připraveny.',
    ],
  },
  {
    id: 'safe-coding-review',
    number: '04',
    title: 'Bezpečné úpravy kódu, Test & Lint Gate a Hunk Review',
    summary: 'Human-in-the-loop pracovní postup zabraňující rozbitým nebo nechtěným změnám.',
    steps: [
      {
        heading: '1. Spuštění v izolovaném worktree',
        detail:
          'Role `implementer` vždy pracuje ve vlastní dočasné git worktree větvi mimo tvůj hlavní pracovní strom. Souběžné úkoly se navzájem nepřepisují a hub automaticky hlídá překryv upravovaných souborů.',
      },
      {
        heading: '2. Automatická brána Test & Lint Gate',
        detail:
          'Před předáním k review hub spustí ověření nad worktree. Výsledek brány i případné konflikty uvidíš přímo na kartě čekajícího schválení.',
      },
      {
        heading: '3. Selektivní schválení hunků, revize nebo zamítnutí',
        detail:
          'Rozbal čekající patch, vyber jen konkrétní hunky, které chceš přijmout, a klikni na „Schválit“. Případně zadej připomínku a zvol „Požádat o revizi“, nebo změnu čistě zahoď.',
      },
    ],
    tips: [
      'Routing Policy DSL ti umožní nastavit automatická pravidla — např. jakákoli úprava souborů v `auth/**` si automaticky vynutí sandbox, gate a lidské schválení.',
    ],
  },
  {
    id: 'dag-federation-memory',
    number: '05',
    title: 'DAG orchestrátor, A2A federace a přenosná paměť',
    summary: 'Rozklad velkých úkolů do vln, delegace na vzdálený stroj a šifrovaný přenos znalostí.',
    steps: [
      {
        heading: '1. Hierarchický DAG orchestrátor',
        detail:
          'V sekci „Přehled a spuštění“ najdeš panel DAG orchestrátoru. Zadej cíl, klikni na „Ověřit vlny“ pro kontrolu acyklického plánu a pak spusť orchestraci. Při zapnutém `abortOnFailure` se při selhání vlny automaticky uklidí dočasné worktree.',
      },
      {
        heading: '2. A2A Multi-Hub federace',
        detail:
          'V sekci „Agenti a fallbacky“ zaregistruj vzdálený hub (HTTPS URL + název proměnné prostředí s Bearer tokenem, např. `REMOTE_HUB_TOKEN`). Spusť „Sonda A2A“ pro ověření Agent Card a otestuj delegaci s automatickým lokálním fallbackem.',
      },
      {
        heading: '3. Paměť, Checkpoint & Replay a šifrovaný `.ahub` balíček',
        detail:
          'V sekci „Paměť a handoff“ vyhledávej hybridním FTS5 + vektorovým vyhledávačem, vytvářej neměnné checkpointy pro přechod mezi harnessy a přenášej paměť mezi stroji pomocí AES-256-GCM šifrovaného `.ahub` exportu.',
      },
    ],
    tips: [
      'Pokud pracuješ v týmu nebo na více strojích, nikdy neukládej tajemství do paměti — vestavěný DLP filtr je sice automaticky rediguje, ale citlivé klíče patří výhradně do proměnných prostředí.',
    ],
  },
];

export function buildHubDocumentationBundle(): HubDocumentationBundle {
  return {
    generatedForVersion: '2.0.0',
    markdownFiles: [
      {
        path: 'docs/ARCHITECTURE.md',
        title: 'Dokumentace architektury (6 Mermaid diagramů)',
        description:
          'Kompletní popis vrstev, transportů, orchestrace, sandboxu, DAG, A2A federace a SQLite WAL schématu.',
      },
      {
        path: 'docs/RUNBOOK.md',
        title: 'Provozní SRE Runbook (INC-01 až INC-08)',
        description:
          'Postupy nasazení, zdravotní sondy, zálohování SQLite WAL a 8 incidentních playbooků.',
      },
      {
        path: 'docs/USER_GUIDE.md',
        title: 'Uživatelský návod',
        description:
          'Krok za krokem průvodce nastavením harnessů, sandboxu (srt/Microsandbox), review hunků, DAG i CLI.',
      },
      {
        path: 'docs/THINK_TANK_ROUND_2.md',
        title: 'Think Tank — Kolo 2 (30 produkčních nápadů)',
        description:
          '30 nových produkčních nápadů (PROD-01 až PROD-30) hodnocených Radou 4 produkčních agentů.',
      },
    ],
    architectureDiagrams: ARCHITECTURE_DIAGRAMS,
    architecturePrinciples: ARCHITECTURE_PRINCIPLES,
    runbookChecks: RUNBOOK_CHECKS,
    runbookIncidents: RUNBOOK_INCIDENTS,
    userGuideChapters: USER_GUIDE_CHAPTERS,
  };
}
