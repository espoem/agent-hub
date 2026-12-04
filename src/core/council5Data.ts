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
    name: 'Architekt systémů',
    role: 'Modularita jádra a datové toky',
    stance: 'Oddělit 13 funkcí kategorie S do 3 čistých doménových modulů (security, finops, sync) bez nafouknutí routeru.',
  },
  {
    id: 'ux_designer',
    name: 'Produktový UX designér',
    role: 'Informační architektura a přehlednost UI',
    stance: 'Nepřidávat 13 nových záložek; zachovat 6 klidných sekcí a každou S-funkci vložit přesně do místa rozhodování uživatele.',
  },
  {
    id: 'security',
    name: 'Bezpečnostní inženýr',
    role: 'DLP, kryptografie a ochrana před SSRF/traversal',
    stance: 'Automatická DLP redakce před každým SQLite zápisem, AES-256-GCM + scrypt pro .ahub a striktní loopback pro lokální LLM.',
  },
  {
    id: 'dx_integrator',
    name: 'DX & Harness integrátor',
    role: 'Multi-harness workflow (agy, claude, opencode, pi, copilot)',
    stance: 'Jednokroková synchronizace konfigurací i AGENTS.md/CLAUDE.md a sdílená knihovna MCP Promptů bez ručního kopírování.',
  },
  {
    id: 'finops',
    name: 'FinOps & Výkonnostní analytik',
    role: 'Kvóty, rozpočty, cache a OTLP observabilita',
    stance: 'Prediktivní pre-handoff při 85 %, tvrdé rozpočtové stropy s přepnutím na free/lokální vrstvu a měřitelná úspora tokenů i ms.',
  },
];

export const COUNCIL_5_UI_DECISIONS: Council5Decision[] = [
  {
    id: 'UX-01',
    topic: 'Kontextové začlenění 13 funkcí bez zahlcení navigace',
    surface: 'Celá aplikace (6 sekcí v postranním panelu)',
    consensus:
      'Všech 5 agentů odmítlo rozbít navigaci na 12+ položek. Každá funkce kategorie S sídlí v existující pracovní ploše: Přehled (šablony promptů, pre-handoff signál, Scout Cache), Agenti (Health Probe, FinOps rozpočty, Local LLM), Jednotný log (SHA-256 integrita, DLP metrika, OTLP export), Paměť a handoff (Semantic Compaction, DLP guard, šifrovaný .ahub balíček), Harnessy (CLI Sync, Sync instrukcí, MCP Prompts).',
    dissentResolved:
      'FinOps původně žádal samostatnou záložku Náklady; UX designér a Architekt prosadili integraci rozpočtů přímo k tabulce kvót a breakerů v sekci Agenti a fallbacky.',
    ideasCovered: ['IDEA-01', 'IDEA-10', 'IDEA-14', 'IDEA-23', 'IDEA-21'],
  },
  {
    id: 'UX-02',
    topic: 'Bezpečnostní zpětná vazba bez zbytečných pop-upů',
    surface: 'Jednotný log + Paměť a handoff',
    consensus:
      'DLP redakce probíhá transparentně na serveru při každém zápisu a jemně hlásí počet redigovaných tajemství. Ověření SHA-256 hash-chainu logu je dostupné jedním tlačítkem přímo v hlavičce logu vedle exportu OTLP JSON.',
    dissentResolved:
      'Bezpečnostní inženýr požadoval blokaci uložení při detekci klíče; DX integrátor prosadil bezpečnou automatickou redakci s auditním záznamem, aby se nezastavily rozjeté agentní úlohy.',
    ideasCovered: ['IDEA-05', 'IDEA-20', 'IDEA-11', 'IDEA-27'],
  },
  {
    id: 'UX-03',
    topic: 'Sémantická komprese jako volitelný přepínač s měřením úspory',
    surface: 'Paměť a handoff -> Přepnutí harnessu',
    consensus:
      'Generátor handoff kapsle nabízí zaškrtávací volbu Sémantická komprese (výchozí zapnuto) a okamžitě vedle kapsle zobrazuje reálný rozdíl v odhadovaných tokenech a % úspory.',
    dissentResolved:
      'Architekt chtěl zachovat přístup k plné nekomprimované kapsli pro hluboký debugging — přepínač umožňuje kdykoliv zvolit plnou nebo komprimovanou obálku.',
    ideasCovered: ['IDEA-06'],
  },
  {
    id: 'UX-04',
    topic: 'Jednotná synchronizace harnessů a projektových instrukcí s bezpečným náhledem',
    surface: 'Harnessy a MCP App',
    consensus:
      'Před zápisem souborů (.mcp.json, opencode.json, .vscode/mcp.json, AGENTS.md, CLAUDE.md, .github/copilot-instructions.md) UI vždy ukáže přesný stav (create / update / unchanged) a umožní bezpečný náhled nebo cílený zápis uvnitř repozitáře.',
    dissentResolved:
      'Bezpečnostní inženýr vyžadoval path confinement na kořen repozitáře a výchozí dry-run režim v UI i CLI (`--sync-harnesses --write`).',
    ideasCovered: ['IDEA-08', 'IDEA-16', 'IDEA-24'],
  },
];

