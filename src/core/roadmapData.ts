import type { CouncilIdea } from './types';

interface RawIdea {
  id: string;
  title: string;
  category: CouncilIdea['category'];
  description: string;
  effort: 'S' | 'M' | 'L';
  councilVotes: CouncilIdea['councilVotes'];
  verdict: string;
}

const RAW_IDEAS: RawIdea[] = [
  {
    id: 'IDEA-01',
    title: 'Automatická detekce vyčerpání kvót a prediktivní pre-handoff',
    category: 'Routing & Fallback',
    description:
      'Při dosažení 85 % klouzavého okna (např. Claude Code 5h limit) hub předpřipraví handoff kapsli v jednotné paměti a plynule přesměruje další krok na Antigravity, OpenCode nebo Pi Agent bez přerušení vlákna.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 9.6, feasibility: 9.4 },
      security: { importance: 8.2, feasibility: 9.0 },
      dx: { importance: 9.8, feasibility: 9.2 },
      finops: { importance: 9.7, feasibility: 9.5 },
    },
    verdict: 'Nejvyšší návratnost — okamžitě eliminuje tvrdé výpadky při práci napříč harnessy.',
  },
  {
    id: 'IDEA-02',
    title: 'Jednotný Checkpoint & Replay z logu událostí',
    category: 'Handoff & Paměť',
    description:
      'Umožní zastavit rozdělaný úkol v jednom harnessu (např. Claude Code), vytvořit neměnný snapshot (stav paměti + git patch + event cursor) a jedním příkazem pokračovat v jiném harnessu (OpenCode / Pi / Copilot).',
    effort: 'M',
    councilVotes: {
      architect: { importance: 9.8, feasibility: 8.6 },
      security: { importance: 8.8, feasibility: 8.5 },
      dx: { importance: 9.7, feasibility: 8.4 },
      finops: { importance: 8.7, feasibility: 8.7 },
    },
    verdict: 'Klíčový stavební kámen pro bezšvové přepínání harnessů v praxi.',
  },
  {
    id: 'IDEA-03',
    title: 'FTS5 + vektorový hybridní vyhledávač v jednotné paměti',
    category: 'Handoff & Paměť',
    description:
      'Rozšíření SQLite paměti o vestavěné FTS5 fulltextové indexy a volitelné lokální embeddingy (cosine similarity) pro přesné vyhledávání architektonických rozhodnutí a vzorů kódu napříč projekty.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 9.2, feasibility: 8.8 },
      security: { importance: 8.4, feasibility: 9.1 },
      dx: { importance: 9.3, feasibility: 8.7 },
      finops: { importance: 8.9, feasibility: 8.6 },
    },
    verdict: 'SQLite FTS5 je přímo v Node.js 26 bez externích služeb a zásadně zvyšuje kvalitu kontextu.',
  },
  {
    id: 'IDEA-04',
    title: 'Interaktivní MCP App Diff & Approval Widget přímo v chatu',
    category: 'MCP & Harnessy',
    description:
      'Plnohodnotná MCP App komponenta (@modelcontextprotocol/ext-apps) vykreslovaná přímo v Claude Code / Google Antigravity / Copilot / MCP klientech se side-by-side diffem, výběrem hunků a tlačítky Schválit / Revidovat / Zahodit.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 8.9, feasibility: 8.8 },
      security: { importance: 9.3, feasibility: 8.7 },
      dx: { importance: 9.7, feasibility: 8.5 },
      finops: { importance: 7.9, feasibility: 8.6 },
    },
    verdict: 'Zásadně zrychluje human-in-the-loop review bez nutnosti opouštět klientský harness.',
  },
  {
    id: 'IDEA-05',
    title: 'Sekretový filtr a DLP guard v logu událostí i paměti',
    category: 'Bezpečnost & Sandbox',
    description:
      'Automatická redakce API klíčů, JWT, privátních klíčů a .env hodnot před zápisem do jednotného logu událostí, jednotné paměti i před injekcí handoff kontextu do externího harnessu.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 8.8, feasibility: 9.4 },
      security: { importance: 9.9, feasibility: 9.3 },
      dx: { importance: 8.1, feasibility: 9.2 },
      finops: { importance: 8.0, feasibility: 9.3 },
    },
    verdict: 'Nízká pracnost, kritický bezpečnostní přínos — zabrání úniku tajemství mezi modely.',
  },
  {
    id: 'IDEA-06',
    title: 'Kontextová komprese (Semantic Compaction) při handoffu',
    category: 'Handoff & Paměť',
    description:
      'Před předáním vlákna do modelu s menším kontextovým oknem nebo omezenou kvótou provede rychlý levný agent strukturovanou sumarizaci (cíle, změněné soubory, blokery, otevřené testy).',
    effort: 'S',
    councilVotes: {
      architect: { importance: 8.9, feasibility: 9.1 },
      security: { importance: 7.8, feasibility: 9.0 },
      dx: { importance: 9.1, feasibility: 8.8 },
      finops: { importance: 9.6, feasibility: 9.1 },
    },
    verdict: 'Snižuje spotřebu tokenů při přechodech o 50–70 % a šetří drahé kvóty.',
  },
  {
    id: 'IDEA-07',
    title: 'Konfigurovatelné fallback profily podle typu úlohy (Routing Policy DSL)',
    category: 'Routing & Fallback',
    description:
      'Deklarativní pravidla typu „pokud task upravuje soubory v auth/ -> vyžaduj sandbox + approval + council; pokud je jen read-only -> race přes levné modely“.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 9.1, feasibility: 8.7 },
      security: { importance: 9.2, feasibility: 8.6 },
      dx: { importance: 8.7, feasibility: 8.5 },
      finops: { importance: 9.0, feasibility: 8.8 },
    },
    verdict: 'Nahrazuje ruční volbu role chytrou politikou na úrovni repozitáře.',
  },
  {
    id: 'IDEA-08',
    title: 'Automatický generátor konfigurací pro 6+ harnessů (CLI sync)',
    category: 'MCP & Harnessy',
    description:
      'Příkaz `hub sync-harnesses` jedním krokem vygeneruje nebo bezpečně zaktualizuje konfigurace pro Claude Code, Google Antigravity, OpenCode, Pi Agent, GitHub Copilot (.vscode/mcp.json) i Zed ACP.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 8.4, feasibility: 9.5 },
      security: { importance: 7.9, feasibility: 9.2 },
      dx: { importance: 9.8, feasibility: 9.6 },
      finops: { importance: 8.1, feasibility: 9.4 },
    },
    verdict: 'Extrémní přínos pro onboarding a denní pohodlí při minimální složitosti.',
  },
  {
    id: 'IDEA-09',
    title: 'Automatická verifikační brána (Test & Lint Gate) před INPUT_REQUIRED',
    category: 'Bezpečnost & Sandbox',
    description:
      'Po dokončení práce izolovaného agenta ve worktree hub automaticky spustí definovaný `test` a `lint` příkaz; při selhání rovnou vrátí chybový výstup agentovi (nebo záložnímu agentovi) k opravě před lidským review.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 9.3, feasibility: 8.5 },
      security: { importance: 8.9, feasibility: 8.6 },
      dx: { importance: 9.2, feasibility: 8.4 },
      finops: { importance: 8.2, feasibility: 8.3 },
    },
    verdict: 'Výrazně snižuje množství rozbitých patchů předkládaných ke schválení.',
  },
  {
    id: 'IDEA-10',
    title: 'Rozpočtové stropy a FinOps alarmy (denní/týdenní limity na harness)',
    category: 'Observabilita & FinOps',
    description:
      'Sledování odhadovaných nákladů a tokenů na úrovni role, projektu i harnessu s měkkým varováním a tvrdým přepnutím na bezplatnou vrstvu (OpenRouter free / lokální model).',
    effort: 'S',
    councilVotes: {
      architect: { importance: 8.1, feasibility: 9.2 },
      security: { importance: 7.6, feasibility: 9.0 },
      dx: { importance: 8.4, feasibility: 9.1 },
      finops: { importance: 9.8, feasibility: 9.4 },
    },
    verdict: 'Nutnost při paralelním provozu race a council strategií.',
  },
  {
    id: 'IDEA-11',
    title: 'OpenTelemetry (OTLP) export z jednotného logu událostí',
    category: 'Observabilita & FinOps',
    description:
      'Mapování každého úkolu, fallback hopu, TTFT latence a volání MCP nástroje na standardní OTel traces/spans pro integraci s Grafana Tempo, Jaeger nebo Phoenix.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 8.5, feasibility: 9.1 },
      security: { importance: 8.0, feasibility: 8.9 },
      dx: { importance: 8.2, feasibility: 8.9 },
      finops: { importance: 9.0, feasibility: 9.0 },
    },
    verdict: 'Jednoduchý bridge nad stávajícím traceId, který otevírá enterprise observabilitu.',
  },
  {
    id: 'IDEA-12',
    title: 'Adaptivní řazení fallback řetězce podle živé úspěšnosti a TTFT',
    category: 'Routing & Fallback',
    description:
      'Dynamické skórování agentů v rámci vrstvy na základě klouzavé úspěšnosti, mediánu TTFT a zbytkové kvóty za posledních 60 minut (EWMA skóre).',
    effort: 'M',
    councilVotes: {
      architect: { importance: 8.8, feasibility: 8.4 },
      security: { importance: 7.5, feasibility: 8.8 },
      dx: { importance: 8.6, feasibility: 8.5 },
      finops: { importance: 9.3, feasibility: 8.6 },
    },
    verdict: 'Zkracuje dobu odezvy v špičkách bez ručního přepisování agents.json.',
  },
  {
    id: 'IDEA-13',
    title: 'Selektivní aplikace hunků (Hunk-Level Patch Review)',
    category: 'Bezpečnost & Sandbox',
    description:
      'V UI i MCP App umožní schválit jen vybrané soubory nebo jednotlivé git hunky z navrženého diffu a zbytek odmítnout nebo poslat k revizi.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 8.3, feasibility: 8.0 },
      security: { importance: 9.1, feasibility: 8.1 },
      dx: { importance: 9.2, feasibility: 7.9 },
      finops: { importance: 7.4, feasibility: 8.2 },
    },
    verdict: 'Velký přínos pro bezpečnost při rozsáhlejších úpravách kódu.',
  },
  {
    id: 'IDEA-14',
    title: 'Lokální LLM fallback vrstva (Ollama / LM Studio / llama.cpp)',
    category: 'Routing & Fallback',
    description:
      'Poslední offline záchranná vrstva v každé roli, která nastoupí při výpadku internetu nebo současném vyčerpání cloudových kvót.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 8.4, feasibility: 9.3 },
      security: { importance: 9.0, feasibility: 9.2 },
      dx: { importance: 8.2, feasibility: 9.1 },
      finops: { importance: 8.8, feasibility: 9.3 },
    },
    verdict: 'Snadná integrace přes OpenAI-kompatibilní HTTP protokol a 100% soukromí dat.',
  },
  {
    id: 'IDEA-15',
    title: 'Detekce konfliktů při paralelních git worktree úlohách',
    category: 'Bezpečnost & Sandbox',
    description:
      'Hlídá překryv upravovaných souborů mezi více běžícími izolovanými agenty a předem upozorní na hrozící merge konflikt nebo nabídne 3-way merge preview.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 8.9, feasibility: 8.1 },
      security: { importance: 8.4, feasibility: 8.2 },
      dx: { importance: 8.8, feasibility: 8.0 },
      finops: { importance: 7.8, feasibility: 8.3 },
    },
    verdict: 'Nezbytné při souběžném spouštění více implementer agentů na jednom repozitáři.',
  },
  {
    id: 'IDEA-16',
    title: 'Synchronizace projektových instrukcí (AGENTS.md / CLAUDE.md / copilot-instructions)',
    category: 'MCP & Harnessy',
    description:
      'Udržuje jeden kanonický zdroj pravidel projektu v paměti hubu a automaticky jej promítá do formátu očekávaného každým harnessem (AGENTS.md, CLAUDE.md, .github/copilot-instructions.md).',
    effort: 'S',
    councilVotes: {
      architect: { importance: 8.2, feasibility: 9.4 },
      security: { importance: 7.8, feasibility: 9.2 },
      dx: { importance: 9.4, feasibility: 9.5 },
      finops: { importance: 7.6, feasibility: 9.3 },
    },
    verdict: 'Odstraňuje roztříštěnost instrukčních souborů v repozitáři.',
  },
  {
    id: 'IDEA-17',
    title: 'Hierarchický DAG orchestrátor (Plánovač -> Paralelní sub-úkoly -> Integrátor)',
    category: 'Kolaborace & Workflow',
    description:
      'Rozpad složitého zadání na graf závislých podúkolů (DAG), kde každý uzel může běžet na jiné roli/harnessu se sdílenou pamětí a finální integrací diffů.',
    effort: 'L',
    councilVotes: {
      architect: { importance: 9.4, feasibility: 6.8 },
      security: { importance: 8.2, feasibility: 6.7 },
      dx: { importance: 9.0, feasibility: 7.0 },
      finops: { importance: 8.5, feasibility: 6.9 },
    },
    verdict: 'Vysoký strategický dopad, ale vyžaduje pečlivou správu částečných selhání a rollbacků.',
  },
  {
    id: 'IDEA-18',
    title: 'Životní cyklus paměti: TTL, verze, detekce zastaralých faktů',
    category: 'Handoff & Paměť',
    description:
      'Paměťové záznamy vázané na konkrétní soubory nebo git commity se při změně daných souborů automaticky označí k revalidaci, aby agenti nečerpali zastaralé informace.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 8.7, feasibility: 8.2 },
      security: { importance: 8.1, feasibility: 8.3 },
      dx: { importance: 8.6, feasibility: 8.0 },
      finops: { importance: 8.4, feasibility: 8.2 },
    },
    verdict: 'Brání postupné degradaci sdílené paměti u dlouhodobých projektů.',
  },
  {
    id: 'IDEA-19',
    title: 'Síťová karanténa v OS sandboxu (allowlist domén na úrovni role)',
    category: 'Bezpečnost & Sandbox',
    description:
      'Rozšíření Seatbelt/bwrap sandboxu o řízení odchozího síťového provozu: např. role `implementer` smí jen na localhost/registry balíčků, zatímco `scout` je plně read-only.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 8.0, feasibility: 7.4 },
      security: { importance: 9.7, feasibility: 7.2 },
      dx: { importance: 7.2, feasibility: 7.1 },
      finops: { importance: 7.3, feasibility: 7.8 },
    },
    verdict: 'Silná obrana proti prompt injection exfiltraci; vyžaduje OS-specifické ladění.',
  },
  {
    id: 'IDEA-20',
    title: 'Kryptograficky zřetězený auditní log (Hash-Chain Tamper Evidence)',
    category: 'Bezpečnost & Sandbox',
    description:
      'Každý řádek v tabulce `events` nese SHA-256 hash předchozího záznamu pro prokazatelnou neměnnost auditní stopy schválených i zamítnutých zásahů agentů.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 7.6, feasibility: 9.4 },
      security: { importance: 9.2, feasibility: 9.5 },
      dx: { importance: 7.0, feasibility: 9.2 },
      finops: { importance: 7.2, feasibility: 9.4 },
    },
    verdict: 'Triviální na implementaci v Node `node:crypto`, velmi ceněné v regulovaných týmech.',
  },
  {
    id: 'IDEA-21',
    title: 'Sémantická cache pro read-only dotazy role `scout`',
    category: 'Observabilita & FinOps',
    description:
      'Ukládání odpovědí read-only průzkumů navázaných na aktuální git tree hash; opakované dotazy z různých harnessů vrátí výsledek pod 10 ms bez čerpání kvót.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 7.9, feasibility: 8.9 },
      security: { importance: 7.5, feasibility: 8.8 },
      dx: { importance: 8.5, feasibility: 8.9 },
      finops: { importance: 9.4, feasibility: 9.1 },
    },
    verdict: 'Rychlá výhra pro rychlost i úsporu kvót při přepínání mezi editory.',
  },
  {
    id: 'IDEA-22',
    title: 'Obousměrná MCP Resource Subscriptions pro živé sdílení stavu',
    category: 'MCP & Harnessy',
    description:
      'Využití nejnovějších MCP `resources/subscribe` notifikací, takže připojené harnessy v reálném čase vidí změny paměti, otevřené breakery i čekající patche bez pollingu.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 8.6, feasibility: 8.0 },
      security: { importance: 7.8, feasibility: 8.2 },
      dx: { importance: 8.8, feasibility: 7.8 },
      finops: { importance: 8.1, feasibility: 8.4 },
    },
    verdict: 'Plně využívá moderní schopnosti MCP Streamable HTTP a snižuje zbytečné tool cally.',
  },
  {
    id: 'IDEA-23',
    title: 'Zdravotní sonda (Active Health Probe) pro HALF-OPEN breakery a warm démony',
    category: 'Routing & Fallback',
    description:
      'Lehká periodická sonda ověřuje dostupnost CLI binárek, warm démonů (opencode serve) a API endpointů ještě předtím, než dojde k ostrému požadavku uživatele.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 8.0, feasibility: 9.1 },
      security: { importance: 7.4, feasibility: 9.0 },
      dx: { importance: 8.3, feasibility: 9.0 },
      finops: { importance: 8.2, feasibility: 8.8 },
    },
    verdict: 'Zabraňuje zbytečnému čekání na timeout u mrtvých démonů.',
  },
  {
    id: 'IDEA-24',
    title: 'Knihovna znovupoužitelných Prompt & Workflow šablon (MCP Prompts)',
    category: 'Kolaborace & Workflow',
    description:
      'Exponování týmových workflow (např. Security Audit, Migration Plan, PR Review) přes standardní MCP `prompts/list` a `prompts/get` do všech připojených harnessů.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 7.7, feasibility: 9.3 },
      security: { importance: 7.8, feasibility: 9.1 },
      dx: { importance: 8.9, feasibility: 9.4 },
      finops: { importance: 7.4, feasibility: 9.2 },
    },
    verdict: 'Jednotná sada slash-příkazů sdílená mezi Claude Code, Antigravity, OpenCode i Copilotem.',
  },
  {
    id: 'IDEA-25',
    title: 'Benchmark & A/B evaluační režim (Shadow Run mezi harnessy)',
    category: 'Observabilita & FinOps',
    description:
      'Umožní pustit stejný prompt paralelně přes 2 harnessy na izolovaných worktree a srovnat výsledek testů, velikost diffu, TTFT i hodnocení rady agentů.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 8.2, feasibility: 7.9 },
      security: { importance: 7.5, feasibility: 8.0 },
      dx: { importance: 8.4, feasibility: 7.8 },
      finops: { importance: 8.6, feasibility: 7.7 },
    },
    verdict: 'Datově podložené rozhodování, který harness má být primární v každé roli.',
  },
  {
    id: 'IDEA-26',
    title: 'Plánovač autonomních úloh na pozadí (Cron & Git Hook Triggers)',
    category: 'Kolaborace & Workflow',
    description:
      'Spouštění rolí (např. noční dependency audit nebo pre-push council review) na základě lokálního cronu nebo git hooků se zápisem do jednotného logu.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 7.8, feasibility: 8.4 },
      security: { importance: 8.0, feasibility: 8.0 },
      dx: { importance: 8.2, feasibility: 8.3 },
      finops: { importance: 7.7, feasibility: 8.2 },
    },
    verdict: 'Proměňuje hub z reaktivního routeru na proaktivního pomocníka repozitáře.',
  },
  {
    id: 'IDEA-27',
    title: 'Export a import přenosného balíčku paměti (Encrypted Memory Bundle)',
    category: 'Handoff & Paměť',
    description:
      'Umožní přenést kontext projektu a vybrané paměti mezi pracovním a domácím strojem jako šifrovaný `.ahub` archiv s kontrolou integrity.',
    effort: 'S',
    councilVotes: {
      architect: { importance: 7.5, feasibility: 9.0 },
      security: { importance: 8.5, feasibility: 8.8 },
      dx: { importance: 8.1, feasibility: 8.9 },
      finops: { importance: 7.0, feasibility: 9.1 },
    },
    verdict: 'Jednoduchý způsob přenosu znalostí mezi více vývojářskými stroji bez cloudu.',
  },
  {
    id: 'IDEA-28',
    title: 'Federace více instancí Agent Hubu přes A2A (Team / Remote Workers)',
    category: 'Kolaborace & Workflow',
    description:
      'Lokální hub dokáže delegovat vybranou roli na vzdálený hub (např. výkonný Linux build server s GPU) přes zabezpečený A2A HTTP+SSE protokol s mTLS/Bearer autentizací.',
    effort: 'L',
    councilVotes: {
      architect: { importance: 8.6, feasibility: 6.5 },
      security: { importance: 8.4, feasibility: 6.2 },
      dx: { importance: 7.9, feasibility: 6.6 },
      finops: { importance: 8.3, feasibility: 6.8 },
    },
    verdict: 'Výkonné pro větší týmy, ale přináší distribuovanou komplexitu a síťovou bezpečnost.',
  },
  {
    id: 'IDEA-29',
    title: 'Konfigurovatelný Sandbox backend (srt, Microsandbox microVM, Docker/Podman, Seatbelt, bwrap)',
    category: 'Bezpečnost & Sandbox',
    description:
      'Plně konfigurovatelná izolace s výběrem backendu a pořadím pro auto režim: Anthropic Sandbox Runtime (srt se síťovou proxy allowlistem a srt-settings.json), Microsandbox (msb hardwarové microVM se Sandboxfile), rootless Docker/Podman, macOS Seatbelt i Linux bwrap.',
    effort: 'L',
    councilVotes: {
      architect: { importance: 8.8, feasibility: 8.2 },
      security: { importance: 9.6, feasibility: 8.5 },
      dx: { importance: 8.5, feasibility: 8.1 },
      finops: { importance: 7.8, feasibility: 8.0 },
    },
    verdict: 'Maximální izolace od OS proxy sandboxu (srt) po hardwarové microVM (microsandbox) na všech OS.',
  },
  {
    id: 'IDEA-30',
    title: 'Pluginový SDK pro vlastní harness adaptéry a komunitní strategie',
    category: 'MCP & Harnessy',
    description:
      'Typované TypeScript rozhraní `HarnessPlugin` načítané z `./plugins/`, aby bylo možné přidat nový CLI agent, vlastní stream parser nebo hlasovací strategii bez úpravy jádra.',
    effort: 'M',
    councilVotes: {
      architect: { importance: 8.4, feasibility: 7.7 },
      security: { importance: 7.6, feasibility: 7.4 },
      dx: { importance: 8.5, feasibility: 7.9 },
      finops: { importance: 7.5, feasibility: 7.8 },
    },
    verdict: 'Zajišťuje dlouhodobou rozšiřitelnost ekosystému, jak přibývají nové AI harnessy.',
  },
];

