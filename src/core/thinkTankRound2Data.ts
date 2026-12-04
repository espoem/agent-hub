export type ProdIdeaCategory =
  | 'Produkční spolehlivost & HA'
  | 'Bezpečnost, RBAC & Compliance'
  | 'Sandbox & Izolace v2'
  | 'Observabilita, SLO & FinOps'
  | 'Orchestrace & Distribuce'
  | 'DX, Enterprise Integrace & Governance';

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
    name: 'Architekt spolehlivosti (HA)',
    focus: 'Odolnost proti výpadkům, idempotence, replikace dat a zero-downtime nasazení',
  },
  {
    id: 'security',
    name: 'Bezpečnost, RBAC & Compliance',
    focus: 'Zero-trust identita (mTLS/OIDC), policy-as-code firewall, audity SOC2/EU AI Act',
  },
  {
    id: 'sre',
    name: 'SRE & Platform inženýr',
    focus: 'SLO/error budgety, chaos testy, kontejnerové/microVM fondy a provozní runbooky',
  },
  {
    id: 'productFinops',
    name: 'Produkt & Enterprise FinOps',
    focus: 'Chargeback na PR/týmy, nativní CI/PR integrace, deterministické regrese a adopce',
  },
] as const;

const RAW_PROD_IDEAS: RawProdIdea[] = [
  {
    id: 'PROD-01',
    title: 'Zero-Downtime Hot-Reload konfigurace s atomickým rollbackem',
    category: 'Produkční spolehlivost & HA',
    effort: 'S',
    targetLayer: 'src/core/store.ts · server.ts',
    description:
      'Sledování změn v config/agents.json s plnou Zod + ToS validací před aplikací, generacemi konfigurace a automatickým návratem k poslední zdravé verzi při chybě.',
    productionImpact: 'Odstraňuje restarty hubu při úpravě modelů, kvót či sandbox pravidel a eliminuje výpadky aktivních SSE/MCP spojení.',
    verdict: 'Okamžitá produkční výhra s minimálním rizikem a vysokým přínosem pro denní provoz.',
    councilVotes: {
      reliability: { importance: 9.5, feasibility: 9.4 },
      security: { importance: 8.8, feasibility: 9.2 },
      sre: { importance: 9.6, feasibility: 9.5 },
      productFinops: { importance: 8.6, feasibility: 9.3 },
    },
  },
  {
    id: 'PROD-02',
    title: 'Idempotentní klíče úloh a Dead-Letter Queue (DLQ) pro selhané běhy',
    category: 'Produkční spolehlivost & HA',
    effort: 'S',
    targetLayer: 'src/core/taskService.ts · src/core/store.ts',
    description:
      'Každý požadavek z MCP, A2A, cronu nebo DAG uzlu nese Idempotency-Key bránící duplicitnímu spuštění; trvale selhané úlohy končí v DLQ s možností inspekce a bezpečného replaye.',
    productionImpact: 'Zabraňuje dvojitému účtování tokenů a kolizím git worktree při síťových retry pokusech klientů.',
    verdict: 'Základní produkční vzor pro spolehlivé distribuované volání napříč MCP a A2A.',
    councilVotes: {
      reliability: { importance: 9.7, feasibility: 9.1 },
      security: { importance: 8.4, feasibility: 9.0 },
      sre: { importance: 9.4, feasibility: 9.2 },
      productFinops: { importance: 9.0, feasibility: 9.0 },
    },
  },
  {
    id: 'PROD-03',
    title: 'Automatické zálohování SQLite WAL (Online Backup API + PITR snapshoty)',
    category: 'Produkční spolehlivost & HA',
    effort: 'S',
    targetLayer: 'src/core/store.ts · src/cli/hub.ts',
    description:
      'Periodické konzistentní zálohy běžící databáze pomocí SQLite VACUUM INTO / backup API, volitelné AES-256-GCM šifrování záloh, retenční politika a CLI příkaz pro obnovu v čase.',
    productionImpact: 'Garantuje RPO pod 15 minut a bezpečnou obnovu paměti, auditního řetězce i historie DAG běhů bez zamykání zápisů.',
    verdict: 'Nezbytný základ provozní odolnosti před nasazením v týmu.',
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
    category: 'Bezpečnost, RBAC & Compliance',
    effort: 'M',
    targetLayer: 'src/core/security.ts · src/core/policies.ts',
    description:
      'Kontrolní vrstva před spuštěním každého nástroje a před zápisem diffu, která detekuje nepřímou prompt injection z repozitáře/logů a vynucuje deklarativní pravidla (OPA/Rego nebo JSON policy) nad cestami, příkazy a exfiltračními vzory.',
    productionImpact: 'Výrazně snižuje riziko kompromitace agenta podstrčeným README/issue komentářem při autonomních bězích.',
    verdict: 'Kritický bezpečnostní milník pro produkční použití autonomních agentů nad reálnými repozitáři.',
    councilVotes: {
      reliability: { importance: 8.8, feasibility: 8.1 },
      security: { importance: 9.9, feasibility: 8.3 },
      sre: { importance: 8.7, feasibility: 8.2 },
      productFinops: { importance: 8.8, feasibility: 8.0 },
    },
  },
  {
    id: 'PROD-05',
    title: 'Hardware-backed Secret Broker (OS Keychain / Vault / 1Password CLI)',
    category: 'Bezpečnost, RBAC & Compliance',
    effort: 'M',
    targetLayer: 'src/core/security.ts · src/core/federation.ts',
    description:
      'Nahrazuje statické klíče v .env krátkodobými tajemstvími načítanými za běhu z macOS Keychain, Linux Secret Service, HashiCorp Vault nebo 1Password CLI — nikdy se nezapisují na disk ani do děděného prostředí sandboxu.',
    productionImpact: 'Snižuje dopad úniku .env souboru na nulu a podporuje automatickou rotaci API klíčů i A2A federace.',
    verdict: 'Silný krok k enterprise hygieně tajemství bez zhoršení lokálního DX.',
    councilVotes: {
      reliability: { importance: 8.4, feasibility: 8.3 },
      security: { importance: 9.8, feasibility: 8.6 },
      sre: { importance: 9.0, feasibility: 8.5 },
      productFinops: { importance: 8.3, feasibility: 8.4 },
    },
  },
  {
    id: 'PROD-06',
    title: 'SLO & Error-Budget Burn-Rate alerting pro role a harnessy',
    category: 'Observabilita, SLO & FinOps',
    effort: 'S',
    targetLayer: 'src/core/finops.ts · server.ts',
    description:
      'Definice cílových SLO (např. 99 % úspěšnost role implementer, p95 TTFT < 4 s) s výpočtem multi-window burn rate (5 min / 1 h) a včasným varováním ještě před vyčerpáním chybového rozpočtu.',
    productionImpact: 'Nahrazuje reaktivní ladění výpadků proaktivním řízením kvality služby s přesnými signály pro SRE.',
    verdict: 'Vysoká přidaná hodnota nad již existující telemetrií v SQLite.',
    councilVotes: {
      reliability: { importance: 9.1, feasibility: 9.2 },
      security: { importance: 7.8, feasibility: 9.0 },
      sre: { importance: 9.6, feasibility: 9.3 },
      productFinops: { importance: 8.9, feasibility: 9.1 },
    },
  },
  {
    id: 'PROD-07',
    title: 'Webhook & ChatOps notifikace incidentů a schválení (Slack / Teams / PagerDuty)',
    category: 'Observabilita, SLO & FinOps',
    effort: 'S',
    targetLayer: 'src/core/taskService.ts · server.ts',
    description:
      'Podepsané HMAC odchozí webhooky pro události INPUT_REQUIRED, otevřený breaker, DLP nález, FinOps strop a selhání DAG vlny — včetně interaktivního schválení patche přímo ze Slacku/Teams.',
    productionImpact: 'Zkracuje dobu čekání na lidské schválení (MTTR/MTTA) z hodin na minuty při zachování plné auditní stopy.',
    verdict: 'Rychle implementovatelná integrace s obrovským dopadem na týmovou rychlost.',
    councilVotes: {
      reliability: { importance: 8.6, feasibility: 9.2 },
      security: { importance: 8.5, feasibility: 9.0 },
      sre: { importance: 9.3, feasibility: 9.3 },
      productFinops: { importance: 9.4, feasibility: 9.2 },
    },
  },
  {
    id: 'PROD-08',
    title: 'GitHub / GitLab PR Bot a nativní Check-Run brána',
    category: 'DX, Enterprise Integrace & Governance',
    effort: 'M',
    targetLayer: 'src/transports/ · src/core/patchReview.ts',
    description:
      'Přímé napojení na Pull/Merge Requesty: publikuje výsledky Test & Lint Gate, ToS auditu, nákladů a Council review jako GitHub Check Runs s inline komentáři na konkrétní hunky.',
    productionImpact: 'Vkládá výstupy Agent Hubu přímo do standardního PR workflow bez ručního kopírování diffů.',
    verdict: 'Nejžádanější týmová integrace pro zavedení hubu do produkčních CI/CD pipeline.',
    councilVotes: {
      reliability: { importance: 8.5, feasibility: 8.5 },
      security: { importance: 9.0, feasibility: 8.4 },
      sre: { importance: 8.6, feasibility: 8.6 },
      productFinops: { importance: 9.7, feasibility: 8.7 },
    },
  },
  {
    id: 'PROD-09',
    title: 'RBAC, Multi-Tenant Workspaces a OIDC / SSO autentizace',
    category: 'Bezpečnost, RBAC & Compliance',
    effort: 'L',
    targetLayer: 'server.ts · src/core/store.ts',
    description:
      'Oddělené projekty/tenanti s rolemi (Viewer, Developer, Approver, Admin), ověřením uživatelů přes OIDC (Google, Okta, GitHub, Entra ID) a přiřazením každého schválení patche konkrétní identitě.',
    productionImpact: 'Umožňuje nasadit sdílený týmový Agent Hub bez sdílení jednoho globálního Bearer tokenu.',
    verdict: 'Nutný předpoklad pro firemní nasazení nad 5 vývojáři.',
    councilVotes: {
      reliability: { importance: 8.8, feasibility: 7.4 },
      security: { importance: 9.9, feasibility: 7.6 },
      sre: { importance: 8.7, feasibility: 7.5 },
      productFinops: { importance: 9.5, feasibility: 7.3 },
    },
  },
  {
    id: 'PROD-10',
    title: 'Warm Microsandbox Snapshot Pool (sub-300ms start microVM)',
    category: 'Sandbox & Izolace v2',
    effort: 'M',
    targetLayer: 'src/core/sandbox.ts · src/core/runner.ts',
    description:
      'Předehřátý fond snapshotů Microsandbox (`msb`) se sdíleným read-only base obrazem a copy-on-write overlayem pro okamžité spouštění izolovaných agentů bez sekundové latence bootu.',
    productionImpact: 'Snižuje režii hardwarové microVM izolace pod 300 ms, takže ji lze zapnout jako výchozí i pro rychlé iterace.',
    verdict: 'Řeší hlavní překážku plošného nasazení microVM sandboxů v každodenním vývoji.',
    councilVotes: {
      reliability: { importance: 8.9, feasibility: 7.8 },
      security: { importance: 9.4, feasibility: 8.0 },
      sre: { importance: 9.0, feasibility: 7.7 },
      productFinops: { importance: 8.8, feasibility: 7.6 },
    },
  },
  {
    id: 'PROD-11',
    title: 'Strukturované výstupy (JSON Schema Enforcement + auto-repair smyčka)',
    category: 'Orchestrace & Distribuce',
    effort: 'S',
    targetLayer: 'src/core/runner.ts · src/core/dag.ts',
    description:
      'Volitelná validace odpovědi agenta proti Zod / JSON Schema; při porušení formátu provede automatickou cílenou opravu s minimálním promptem před předáním dalšímu uzlu DAGu.',
    productionImpact: 'Eliminuje tiché rozpadání automatizovaných pipeline a zvyšuje determinismus předávání dat mezi harnessy.',
    verdict: 'Nízká pracnost, okamžité zvýšení spolehlivosti DAG a Council syntézy.',
    councilVotes: {
      reliability: { importance: 9.3, feasibility: 9.1 },
      security: { importance: 8.2, feasibility: 9.0 },
      sre: { importance: 8.6, feasibility: 9.1 },
      productFinops: { importance: 9.1, feasibility: 9.0 },
    },
  },
  {
    id: 'PROD-12',
    title: 'Automatický SBOM, kontrola zranitelností a licencí na agent diffu',
    category: 'Bezpečnost, RBAC & Compliance',
    effort: 'S',
    targetLayer: 'src/core/patchReview.ts · src/core/taskService.ts',
    description:
      'Rozšíření Test & Lint Gate o inspekci nově přidaných závislostí v package.json/lockfiles (kontrola CVE, zakázaných licencí typu GPL/AGPL a typosquatting balíčků před lidským review).',
    productionImpact: 'Brání zanesení halucinovaných nebo zranitelných balíčků (slopsquatting) do produkčního repozitáře.',
    verdict: 'Velmi účinná ochrana supply-chainu s jednoduchým napojením na existující gate.',
    councilVotes: {
      reliability: { importance: 8.4, feasibility: 9.0 },
      security: { importance: 9.6, feasibility: 9.1 },
      sre: { importance: 8.3, feasibility: 8.9 },
      productFinops: { importance: 8.5, feasibility: 9.0 },
    },
  },
  {
    id: 'PROD-13',
    title: 'FinOps Chargeback & atribuce nákladů na git větev, PR a tým',
    category: 'Observabilita, SLO & FinOps',
    effort: 'S',
    targetLayer: 'src/core/finops.ts · src/core/store.ts',
    description:
      'Přiřazuje reálnou i odhadovanou spotřebu tokenů a USD k metadatům repozitáře, větve, ticket ID a uživatele s měsíčním CSV/JSON reportem a detekcí nákladových anomálií.',
    productionImpact: 'Dává managementu i týmům transparentní přehled návratnosti investice do jednotlivých harnessů a rolí.',
    verdict: 'Rychlé rozšíření nad stávajícími tabulkami telemetry a budgets.',
    councilVotes: {
      reliability: { importance: 7.6, feasibility: 9.3 },
      security: { importance: 7.4, feasibility: 9.2 },
      sre: { importance: 8.2, feasibility: 9.1 },
      productFinops: { importance: 9.7, feasibility: 9.4 },
    },
  },
  {
    id: 'PROD-14',
    title: 'Deterministický Replay Regression Harness pro CI (Golden Tasks)',
    category: 'DX, Enterprise Integrace & Governance',
    effort: 'M',
    targetLayer: 'src/core/lFeatures.test.ts · src/cli/hub.ts',
    description:
      'Umožní uložit reálné produkční úlohy a jejich očekávané chování (routing rozhodnutí, policy výsledky, sandbox parametry, schválené patche) jako golden sadu spouštěnou v CI před každým upgradem promptů nebo modelů.',
    productionImpact: 'Zachycuje regrese v routingu, ToS pravidlech i kvalitě výstupů ještě před nasazením nové konfigurace.',
    verdict: 'Zásadní inženýrská disciplína pro dlouhodobě udržitelný AI provoz.',
    councilVotes: {
      reliability: { importance: 9.4, feasibility: 8.5 },
      security: { importance: 8.6, feasibility: 8.6 },
      sre: { importance: 9.1, feasibility: 8.5 },
      productFinops: { importance: 8.9, feasibility: 8.4 },
    },
  },
  {
    id: 'PROD-15',
    title: 'mTLS & SPIFFE/SPIRE vzájemná autentizace pro A2A Federaci',
    category: 'Bezpečnost, RBAC & Compliance',
    effort: 'M',
    targetLayer: 'src/core/federation.ts · src/transports/a2aHttp.ts',
    description:
      'Plnohodnotné vzájemné TLS s krátkodobými X.509 certifikáty (SPIFFE IDs), ověřováním klientských certifikátů na /a2a endpointu a automatickou rotací bez dlouhodobých Bearer tokenů.',
    productionImpact: 'Uzavírá zero-trust síťovou bezpečnost mezi lokálními vývojářskými huby a vzdálenými GPU/build workery.',
    verdict: 'Přirozený produkční upgrade stávající A2A federace z IDEA-28.',
    councilVotes: {
      reliability: { importance: 8.5, feasibility: 8.0 },
      security: { importance: 9.7, feasibility: 8.2 },
      sre: { importance: 8.8, feasibility: 7.9 },
      productFinops: { importance: 7.9, feasibility: 7.8 },
    },
  },
  {
    id: 'PROD-16',
    title: 'Externí HA úložiště (PostgreSQL / LibSQL-Turso adaptér) s čtecími replikami',
    category: 'Produkční spolehlivost & HA',
    effort: 'L',
    targetLayer: 'src/core/store.ts',
    description:
      'Zavedení rozhraní `HubStorageAdapter` tak, aby lokální vývoj běžel na nulově-konfigurovatelném `node:sqlite`, zatímco produkční cluster mohl přepnout na sdílené PostgreSQL nebo LibSQL s HA failoverem.',
    productionImpact: 'Odstraňuje limit jediného uzlu u lokálního SQLite souboru při horizontálním škálování týmového hubu.',
    verdict: 'Klíčová architektonická brána pro multi-replica provoz v cloudu.',
    councilVotes: {
      reliability: { importance: 9.6, feasibility: 7.4 },
      security: { importance: 8.7, feasibility: 7.8 },
      sre: { importance: 9.4, feasibility: 7.6 },
      productFinops: { importance: 8.9, feasibility: 7.2 },
    },
  },
  {
    id: 'PROD-17',
    title: 'Dynamický AST Context Budgeter (chytré ořezávání zdrojových souborů)',
    category: 'Orchestrace & Distribuce',
    effort: 'M',
    targetLayer: 'src/core/runner.ts · src/core/sync.ts',
    description:
      'Místo vkládání celých souborů do promptu sestavuje kompaktní AST mapu symbolů, signatur a dotčených funkcí přesně do rozpočtu kontextového okna cílového harnessu.',
    productionImpact: 'Snižuje spotřebu vstupních tokenů o 40–65 % a zvyšuje přesnost menších/lokálních modelů.',
    verdict: 'Výrazný výkonnostní i finanční násobič napříč všemi rolemi.',
    councilVotes: {
      reliability: { importance: 8.6, feasibility: 8.2 },
      security: { importance: 7.5, feasibility: 8.5 },
      sre: { importance: 8.1, feasibility: 8.3 },
      productFinops: { importance: 9.6, feasibility: 8.2 },
    },
  },
  {
    id: 'PROD-18',
    title: 'Podepsané kotvení auditního logu a WORM export (S3 Object Lock / Sigstore)',
    category: 'Bezpečnost, RBAC & Compliance',
    effort: 'M',
    targetLayer: 'src/core/security.ts · src/core/store.ts',
    description:
      'Periodické podepisování kořenového SHA-256 hashe tabulky events (Ed25519 / KMS) a neměnný export do WORM úložiště (S3 Object Lock / GCS Bucket Lock) pro externí forenzní ověření.',
    productionImpact: 'Zabraňuje i lokálnímu přepsání celé SQLite databáze útočníkem s přístupem na disk.',
    verdict: 'Povyšuje stávající lokální hash-chain na auditní standard regulovaných odvětví.',
    councilVotes: {
      reliability: { importance: 8.2, feasibility: 8.4 },
      security: { importance: 9.5, feasibility: 8.5 },
      sre: { importance: 8.4, feasibility: 8.3 },
      productFinops: { importance: 8.1, feasibility: 8.2 },
    },
  },
  {
    id: 'PROD-19',
    title: 'Interaktivní DAG Canvas s pozastavením, úpravou a znovuspouštěním jednoho uzlu',
    category: 'Orchestrace & Distribuce',
    effort: 'M',
    targetLayer: 'src/core/dag.ts · src/ui/components/DagOrchestratorPanel.tsx',
    description:
      'Rozšíření DAG orchestrátoru o živou vizualizaci vln, stavů uzlů, možnost pozastavit běh mezi vlnami, upravit prompt jednoho uzlu a zopakovat pouze selhaný podstrom bez opakování hotových vln.',
    productionImpact: 'Šetří drahé běhy při selhání třetí vlny velkého refaktoringu a zpřehledňuje debugging.',
    verdict: 'Nejpřínosnější ergonomické vylepšení nad novým DAG motorem ze skupiny L.',
    councilVotes: {
      reliability: { importance: 8.8, feasibility: 8.3 },
      security: { importance: 7.9, feasibility: 8.4 },
      sre: { importance: 8.5, feasibility: 8.2 },
      productFinops: { importance: 9.2, feasibility: 8.1 },
    },
  },
  {
    id: 'PROD-20',
    title: 'Chaos Engineering & Fault-Injection sada pro fallbacky a breakery',
    category: 'Produkční spolehlivost & HA',
    effort: 'S',
    targetLayer: 'src/core/runner.ts · src/core/federation.ts',
    description:
      'Řízené scénáře injekce poruch (umělé 429, latence 8 s, přerušený SSE stream, pád sandboxu, timeout federovaného peeru) pro pravidelné game-day ověření fallback řetězců.',
    productionImpact: 'Ověřuje, že záložní cesty a worktree rollback skutečně fungují dříve, než nastane ostrý výpadek poskytovatele.',
    verdict: 'Skvělý poměr cena/výkon pro udržení vysoké spolehlivosti.',
    councilVotes: {
      reliability: { importance: 9.0, feasibility: 9.0 },
      security: { importance: 8.0, feasibility: 8.9 },
      sre: { importance: 9.4, feasibility: 9.1 },
      productFinops: { importance: 7.8, feasibility: 8.9 },
    },
  },
  {
    id: 'PROD-21',
    title: 'Canary nasazení a Shadow Traffic pro změny v agents.json a politikách',
    category: 'Produkční spolehlivost & HA',
    effort: 'M',
    targetLayer: 'src/core/runner.ts · src/core/policies.ts',
    description:
      'Umožní přesměrovat např. 10 % read-only požadavků na nový model nebo novou routing politiku s automatickým porovnáním TTFT, chybovosti a kvality před 100% přepnutím.',
    productionImpact: 'Eliminuje plošné zhoršení kvality při migraci na nové verze CLI harnessů nebo modelů.',
    verdict: 'Produkčně osvědčený rollout vzor přímo aplikovaný na multi-harness routing.',
    councilVotes: {
      reliability: { importance: 9.1, feasibility: 8.1 },
      security: { importance: 8.0, feasibility: 8.2 },
      sre: { importance: 9.0, feasibility: 8.2 },
      productFinops: { importance: 8.8, feasibility: 8.0 },
    },
  },
  {
    id: 'PROD-22',
    title: 'Egress Proxy účtování a přesná telemetrie tokenů pro srt sandbox',
    category: 'Sandbox & Izolace v2',
    effort: 'M',
    targetLayer: 'src/core/sandbox.ts · src/core/finops.ts',
    description:
      'Propojuje síťovou proxy vrstvu Anthropic `srt` s FinOps účtováním hubu: loguje každé povolené i zablokované spojení (doména, objem dat, stav) a hlásí pokusy o nepovolený egress v jednotném logu.',
    productionImpact: 'Dává bezpečnostnímu týmu 100% viditelnost do síťového chování každého izolovaného agenta.',
    verdict: 'Posouvá `srt` integraci z prostého spouštění na plně auditovatelnou síťovou bránu.',
    councilVotes: {
      reliability: { importance: 8.2, feasibility: 7.9 },
      security: { importance: 9.4, feasibility: 8.1 },
      sre: { importance: 8.6, feasibility: 8.0 },
      productFinops: { importance: 8.7, feasibility: 7.8 },
    },
  },
  {
    id: 'PROD-23',
    title: 'Per-Tenant Fair-Share plánovač fronty a adaptivní backpressure',
    category: 'Orchestrace & Distribuce',
    effort: 'M',
    targetLayer: 'src/core/taskService.ts · src/core/scheduler.ts',
    description:
      'Zamezuje tomu, aby jedna velká DAG vlna nebo cron úloha zahltila kvóty celého týmu: zavádí prioritní třídy (interactive > PR review > background), vážené sdílení a řízený HTTP 429 backpressure.',
    productionImpact: 'Garantuje nízkou odezvu interaktivních požadavků v IDE i během špičkových dávkových běhů.',
    verdict: 'Klíčové při přechodu ze single-user lokálního hubu na sdílený server.',
    councilVotes: {
      reliability: { importance: 9.0, feasibility: 8.2 },
      security: { importance: 7.9, feasibility: 8.4 },
      sre: { importance: 9.1, feasibility: 8.3 },
      productFinops: { importance: 8.6, feasibility: 8.1 },
    },
  },
  {
    id: 'PROD-24',
    title: 'Air-Gapped Enterprise režim a lokální registr modelů (vLLM / Ollama Pool)',
    category: 'Sandbox & Izolace v2',
    effort: 'M',
    targetLayer: 'src/core/runner.ts · src/core/sandbox.ts',
    description:
      'Tvrdý vypínač zakazující veškeré externí cloudové API hovory na úrovni konfigurace i sandboxu s vyvažováním zátěže napříč lokálním poolem vLLM/Ollama GPU uzlů.',
    productionImpact: 'Umožňuje použití Agent Hubu v bankách, obraně a na citlivých proprietárních kódech s nulovým únikem dat.',
    verdict: 'Otevírá zcela nový segment vysoce regulovaných nasazení.',
    councilVotes: {
      reliability: { importance: 8.4, feasibility: 8.3 },
      security: { importance: 9.6, feasibility: 8.5 },
      sre: { importance: 8.5, feasibility: 8.2 },
      productFinops: { importance: 8.8, feasibility: 8.1 },
    },
  },
  {
    id: 'PROD-25',
    title: 'Knihovna vlastních evaluačních brán (LLM-as-a-Judge & Rubric Gate)',
    category: 'DX, Enterprise Integrace & Governance',
    effort: 'M',
    targetLayer: 'src/core/plugins.ts · src/core/taskService.ts',
    description:
      'Rozšíření Plugin SDK o typované hodnoticí rubriky (bezpečnost, styl kódu, pokrytí testy, dokumentace), které bodují diff před lidským review a blokují zjevně nekvalitní výstupy.',
    productionImpact: 'Snižuje únavu recenzentů a standardizuje technickou kvalitu napříč různými AI modely.',
    verdict: 'Přirozeně využívá existující Plugin SDK a Council architekturu.',
    councilVotes: {
      reliability: { importance: 8.3, feasibility: 8.4 },
      security: { importance: 8.6, feasibility: 8.3 },
      sre: { importance: 7.8, feasibility: 8.4 },
      productFinops: { importance: 9.1, feasibility: 8.5 },
    },
  },
  {
    id: 'PROD-26',
    title: 'Session Recording & Time-Travel Debugger pro běhy agentů',
    category: 'Observabilita, SLO & FinOps',
    effort: 'M',
    targetLayer: 'src/core/store.ts · src/ui/components/EventLogView.tsx',
    description:
      'Časová osa spojující prompt, vstřiknuté paměti, routing rozhodnutí, fallback hopy, stdout/stderr chunk stream, sandbox výstup a výsledný diff do jedné přehrávatelné stopy.',
    productionImpact: 'Zkracuje analýzu „proč agent udělal chybnou úpravu“ z desítek minut na sekundy.',
    verdict: 'Výrazné zlepšení pozorovatelnosti a důvěry vývojářů v orchestraci.',
    councilVotes: {
      reliability: { importance: 8.6, feasibility: 8.1 },
      security: { importance: 8.3, feasibility: 8.2 },
      sre: { importance: 8.9, feasibility: 8.0 },
      productFinops: { importance: 9.0, feasibility: 8.0 },
    },
  },
  {
    id: 'PROD-27',
    title: 'Multi-Region A2A Geo-Routing s výběrem peeru podle latence a zatížení',
    category: 'Orchestrace & Distribuce',
    effort: 'L',
    targetLayer: 'src/core/federation.ts · src/core/runner.ts',
    description:
      'Dynamické směrování federovaných úloh mezi více regionálními A2A peery podle živé latence sondy, aktuální kapacity fronty a datové rezidence (např. EU-only data residency pravidlo).',
    productionImpact: 'Zajišťuje geografickou odolnost i splnění požadavků GDPR na lokalitu zpracování dat.',
    verdict: 'Důležité pro globální týmy a distribuované GPU build farmy.',
    councilVotes: {
      reliability: { importance: 8.8, feasibility: 7.2 },
      security: { importance: 8.9, feasibility: 7.4 },
      sre: { importance: 8.7, feasibility: 7.1 },
      productFinops: { importance: 8.4, feasibility: 7.0 },
    },
  },
  {
    id: 'PROD-28',
    title: 'Generátor Compliance Evidence balíčků (SOC 2 / ISO 27001 / EU AI Act)',
    category: 'Bezpečnost, RBAC & Compliance',
    effort: 'S',
    targetLayer: 'src/core/security.ts · src/core/tosCompliance.ts',
    description:
      'Jedním klikem nebo CLI příkazem sestaví podepsaný report za zvolené období: ověření SHA-256 řetězce, přehled ToS souladu, DLP statistik, sandbox profilů a všech lidských schválení patchů.',
    productionImpact: 'Šetří desítky hodin při bezpečnostních auditech a dotaznících enterprise zákazníků.',
    verdict: 'Velmi snadná nadstavba nad již sbíranými daty s vysokou obchodní hodnotou.',
    councilVotes: {
      reliability: { importance: 7.5, feasibility: 9.2 },
      security: { importance: 9.3, feasibility: 9.1 },
      sre: { importance: 7.9, feasibility: 9.0 },
      productFinops: { importance: 9.1, feasibility: 9.2 },
    },
  },
  {
    id: 'PROD-29',
    title: 'Obousměrný LSP & IDE Diagnostics Bridge pro MCP/ACP klienty',
    category: 'DX, Enterprise Integrace & Governance',
    effort: 'M',
    targetLayer: 'src/transports/mcpServer.ts · src/transports/acpStdio.ts',
    description:
      'Napojení na živé typové chyby, varování a reference z Language Serveru (TypeScript, Rust, Go, Python), takže agenti dostávají přesné diagnostiky v reálném čase bez spouštění celého buildu.',
    productionImpact: 'Snižuje počet opravných iterací agenta `implementer` a urychluje průchod Test & Lint bránou.',
    verdict: 'Silná kvalitativní výhoda pro vývojářské workflow v IDE.',
    councilVotes: {
      reliability: { importance: 8.4, feasibility: 7.7 },
      security: { importance: 7.2, feasibility: 8.1 },
      sre: { importance: 7.6, feasibility: 7.8 },
      productFinops: { importance: 9.2, feasibility: 7.8 },
    },
  },
  {
    id: 'PROD-30',
    title: 'Kubernetes Operator & Helm Chart pro škálovatelné A2A Worker Pooly',
    category: 'Produkční spolehlivost & HA',
    effort: 'L',
    targetLayer: 'deploy/helm · src/transports/a2aHttp.ts',
    description:
      'Produkční Helm chart, liveness/readiness sondy, PodSecurityStandards (restricted), HPA škálování podle délky fronty a předkonfigurovaný sidecar pro Microsandbox / rootless kontejnery.',
    productionImpact: 'Standardizuje nasazení Agent Hubu do firemních Kubernetes clusterů s opakovatelným IaC.',
    verdict: 'Završuje přechod od lokálního nástroje k plnohodnotné enterprise platformě.',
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
  .sort((a, b) => {
    if (b.compositeScore !== a.compositeScore) return b.compositeScore - a.compositeScore;
    if (b.importance !== a.importance) return b.importance - a.importance;
    return b.feasibility - a.feasibility;
  })
  .map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));