export const COUNCIL_5_USER_STORIES: UserStoryItem[] = [
  {
    id: 'US-01',
    persona: 'Vývojář přepínající mezi Claude Code a Antigravity / OpenCode',
    ideaIds: ['IDEA-01', 'IDEA-06'],
    story:
      'Jako vývojář chci, aby mě hub při dosažení 85 % klouzavé kvóty primárního agenta automaticky upozornil a předpřipravil sémanticky komprimovanou handoff kapsli, abych pokračoval na záložním harnessu bez přerušení vlákna a s poloviční spotřebou tokenů.',
    uiSurface: 'Přehled a spuštění + Paměť a handoff',
    acceptanceCriteria: [
      'Při využití kvóty >= 85 % se v metadatech agenta i při delegaci spustí prediktivní pre-handoff událost.',
      'Komprimovaná handoff kapsle viditelně uvádí ušetřená % a odhad tokenů.',
      'Přebírající agent dostane čistý kontext bez duplicitního balastu.',
    ],
    councilApproval: 'Schváleno 5/5 (Arch · UX · Sec · DX · Fin)',
  },
  {
    id: 'US-02',
    persona: 'Bezpečnostně orientovaný tech lead',
    ideaIds: ['IDEA-05', 'IDEA-20'],
    story:
      'Jako tech lead chci mít jistotu, že žádný API klíč, JWT ani privátní klíč nikdy nepronikne do sdílené paměti nebo logu a že integritu celé auditní stopy mohu kdykoliv kryptograficky ověřit.',
    uiSurface: 'Jednotný log + Paměť a handoff',
    acceptanceCriteria: [
      'Zápis textu obsahujícího API klíč nebo JWT do paměti či logu je před uložením automaticky redigován ([REDACTED:...]).',
      'Každá nová událost v tabulce events nese SHA-256 hash navázaný na předchozí záznam.',
      'Tlačítko Ověřit SHA-256 řetězec potvrdí platnost všech záznamů nebo označí poškozená ID.',
    ],
    councilApproval: 'Schváleno 5/5 (Arch · UX · Sec · DX · Fin)',
  },
  {
    id: 'US-03',
    persona: 'Inženýr pracující offline nebo pod rozpočtovým stropem',
    ideaIds: ['IDEA-10', 'IDEA-14', 'IDEA-23'],
    story:
      'Jako inženýr chci nastavit denní a týdenní rozpočtové stropy na harness, spustit zdravotní sondu všech CLI a lokálního LLM (Ollama / LM Studio) a mít jistotu, že při dosažení stropu úloha automaticky přejde na bezplatnou nebo lokální offline vrstvu.',
    uiSurface: 'Agenti a fallbacky',
    acceptanceCriteria: [
      'Rozpočty na harness lze upravit a uložit do SQLite včetně soft varování a hard fallbacku na free/local vrstvu.',
      'Aktivní zdravotní sonda jedním kliknutím prověří binárky, warm démony, lokální LLM endpoint a případně zotaví HALF-OPEN breakery.',
      'Lokální LLM vrstva komunikuje výhradně přes localhost/loopback OpenAI-kompatibilní rozhraní.',
    ],
    councilApproval: 'Schváleno 5/5 (Arch · UX · Sec · DX · Fin)',
  },
  {
    id: 'US-04',
    persona: 'Vývojář používající 4+ AI nástroje v jednom repozitáři',
    ideaIds: ['IDEA-08', 'IDEA-16', 'IDEA-24'],
    story:
      'Jako vývojář chci jedním krokem synchronizovat MCP konfigurace pro všechny harnessy, promítnout připnutou paměť do AGENTS.md / CLAUDE.md / copilot-instructions.md a spouštět sdílené šablony promptů z UI i MCP.',
    uiSurface: 'Harnessy a MCP App + Přehled a spuštění',
    acceptanceCriteria: [
      'Náhled CLI Sync ukáže stav konfiguračních souborů pro všech 6 harnessů a umožní bezpečný zápis.',
      'Generátor instrukcí sestaví AGENTS.md, CLAUDE.md i .github/copilot-instructions.md přímo ze sdílené SQLite paměti.',
      'Knihovna 5+ MCP Prompt šablon je dostupná přes MCP prompts/list a spustitelná jedním kliknutím v UI.',
    ],
    councilApproval: 'Schváleno 5/5 (Arch · UX · Sec · DX · Fin)',
  },
  {
    id: 'US-05',
    persona: 'Platformní inženýr provozující observabilitu a práci na více strojích',
    ideaIds: ['IDEA-11', 'IDEA-21', 'IDEA-27'],
    story:
      'Jako platformní inženýr chci zrychlit opakované read-only dotazy role scout pomocí sémantické cache, exportovat události jako standardní OpenTelemetry OTLP traces a přenést sdílenou paměť mezi notebooky v šifrovaném .ahub archivu.',
    uiSurface: 'Přehled + Jednotný log + Paměť a handoff',
    acceptanceCriteria: [
      'Opakovaný dotaz role scout nad stejným stavem repozitáře vrátí výsledek z cache pod 10 ms s označením Cache HIT.',
      'Jednotný log lze jedním kliknutím zobrazit a stáhnout ve standardním OTLP/JSON formátu (resourceSpans).',
      'Export .ahub zašifruje paměť pomocí AES-256-GCM + scrypt a SHA-256 integrity; import se správným heslem záznamy bezpečně sloučí.',
    ],
    councilApproval: 'Schváleno 5/5 (Arch · UX · Sec · DX · Fin)',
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
    name: 'SRE & Distribuované systémy',
    role: 'DAG vlny, rollbacky, federace a odolnost při výpadku',
    stance: 'Deterministické Kahn topologické plánování DAGu s úklidem worktree při selhání a automatický lokální fallback při výpadku A2A peeru.',
  },
  {
    id: 'sandbox_kernel',
    name: 'Specialista na Sandbox & MicroVM',
    role: 'srt, Microsandbox (msb), Docker/Podman, Seatbelt, bwrap',
    stance: 'Plně konfigurovatelný řetězec backendů: Anthropic srt (proxy allowlist + srt-settings.json), Microsandbox microVM (Sandboxfile + vCPU/RAM limity) i rootless kontejnery bez shell injection.',
  },
];