function avg(nums: number[]): number {
  return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10;
}

export const COUNCIL_MEMBERS = [
  {
    id: 'architect',
    name: 'Architekt systémů',
    focus: 'Vrstvení, odolnost fallbacků a přenositelnost kontextu',
  },
  {
    id: 'security',
    name: 'Bezpečnostní inženýr',
    focus: 'Sandbox, ochrana tajemství, audit a kontrola zápisů',
  },
  {
    id: 'dx',
    name: 'DX & Harness integrátor',
    focus: 'Hladká práce napříč agy, claude, opencode, pi, copilot a MCP Apps',
  },
  {
    id: 'finops',
    name: 'FinOps & Výkonnostní analytik',
    focus: 'Kvóty, TTFT latence, tokenová úspora a proveditelnost v Node.js 26',
  },
] as const;

export const ROADMAP_IDEAS: CouncilIdea[] = RAW_IDEAS.map((item) => {
  const v = item.councilVotes;
  const importance = avg([
    v.architect.importance,
    v.security.importance,
    v.dx.importance,
    v.finops.importance,
  ]);
  const feasibility = avg([
    v.architect.feasibility,
    v.security.feasibility,
    v.dx.feasibility,
    v.finops.feasibility,
  ]);
  const compositeScore = Math.round((importance * 0.6 + feasibility * 0.4) * 100) / 100;
  return {
    ...item,
    rank: 0,
    importance,
    feasibility,
    compositeScore,
    implemented: item.effort === 'S' || item.effort === 'M' || item.effort === 'L',
  };
})
  .sort((a, b) => {
    if (b.compositeScore !== a.compositeScore) return b.compositeScore - a.compositeScore;
    if (b.importance !== a.importance) return b.importance - a.importance;
    return b.feasibility - a.feasibility;
  })
  .map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));