export const COUNCIL_7_GROUP_L_DECISIONS: Council5Decision[] = [
  {
    id: 'L-01',
    topic: 'Konfigurovatelný Sandbox Runtime: srt, Microsandbox (msb) a kontejnery',
    surface: 'Agenti a fallbacky -> Konfigurátor Sandboxu',
    consensus:
      'Všech 7 členů rady schválilo jednotný objekt SandboxRuntimeConfig uložený v SQLite s nastavitelným pořadím autoPreference (výchozí srt -> microsandbox -> bwrap -> seatbelt -> docker -> podman), živým průzkumem dostupných binárek a suchým náhledem srt-settings.json, Sandboxfile YAML i CLI argumentů.',
    dissentResolved:
      'Specialista na Sandbox požadoval tvrdý fail při chybějící binárce; SRE a UX prosadili jasné varování v náhledu a předvídatelný auto fallback, aby lokální vývoj nikdy nestál.',
    ideasCovered: ['IDEA-29'],
  },
  {
    id: 'L-02',
    topic: 'Hierarchický DAG orchestrátor s paralelními vlnami a rollbackem',
    surface: 'Přehled a spuštění -> Hierarchický DAG orchestrátor',
    consensus:
      'Kahnův algoritmus topologického řazení garantuje acykličnost před spuštěním, nezávislé uzly jedné vlny běží paralelně se sdílenou pamětí a ToS guardraily (dag-node blokuje paralelní burst na spotřebitelských předplatných) a při abortOnFailure proběhne úklid všech vytvořených worktree.',
    dissentResolved:
      'FinOps varoval před nekontrolovaným větvením; Architekt a SRE nastavili horní limit 16 uzlů a finální integrační uzel pro čistou syntézu.',
    ideasCovered: ['IDEA-17'],
  },
  {
    id: 'L-03',
    topic: 'A2A Federace vzdálených instancí Agent Hubu bez úniku tajemství',
    surface: 'Agenti a fallbacky -> A2A Federace (Remote Workers)',
    consensus:
      'Vzdálené peery se ověřují živou sondou /.well-known/agent-card.json, podporují výhradně HTTPS (HTTP jen pro localhost testování), blokují cloud metadata rozsahy a nikdy neukládají Bearer tokeny do SQLite — konfigurují jen název env proměnné (authEnvVar) čtený výhradně na serveru.',
    dissentResolved:
      'DX integrátor žádal snadné vložení tokenu v UI; Bezpečnostní inženýr a Architekt prosadili referenci na proměnnou prostředí a automatický lokální fallback při nedostupnosti peeru.',
    ideasCovered: ['IDEA-28'],
  },
];

export const COUNCIL_7_GROUP_L_STORIES: UserStoryItem[] = [
  {
    id: 'US-L1',
    persona: 'Bezpečnostní inženýr & vývojář provozující izolované agenty',
    ideaIds: ['IDEA-29'],
    story:
      'Jako vývojář chci v UI i API přepínat a konfigurovat sandbox backend mezi srt (doménový allowlist, denyRead/denyWrite), Microsandbox microVM (obraz, vCPU, RAM, Sandboxfile) a Docker/Podman a před spuštěním si zkontrolovat vygenerovanou politiku.',
    uiSurface: 'Agenti a fallbacky -> Konfigurátor Sandboxu',
    acceptanceCriteria: [
      'Změny výchozího režimu, autoPreference, srt domén a Microsandbox zdrojů se ukládají do SQLite a ihned propisují do runneru.',
      'Tlačítko Sondovat backendy ověří dostupnost srt, msb, bwrap, sandbox-exec, docker a podman v PATH.',
      'Dry-run náhled zobrazí přesný příkaz i vygenerovaný srt-settings.json nebo Sandboxfile YAML bez spouštění procesu.',
    ],
    councilApproval: 'Schváleno 7/7 (Arch · UX · Sec · DX · Fin · SRE · Kernel)',
  },
  {
    id: 'US-L2',
    persona: 'Tech lead řešící komplexní vícefázovou změnu',
    ideaIds: ['IDEA-17'],
    story:
      'Jako tech lead chci rozložit složitý cíl do DAG grafu (Plánovač -> Paralelní sub-úkoly -> Integrátor), předem ověřit vlny bez cyklů a při částečném selhání automaticky uklidit izolované worktree.',
    uiSurface: 'Přehled a spuštění -> Hierarchický DAG orchestrátor',
    acceptanceCriteria: [
      'Validátor DAGu rozvrhne paralelní vlny a odmítne cykly nebo chybějící závislosti.',
      'Každá vlna zapíše výstupy do sdílené paměti a předá je navazujícím uzlům až po finálního integrátora.',
      'Historie DAG běhů je uložena v SQLite a viditelná v UI včetně výsledku každého uzlu.',
    ],
    councilApproval: 'Schváleno 7/7 (Arch · UX · Sec · DX · Fin · SRE · Kernel)',
  },
  {
    id: 'US-L3',
    persona: 'Týmový inženýr využívající vzdálený GPU / build Agent Hub',
    ideaIds: ['IDEA-28'],
    story:
      'Jako člen týmu chci zaregistrovat vzdálenou instanci Agent Hubu přes A2A, otestovat její Agent Card a delegovat na ni vybrané role s bezpečnou env-var autentizací a lokálním fallbackem.',
    uiSurface: 'Agenti a fallbacky -> A2A Federace',
    acceptanceCriteria: [
      'Registrace peeru vyžaduje HTTPS mimo localhost, blokuje cloud metadata IP a přijímá pouze název env proměnné místo surového tokenu.',
      'Sonda načte /.well-known/agent-card.json a uloží stav, latenci a počet dovedností.',
      'Při selhání vzdáleného peeru delegace plynule spadne na lokální hub se záznamem důvodu fallbacku.',
    ],
    councilApproval: 'Schváleno 7/7 (Arch · UX · Sec · DX · Fin · SRE · Kernel)',
  },
];

