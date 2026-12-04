import type {
  ExecutionOrigin,
  ExecutorBackendConfig,
  HarnessId,
  HubConfig,
  TosCoordinationMode,
} from './types';

export const DEFAULT_TOS_COORDINATION_MODE: TosCoordinationMode = 'cross-harness-official-cli';

export type TosRiskLevel = 'high' | 'medium' | 'low' | 'none';

export type TosBillingMode =
  | 'consumer-subscription'
  | 'api-key-byok'
  | 'free-api-tier'
  | 'local-offline'
  | 'protocol';

export type TosBlockCode =
  | 'unattended_cron_prohibited'
  | 'git_hook_prohibited'
  | 'parallel_race_prohibited'
  | 'council_fanout_prohibited'
  | 'dag_fanout_prohibited'
  | 'shadow_benchmark_prohibited'
  | 'same_harness_fanout_prohibited'
  | 'unofficial_binary_or_proxy_prohibited'
  | 'nested_claude_session'
  | 'concurrency_limit'
  | 'min_interval_pacing';

export interface HarnessTosGuardrails {
  /** Whether unattended scheduled cron jobs may invoke this harness without a pay-as-you-go API key. */
  allowUnattendedCron: boolean;
  /** Whether git-hook automation may invoke this harness without a pay-as-you-go API key. */
  allowGitHookTrigger: boolean;
  /** Whether speculative hedged race calls (which may abort mid-stream) are permitted. */
  allowParallelRace: boolean;
  /** Whether parallel council member fan-out is permitted. */
  allowCouncilFanout: boolean;
  /** Whether parallel Shadow A/B benchmarking is permitted on consumer subscription credentials. */
  allowShadowBenchmark: boolean;
  /** Whether `force: true` is ever allowed to bypass quota/breaker guards (always false for cloud providers). */
  allowForceBypassQuota: boolean;
  /** Maximum simultaneous in-flight invocations per agent to prevent bot/account-sharing flags. */
  maxConcurrentCalls: number;
  /** Minimum delay (ms) between consecutive invocations for human-paced compliance / RPM limits. */
  minIntervalMs: number;
  /** Env vars indicating official pay-as-you-go API key billing instead of consumer subscription OAuth. */
  apiKeyEnvVars: string[];
  /** Official CLI binary required (never extract or proxy OAuth tokens directly over HTTP). */
  requiresOfficialBinaryOnly: boolean;
}

export interface HarnessTosPolicy {
  harness: HarnessId;
  name: string;
  vendor: string;
  riskLevel: TosRiskLevel;
  defaultBillingMode: TosBillingMode;
  policySummary: string;
  officialAccessRule: string;
  prohibitedPatterns: string[];
  safeAlternatives: string[];
  guardrails: HarnessTosGuardrails;
}

export interface TosGuardEvaluation {
  allowed: boolean;
  code?: TosBlockCode;
  reason?: string;
  recommendation?: string;
  billingDetected: 'api-key' | 'subscription' | 'free-tier' | 'local';
}

export interface ProviderErrorClassification {
  category: 'tos_or_auth_lockout' | 'gateway_quota_exhausted' | 'rate_limit' | 'transient';
  abortRemainingChain: boolean;
  immediateTrip: boolean;
  recommendedCooldownMs: number;
  reason: string;
}

export interface TosAuditFinding {
  severity: 'pass' | 'warn' | 'fail';
  scope: string;
  harness: HarnessId;
  message: string;
  remediation?: string;
}

export interface HarnessTosAuditRow {
  harness: HarnessId;
  name: string;
  vendor: string;
  riskLevel: TosRiskLevel;
  billingDetected: 'api-key' | 'subscription' | 'free-tier' | 'local' | 'protocol';
  configuredAgents: string[];
  status: 'compliant' | 'warning' | 'violation';
  guardrails: HarnessTosGuardrails;
  officialAccessRule: string;
  prohibitedPatterns: string[];
  safeAlternatives: string[];
  findings: TosAuditFinding[];
}

export interface HubTosAuditReport {
  auditedAt: string;
  coordinationMode: TosCoordinationMode;
  overallStatus: 'compliant' | 'warning' | 'violation';
  summary: {
    compliant: number;
    warning: number;
    violation: number;
  };
  harnesses: HarnessTosAuditRow[];
  findings: TosAuditFinding[];
}

export const TOS_AUDIT_HARNESS_ORDER: readonly HarnessId[] = [
  'claude-code',
  'antigravity',
  'opencode',
  'pi',
  'copilot',
  'amp',
  'codex',
  'openrouter',
  'local-llm',
  'hub-simulator',
  'acp',
];

const PROTOCOL_DEFAULT_GUARDRAILS: HarnessTosGuardrails = {
  allowUnattendedCron: true,
  allowGitHookTrigger: true,
  allowParallelRace: true,
  allowCouncilFanout: true,
  allowShadowBenchmark: true,
  allowForceBypassQuota: false,
  maxConcurrentCalls: 4,
  minIntervalMs: 0,
  apiKeyEnvVars: [],
  requiresOfficialBinaryOnly: false,
};

export const HARNESS_TOS_POLICIES: Record<HarnessId, HarnessTosPolicy> = {
  'claude-code': {
    harness: 'claude-code',
    name: 'Claude Code',
    vendor: 'Anthropic',
    riskLevel: 'high',
    defaultBillingMode: 'consumer-subscription',
    policySummary:
      'Anthropic vyžaduje, aby OAuth předplatné (Pro/Max) používala výhradně neupravená oficiální binárka claude. V režimu multi-harness koordinace hub volá oficiální binárku nejvýše 1× souběžně s FIFO frontou a lidským rozestupem; bezobslužné cron/git-hook smyčky bez ANTHROPIC_API_KEY zůstávají zakázány.',
    officialAccessRule:
      'Neupravená oficiální binárka claude -p (max 1 souběžné volání přes FIFO frontu pro uživatelem spuštěné dotazy vč. cross-harness council/race/DAG), nebo ANTHROPIC_API_KEY pro bezobslužný cron.',
    prohibitedPatterns: [
      'Extrakce nebo proxy OAuth tokenů z Claude Pro/Max do třetích stran či vlastních HTTP klientů',
      'Bezobslužné cron smyčky, git hooky nebo duplicitní paralelní volání stejného předplatného bez ANTHROPIC_API_KEY',
      'Odstraňování proměnné CLAUDECODE za účelem obejití ochrany proti rekurzivnímu spouštění',
      'Obcházení kvót a circuit breakeru přes force=true po chybách 401/403/429',
    ],
    safeAlternatives: [
      'Využívat oficiální binárku claude přes per-vendor FIFO frontu (max 1 souběžný běh / účet) v kombinaci s dalšími oficiálními harnessy',
      'Nastavit ANTHROPIC_API_KEY (Console API) pro bezobslužný cron nebo použít local-llm (Ollama)',
    ],
    guardrails: {
      allowUnattendedCron: false,
      allowGitHookTrigger: false,
      allowParallelRace: false,
      allowCouncilFanout: false,
      allowShadowBenchmark: false,
      allowForceBypassQuota: false,
      maxConcurrentCalls: 1,
      minIntervalMs: 2500,
      apiKeyEnvVars: ['ANTHROPIC_API_KEY'],
      requiresOfficialBinaryOnly: true,
    },
  },
  antigravity: {
    harness: 'antigravity',
    name: 'Google Antigravity (agy)',
    vendor: 'Google',
    riskLevel: 'medium',
    defaultBillingMode: 'consumer-subscription',
    policySummary:
      'Aktualizované Google Antigravity Additional Terms (Clause 6) výslovně povolují neupravenou oficiální binárku agy přes podporovaná rozhraní (headless agy -p, volání jako subagent z jiného harnessu, ACP UI wrapper, MCP/MCP Apps). Zakázána zůstává extrakce OAuth tokenů, použití jako raw model proxy a sdílení/pooling účtů. Případné pozastavení se týká výhradně přístupu k Antigravity (s oficiálním odvoláním) bez dopadu na širší Google účet (Gmail/Drive/Photos).',
    officialAccessRule:
      'Výhradně neupravená oficiální binárka agy -p přes podporovaná rozhraní (subagent, ACP, MCP Apps) s FIFO frontou (max 1 souběžné volání / účet, 5h okno kvóty pro Pro/Ultra); pro bezobslužný cron použít GEMINI_API_KEY / Vertex AI.',
    prohibitedPatterns: [
      'Extrakce nebo přeposílání OAuth tokenů a oprávnění Antigravity do neoficiálních klientů či shimů mimo oficiální runtime',
      'Úprava/obcházení runtime nebo využití Antigravity harnessu jako raw model proxy pro externí agentní smyčku',
      'Sdílení, pooling či přeprodej individuálních oprávnění mezi více uživateli nebo rotace více Google účtů',
      'Bezobslužné cron smyčky, git hooky na spotřebitelském plánu a opakované pokusy po 403 Permission Denied (neobcházet přes force=true)',
    ],
    safeAlternatives: [
      'Volat neupravené agy -p jako subagenta přes per-vendor FIFO frontu (max 1 souběžný běh) s jinými oficiálními harnessy; namísto --agent (~4× spotřeba kvóty od v1.5.17) preferovat AGENTS.md / SKILL.md',
      'Pro bezobslužný cron použít GEMINI_API_KEY (Google AI Studio) / Vertex AI nebo local-llm; v nastavení Antigravity lze vypnout telemetrii a omezit čerpání kreditů (useAiCredits: false)',
    ],
    guardrails: {
      allowUnattendedCron: false,
      allowGitHookTrigger: false,
      allowParallelRace: false,
      allowCouncilFanout: false,
      allowShadowBenchmark: false,
      allowForceBypassQuota: false,
      maxConcurrentCalls: 1,
      minIntervalMs: 3000,
      apiKeyEnvVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      requiresOfficialBinaryOnly: true,
    },
  },
  opencode: {
    harness: 'opencode',
    name: 'OpenCode (Go / Zen)',
    vendor: 'Anomaly / OpenCode',
    riskLevel: 'medium',
    defaultBillingMode: 'consumer-subscription',
    policySummary:
      'OpenCode Go má klouzavé limity (20 % rozpočtu za 5 h, 50 % týdně) a vyžaduje standardní coding-agent vzorce se stabilním session ID. Hub serializuje souběžná sezení do FIFO fronty (1 běh / vendor) a binduje warm démona výhradně na 127.0.0.1.',
    officialAccessRule:
      'Oficiální opencode CLI s lokálním opencode serve --hostname 127.0.0.1, --session a FIFO frontou; pro bezobslužný cron přepnout na OpenCode Zen nebo BYOK.',
    prohibitedPatterns: [
      'Bindování opencode serve na veřejné rozhraní (0.0.0.0) a sdílení osobního Go předplatného',
      'Bezobslužný cron nebo duplicitní souběžné volání stejného Go předplatného bez API klíče',
      'Používání neoficiálních OAuth pluginů třetích stran (Claude/Antigravity/Copilot) uvnitř OpenCode',
    ],
    safeAlternatives: [
      'Spouštět opencode paralelně s jinými oficiálními harnessy (1 běh / vendor přes FIFO frontu)',
      'OpenCode Zen / Console (pay-as-you-go) nebo local-llm (Ollama) pro bezobslužný cron',
    ],
    guardrails: {
      allowUnattendedCron: false,
      allowGitHookTrigger: false,
      allowParallelRace: false,
      allowCouncilFanout: false,
      allowShadowBenchmark: false,
      allowForceBypassQuota: false,
      maxConcurrentCalls: 1,
      minIntervalMs: 1500,
      apiKeyEnvVars: ['OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY'],
      requiresOfficialBinaryOnly: true,
    },
  },
  pi: {
    harness: 'pi',
    name: 'Pi Coding Agent',
    vendor: 'Pi (MIT Open Source)',
    riskLevel: 'medium',
    defaultBillingMode: 'api-key-byok',
    policySummary:
      'Pi je open-source (MIT) bez vlastního ban systému, ale podléhá podmínkám nadřazeného poskytovatele modelu. Hub jej serializuje přes FIFO frontu a pro bezobslužný cron vyžaduje oficiální BYOK API klíč místo spotřebitelského OAuth.',
    officialAccessRule:
      'Oficiální pi --print s FIFO frontou (1 souběžný běh bez BYOK klíče) a s oficiálním API klíčem (BYOK) pro bezobslužnou automatizaci.',
    prohibitedPatterns: [
      'Používání spotřebitelského OAuth přihlášení v Pi pro bezobslužný cron nebo git hooky',
      'Souběžné burst volání na stejném účtu bez nastaveného API klíče (BYOK)',
    ],
    safeAlternatives: [
      'Nastavit explicitní API klíč (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY nebo OPENROUTER_API_KEY)',
      'Pro nulové riziko použít local-llm přes lokální Ollama endpoint',
    ],
    guardrails: {
      allowUnattendedCron: false,
      allowGitHookTrigger: false,
      allowParallelRace: false,
      allowCouncilFanout: false,
      allowShadowBenchmark: false,
      allowForceBypassQuota: false,
      maxConcurrentCalls: 1,
      minIntervalMs: 1500,
      apiKeyEnvVars: [
        'ANTHROPIC_API_KEY',
        'OPENAI_API_KEY',
        'GEMINI_API_KEY',
        'OPENROUTER_API_KEY',
      ],
      requiresOfficialBinaryOnly: true,
    },
  },
  copilot: {
    harness: 'copilot',
    name: 'GitHub Copilot',
    vendor: 'GitHub / Microsoft',
    riskLevel: 'high',
    defaultBillingMode: 'consumer-subscription',
    policySummary:
      'GitHub Acceptable Use Policy zakazuje „excessive automated bulk activity“. Hub spouští výhradně oficiální copilot CLI přes FIFO frontu (max 1 souběžné volání, rozestup 3s), blokuje bezobslužný cron a po 429 aplikuje dlouhý backoff.',
    officialAccessRule:
      'Pouze oficiální copilot CLI / VS Code MCP pro lidským tempem řízené dotazy (max 1 souběžný běh přes FIFO frontu) a s lidským schválením diffu.',
    prohibitedPatterns: [
      'Bezobslužné cron úlohy, git hooky nebo autonomní /yolo smyčky bez lidského schválení',
      'Duplicitní paralelní burst volání přes jeden Copilot účet',
      'Extrakce nebo proxy Copilot OAuth tokenu do neoficiálních nástrojů',
      'Opakované dotazy po HTTP 429 (user_model_rate_limited) bez dlouhého backoffu',
    ],
    safeAlternatives: [
      'Využívat GitHub Copilot jako oddělený oficiální harness (např. syntéza rady nebo fallback) přes FIFO frontu',
      'Automatizované cron úlohy směrovat na local-llm nebo placené API klíče',
    ],
    guardrails: {
      allowUnattendedCron: false,
      allowGitHookTrigger: false,
      allowParallelRace: false,
      allowCouncilFanout: false,
      allowShadowBenchmark: false,
      allowForceBypassQuota: false,
      maxConcurrentCalls: 1,
      minIntervalMs: 3000,
      apiKeyEnvVars: [],
      requiresOfficialBinaryOnly: true,
    },
  },
  amp: {
    harness: 'amp',
    name: 'Sourcegraph Amp',
    vendor: 'Sourcegraph',
    riskLevel: 'medium',
    defaultBillingMode: 'api-key-byok',
    policySummary:
      'Sourcegraph Amp CLI podléhá podmínkám Sourcegraph účtu a poskytovatelů modelů. Hub serializuje spouštění přes FIFO frontu (max 1 souběžný běh bez AMP_API_KEY) a blokuje bezobslužný cron na uživatelském OAuth přihlášení.',
    officialAccessRule:
      'Výhradně oficiální binárka amp přes FIFO frontu (max 1 souběžný běh); pro bezobslužný cron použít AMP_API_KEY nebo local-llm.',
    prohibitedPatterns: [
      'Bezobslužné cron smyčky a git hooky bez explicitního AMP_API_KEY',
      'Extrakce OAuth relace nebo neautorizované paralelní burst volání',
    ],
    safeAlternatives: [
      'Nastavit AMP_API_KEY pro automatizované běhy',
      'Použít local-llm (Ollama) nebo jiný API-key harness pro bezobslužné úlohy',
    ],
    guardrails: {
      allowUnattendedCron: false,
      allowGitHookTrigger: false,
      allowParallelRace: false,
      allowCouncilFanout: false,
      allowShadowBenchmark: false,
      allowForceBypassQuota: false,
      maxConcurrentCalls: 1,
      minIntervalMs: 1500,
      apiKeyEnvVars: ['AMP_API_KEY'],
      requiresOfficialBinaryOnly: true,
    },
  },
  codex: {
    harness: 'codex',
    name: 'OpenAI Codex CLI',
    vendor: 'OpenAI',
    riskLevel: 'medium',
    defaultBillingMode: 'consumer-subscription',
    policySummary:
      'OpenAI Codex CLI při přihlášení přes ChatGPT předplatné podléhá limitům účtu a pravidlům proti automatizovanému zneužití. Hub spouští výhradně oficiální binárku codex přes FIFO frontu (max 1 souběžné volání, rozestup 2s) a pro bezobslužný cron vyžaduje OPENAI_API_KEY.',
    officialAccessRule:
      'Oficiální codex CLI přes per-vendor FIFO frontu pro interaktivní dotazy; pro bezobslužný cron a paralelní běhy nastavit OPENAI_API_KEY.',
    prohibitedPatterns: [
      'Bezobslužné cron úlohy nebo git hooky přes ChatGPT OAuth předplatné bez OPENAI_API_KEY',
      'Extrakce OAuth tokenů z ~/.codex nebo duplicitní paralelní volání',
    ],
    safeAlternatives: [
      'Nastavit OPENAI_API_KEY (platform.openai.com) pro bezobslužné úlohy',
      'Použít local-llm (Ollama) pro offline automatizaci',
    ],
    guardrails: {
      allowUnattendedCron: false,
      allowGitHookTrigger: false,
      allowParallelRace: false,
      allowCouncilFanout: false,
      allowShadowBenchmark: false,
      allowForceBypassQuota: false,
      maxConcurrentCalls: 1,
      minIntervalMs: 2000,
      apiKeyEnvVars: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
      requiresOfficialBinaryOnly: true,
    },
  },
  openrouter: {
    harness: 'openrouter',
    name: 'OpenRouter (:free API)',
    vendor: 'OpenRouter',
    riskLevel: 'low',
    defaultBillingMode: 'free-api-tier',
    policySummary:
      'OpenRouter `:free` modely mají globální limit 20 RPM a 50 RPD (1 000 RPD při kreditu >= $10). Neúspěšné požadavky se do denního limitu započítávají; rotace více účtů/klíčů k obcházení limitů je zakázána.',
    officialAccessRule:
      'Jeden legitimní OPENROUTER_API_KEY s hlavičkami HTTP-Referer a X-Title, dodržování Retry-After a okamžité ukončení řetězce při globálním free-tier 429.',
    prohibitedPatterns: [
      'Rotace více OpenRouter účtů nebo API klíčů za účelem obejití 20 RPM / 50 RPD limitu',
      'Kaskádové zkoušení dalších `:free` modelů po globální gateway 429 chybě (pálí denní kvótu)',
      'Ignorování hlaviček Retry-After / X-RateLimit-Reset nebo překračování 20 RPM',
    ],
    safeAlternatives: [
      'Nabití $10 kreditu odemkne 1 000 RPD pro `:free` modely',
      'Při vyčerpání denního limitu automatický fallback na local-llm',
    ],
    guardrails: {
      allowUnattendedCron: true,
      allowGitHookTrigger: true,
      allowParallelRace: true,
      allowCouncilFanout: true,
      allowShadowBenchmark: true,
      allowForceBypassQuota: false,
      maxConcurrentCalls: 2,
      minIntervalMs: 3100, // Strictly <= 20 RPM free-tier gateway limit
      apiKeyEnvVars: ['OPENROUTER_API_KEY'],
      requiresOfficialBinaryOnly: false,
    },
  },
  'local-llm': {
    harness: 'local-llm',
    name: 'Local LLM (Ollama / LM Studio)',
    vendor: 'Lokální host (127.0.0.1)',
    riskLevel: 'none',
    defaultBillingMode: 'local-offline',
    policySummary:
      '100% lokální běh na loopback rozhraní (SSRF ochrana) bez cloudového účtu. Nulové riziko banu účtu; vhodné pro bezobslužný cron, git hooky, race, council i A/B benchmarky.',
    officialAccessRule:
      'Lokální OpenAI-kompatibilní endpoint (`127.0.0.1` / `localhost`); při komerční distribuci dodržet licenci konkrétních vah modelu (Apache-2.0 / Llama Community License).',
    prohibitedPatterns: [
      'Směřování LOCAL_LLM_BASE_URL na vzdálené neověřené proxy servery (blokováno SSRF guardem)',
    ],
    safeAlternatives: ['Výchozí bezpečná cílová vrstva pro všechny automatizované úlohy'],
    guardrails: {
      allowUnattendedCron: true,
      allowGitHookTrigger: true,
      allowParallelRace: true,
      allowCouncilFanout: true,
      allowShadowBenchmark: true,
      allowForceBypassQuota: true,
      maxConcurrentCalls: 4,
      minIntervalMs: 0,
      apiKeyEnvVars: [],
      requiresOfficialBinaryOnly: false,
    },
  },
  'hub-simulator': {
    harness: 'hub-simulator',
    name: 'Hub Simulator',
    vendor: 'Lokální jádro Agent Hubu',
    riskLevel: 'none',
    defaultBillingMode: 'local-offline',
    policySummary:
      'Deterministický lokální simulátor v paměti Node.js bez síťových volání. Nulové riziko porušení ToS.',
    officialAccessRule: 'Vestavěná offline záložní a testovací vrstva.',
    prohibitedPatterns: [],
    safeAlternatives: ['Bezpečné testování fallbacků, handoffu, cronu i diff review'],
    guardrails: {
      allowUnattendedCron: true,
      allowGitHookTrigger: true,
      allowParallelRace: true,
      allowCouncilFanout: true,
      allowShadowBenchmark: true,
      allowForceBypassQuota: true,
      maxConcurrentCalls: 16,
      minIntervalMs: 0,
      apiKeyEnvVars: [],
      requiresOfficialBinaryOnly: false,
    },
  },
  acp: {
    harness: 'acp',
    name: 'ACP Editor (Zed / JetBrains / VS Code)',
    vendor: 'Agent Client Protocol v1',
    riskLevel: 'none',
    defaultBillingMode: 'protocol',
    policySummary:
      'Otevřený lokální JSON-RPC protokol mezi editorem a hubem. Nevyužívá vlastní cloud účet; všechny delegované úlohy dědí ToS guardraily cílových harnessů.',
    officialAccessRule: 'Lokální stdio transport (`--acp`) s lidským schválením zápisů.',
    prohibitedPatterns: [],
    safeAlternatives: ['Standardní bezpečné napojení editorů na Agent Hub'],
    guardrails: PROTOCOL_DEFAULT_GUARDRAILS,
  },
  mcp: {
    harness: 'mcp',
    name: 'MCP Transport',
    vendor: 'Model Context Protocol',
    riskLevel: 'none',
    defaultBillingMode: 'protocol',
    policySummary: 'Otevřený protokol pro nástroje a paměť; podléhá ToS cílových agentů.',
    officialAccessRule: 'Streamable HTTP `/mcp` nebo lokální `--mcp` stdio.',
    prohibitedPatterns: [],
    safeAlternatives: [],
    guardrails: PROTOCOL_DEFAULT_GUARDRAILS,
  },
  a2a: {
    harness: 'a2a',
    name: 'A2A Transport',
    vendor: 'Agent2Agent Protocol',
    riskLevel: 'none',
    defaultBillingMode: 'protocol',
    policySummary: 'Otevřený protokol pro předávání úloh; podléhá ToS cílových agentů.',
    officialAccessRule: 'HTTP + SSE `/a2a` s Bearer autentizací.',
    prohibitedPatterns: [],
    safeAlternatives: [],
    guardrails: PROTOCOL_DEFAULT_GUARDRAILS,
  },
  ui: {
    harness: 'ui',
    name: 'Web UI',
    vendor: 'Local Agent Hub',
    riskLevel: 'none',
    defaultBillingMode: 'protocol',
    policySummary: 'Lokální ovládací rozhraní; podléhá ToS cílových agentů.',
    officialAccessRule: 'Lokální SolidJS rozhraní.',
    prohibitedPatterns: [],
    safeAlternatives: [],
    guardrails: PROTOCOL_DEFAULT_GUARDRAILS,
  },
};

export function getHarnessTosPolicy(harness: HarnessId): HarnessTosPolicy {
  return HARNESS_TOS_POLICIES[harness];
}

export function hasConfiguredApiKey(
  harness: HarnessId,
  agentCfg?: Pick<ExecutorBackendConfig, 'env'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const policy = HARNESS_TOS_POLICIES[harness];
  for (const keyName of policy.guardrails.apiKeyEnvVars) {
    const val = agentCfg?.env?.[keyName] ?? env[keyName];
    if (typeof val === 'string' && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

export function detectHarnessBillingMode(
  harness: HarnessId,
  agentCfg?: Pick<ExecutorBackendConfig, 'type' | 'env'>,
  env: NodeJS.ProcessEnv = process.env,
): 'api-key' | 'subscription' | 'free-tier' | 'local' {
  if (harness === 'local-llm' || harness === 'hub-simulator' || agentCfg?.type === 'simulator' || agentCfg?.type === 'local-llm') {
    return 'local';
  }
  if (harness === 'openrouter' || agentCfg?.type === 'openrouter') {
    return 'free-tier';
  }
  if (hasConfiguredApiKey(harness, agentCfg, env)) {
    return 'api-key';
  }
  return 'subscription';
}

const ANTIGRAVITY_FORBIDDEN_ENV_RE =
  /(?:^|_)(?:oauth_token|google_oauth|antigravity_oauth|antigravity_proxy|token_proxy|raw_proxy)(?:$|_)/i;
const ANTIGRAVITY_FORBIDDEN_ARG_RE = /^--(?:oauth-token|token-proxy|raw-proxy|proxy-mode)(?:=|$)/i;

/**
 * Verifies that an Antigravity agent invokes the unmodified official `agy` binary
 * (per Google Antigravity Additional Terms Clause 6).
 */
export function isOfficialAntigravityBinary(cmd?: string): boolean {
  if (!cmd) return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  const base = trimmed.split(/[/\\]/).pop()?.toLowerCase() ?? '';
  return base === 'agy' || base === 'agy.exe';
}

/**
 * Detects Clause 6 violations on an Antigravity agent configuration:
 * non-official binary, raw model proxy repurposing, or OAuth token extraction/shims.
 */
export function detectAntigravityClause6Violation(
  cfg: Pick<ExecutorBackendConfig, 'type' | 'cmd' | 'args' | 'env'>,
): { message: string; remediation: string } | null {
  if (cfg.type !== 'cli') {
    return {
      message:
        'Google Antigravity (Clause 6) vyžaduje spouštění neupravené oficiální CLI binárky agy — použití typu mimo CLI jako raw model proxy je zakázáno.',
      remediation: 'Nastav type: "cli" a cmd: "agy" v config/agents.json (nebo použij oficiální Gemini API).',
    };
  }

  if (!isOfficialAntigravityBinary(cfg.cmd)) {
    return {
      message: `Google Antigravity (Clause 6) povoluje výhradně neupravenou oficiální binárku "agy" (nalezeno cmd="${cfg.cmd ?? ''}") — neoficiální wrappery a shimy jsou zakázány.`,
      remediation: 'Změň cmd na oficiální binárku "agy" (nebo její plnou cestu končící na /agy) v config/agents.json.',
    };
  }

  const badEnvKeys = Object.keys(cfg.env ?? {}).filter((k) => ANTIGRAVITY_FORBIDDEN_ENV_RE.test(k));
  if (badEnvKeys.length > 0) {
    return {
      message: `Konfigurace Antigravity obsahuje zakázané OAuth/proxy proměnné (${badEnvKeys.join(', ')}) — Clause 6 zakazuje extrakci OAuth tokenů a raw model proxy.`,
      remediation: 'Odstraň vlastní OAuth/proxy proměnné a ponech autentizaci výhradně na oficiální binárce agy.',
    };
  }

  const badArgs = (cfg.args ?? []).filter((arg) => ANTIGRAVITY_FORBIDDEN_ARG_RE.test(arg));
  if (badArgs.length > 0) {
    return {
      message: `Konfigurace Antigravity obsahuje nepovolené proxy/token argumenty (${badArgs.join(', ')}) v rozporu s Clause 6.`,
      remediation: 'Používej pouze oficiální podporované přepínače (např. agy -p "{prompt}" --output-format text).',
    };
  }

  return null;
}

/**
 * Detects whether Antigravity CLI args pass `--agent` (custom agent mode),
 * which consumes ~4x rolling 5-hour and weekly quota since agy v1.5.17+.
 */
export function hasAntigravityCustomAgentFlag(args?: string[]): boolean {
  if (!args?.length) return false;
  return args.some((arg) => arg === '--agent' || arg.startsWith('--agent='));
}

/**
 * Pure runtime ToS compliance guard evaluated before any agent invocation.
 *
 * Supports two explicit coordination modes:
 * - `'cross-harness-official-cli'` (default): allows user-initiated multi-harness coordination
 *   (`race`, `council-member`, `dag-node`, `shadow-benchmark`) across distinct official CLI
 *   binaries while strictly enforcing max 1 concurrent call per vendor harness (serialized via
 *   per-harness FIFO queue), human-paced intervals, nested CLAUDECODE protection, and blocking
 *   unattended background `cron` / `git-hook` automation on consumer subscriptions without API keys.
 * - `'strict-api-only'`: enterprise zero-risk mode that blocks consumer subscriptions from all
 *   multi-harness parallel origins (`race`, `council-member`, `dag-node`, `shadow-benchmark`)
 *   unless a pay-as-you-go API key is configured.
 */
export function evaluateAgentTosGuard(
  agentId: string,
  cfg: ExecutorBackendConfig,
  ctx: {
    origin?: ExecutionOrigin;
    mode?: TosCoordinationMode;
    env?: NodeJS.ProcessEnv;
    activeConcurrency?: number;
    msSinceLastCall?: number | null;
    /** True when HarnessQueueManager serializes concurrency & pacing instead of hard-rejecting. */
    managedByHarnessQueue?: boolean;
  } = {},
): TosGuardEvaluation {
  const env = ctx.env ?? process.env;
  const origin: ExecutionOrigin = ctx.origin ?? 'interactive';
  const mode: TosCoordinationMode = ctx.mode ?? DEFAULT_TOS_COORDINATION_MODE;
  const policy = HARNESS_TOS_POLICIES[cfg.harness];
  const billingDetected = detectHarnessBillingMode(cfg.harness, cfg, env);
  const g = policy.guardrails;

  // Local offline & simulator layers are completely free of external cloud ToS risk
  if (billingDetected === 'local') {
    return { allowed: true, billingDetected };
  }

  // Google Antigravity updated Clause 6: strictly enforce unmodified official `agy` CLI binary
  // and prohibit raw model proxy / OAuth token shim configurations in all modes.
  if (cfg.harness === 'antigravity') {
    const clause6Violation = detectAntigravityClause6Violation(cfg);
    if (clause6Violation) {
      return {
        allowed: false,
        code: 'unofficial_binary_or_proxy_prohibited',
        billingDetected,
        reason: `ToS guard (Antigravity Clause 6): ${clause6Violation.message}`,
        recommendation: clause6Violation.remediation,
      };
    }
  }

  // Claude Code specific: never bypass nested CLAUDECODE session guard on subscription
  if (cfg.harness === 'claude-code' && billingDetected === 'subscription' && env.CLAUDECODE) {
    return {
      allowed: false,
      code: 'nested_claude_session',
      billingDetected,
      reason: `ToS guard blokuje rekurzivní spuštění "${agentId}" uvnitř aktivní relace CLAUDECODE bez ANTHROPIC_API_KEY.`,
      recommendation: 'Použij jiný harness ve fallback řetězci nebo nastav ANTHROPIC_API_KEY.',
    };
  }

  // When running with an official pay-as-you-go API key (e.g. ANTHROPIC_API_KEY, GEMINI_API_KEY,
  // OPENCODE_API_KEY, Pi BYOK), automation restrictions for consumer subscriptions are lifted,
  // while concurrency/pacing & force-bypass safety still apply.
  const isApiKeyBacked = billingDetected === 'api-key';

  // Unattended background triggers (cron & git-hook) remain strictly blocked on consumer
  // subscriptions in ALL modes unless a pay-as-you-go API key is configured.
  if (origin === 'cron' && !g.allowUnattendedCron && !isApiKeyBacked) {
    return {
      allowed: false,
      code: 'unattended_cron_prohibited',
      billingDetected,
      reason: `ToS guard: bezobslužný cron nesmí volat "${agentId}" (${policy.name}) na spotřebitelském předplatném — hrozí pozastavení účtu.`,
      recommendation: policy.safeAlternatives[1] ?? policy.safeAlternatives[0],
    };
  }

  if (origin === 'git-hook' && !g.allowGitHookTrigger && !isApiKeyBacked) {
    return {
      allowed: false,
      code: 'git_hook_prohibited',
      billingDetected,
      reason: `ToS guard: automatický git-hook nesmí volat "${agentId}" (${policy.name}) bez API klíče — přepínám na bezpečný fallback.`,
      recommendation: policy.safeAlternatives[1] ?? policy.safeAlternatives[0],
    };
  }

  // In 'strict-api-only' mode, block consumer subscriptions from all multi-harness parallel origins.
  // In 'cross-harness-official-cli' mode, user-initiated cross-harness coordination via official CLI
  // binaries is allowed, guarded by per-vendor FIFO serialization (max 1 concurrent call / harness).
  if (mode === 'strict-api-only') {
    if (origin === 'race' && !g.allowParallelRace && !isApiKeyBacked) {
      return {
        allowed: false,
        code: 'parallel_race_prohibited',
        billingDetected,
        reason: `ToS guard (strict-api-only): spekulativní hedged race je zakázán pro "${agentId}" (${policy.name}) na předplatném.`,
        recommendation: 'Přepni ToS režim na "cross-harness-official-cli" nebo nastav oficiální API klíč.',
      };
    }

    if (origin === 'council-member' && !g.allowCouncilFanout && !isApiKeyBacked) {
      return {
        allowed: false,
        code: 'council_fanout_prohibited',
        billingDetected,
        reason: `ToS guard (strict-api-only): paralelní council fan-out je zakázán pro "${agentId}" (${policy.name}) bez API klíče.`,
        recommendation: 'Přepni ToS režim na "cross-harness-official-cli" nebo nastav oficiální API klíč.',
      };
    }

    if (origin === 'dag-node' && !g.allowCouncilFanout && !isApiKeyBacked) {
      return {
        allowed: false,
        code: 'dag_fanout_prohibited',
        billingDetected,
        reason: `ToS guard (strict-api-only): paralelní DAG vlna je zakázána pro "${agentId}" (${policy.name}) na spotřebitelském předplatném bez API klíče.`,
        recommendation: 'Přepni ToS režim na "cross-harness-official-cli" nebo nastav oficiální API klíč.',
      };
    }

    if (origin === 'shadow-benchmark' && !g.allowShadowBenchmark && !isApiKeyBacked) {
      return {
        allowed: false,
        code: 'shadow_benchmark_prohibited',
        billingDetected,
        reason: `ToS guard (strict-api-only): paralelní Shadow A/B benchmark je zakázán pro "${agentId}" (${policy.name}) na spotřebitelském předplatném.`,
        recommendation: 'Přepni ToS režim na "cross-harness-official-cli" nebo použij local-llm / API klíč.',
      };
    }
  }

  // When NOT serialized by HarnessQueueManager (e.g. direct pure guard checks), enforce
  // hard concurrency and pacing thresholds directly.
  if (!ctx.managedByHarnessQueue) {
    const effectiveMaxConcurrency = isApiKeyBacked
      ? Math.max(g.maxConcurrentCalls, 2)
      : g.maxConcurrentCalls;
    if ((ctx.activeConcurrency ?? 0) >= effectiveMaxConcurrency) {
      return {
        allowed: false,
        code: 'concurrency_limit',
        billingDetected,
        reason: `ToS guard: dosažen limit souběžných volání (${effectiveMaxConcurrency}) pro "${agentId}" (${policy.name}) — vyžaduje zařazení do FIFO fronty nebo fallback.`,
        recommendation: 'Požadavek zařaď do per-harness FIFO fronty nebo využij jiný volný harness.',
      };
    }

    if (
      g.minIntervalMs > 0 &&
      typeof ctx.msSinceLastCall === 'number' &&
      ctx.msSinceLastCall >= 0 &&
      ctx.msSinceLastCall < g.minIntervalMs
    ) {
      const waitMs = g.minIntervalMs - ctx.msSinceLastCall;
      return {
        allowed: false,
        code: 'min_interval_pacing',
        billingDetected,
        reason: `ToS guard: ochrana tempa pro "${agentId}" vyžaduje rozestup alespoň ${g.minIntervalMs}ms (zbývá ${waitMs}ms).`,
        recommendation: 'Per-harness FIFO fronta rozestup automaticky dodrží bez selhání úlohy.',
      };
    }
  }

  return { allowed: true, billingDetected };
}

const TOS_OR_AUTH_LOCKOUT_RE =
  /\b(401|403|permission[_\s-]?denied|unauthorized|forbidden|account\s+(?:suspended|banned|disabled|terminated|locked)|terms\s+of\s+service|only\s+authorized\s+for\s+use\s+with\s+claude\s+code|excessive\s+automated|platform\s+abuse|policy\s+violation)\b/i;

const GATEWAY_QUOTA_EXHAUSTED_RE =
  /\b(402|free-models-per-day|free-models-per-min|user_model_rate_limited|daily\s+limit\s+exceeded|insufficient\s+credits|payment\s+required)\b/i;

const RATE_LIMIT_RE =
  /\b(429|rate[_\s-]?limit|too\s+many\s+requests|quota|exhausted|credit|overloaded|capacity|resource_exhausted|502|503|504)\b/i;

/**
 * Classifies HTTP/CLI provider errors so ToS/auth rejections and exhausted free-tier gateways
 * immediately trip protective lockouts instead of hammering retries and risking an account ban.
 */
export function classifyProviderError(
  harness: HarnessId,
  statusCode: number | null,
  rawErrorText: string,
): ProviderErrorClassification {
  const text = rawErrorText || '';

  if (statusCode === 401 || statusCode === 403 || TOS_OR_AUTH_LOCKOUT_RE.test(text)) {
    const antigravityNote =
      harness === 'antigravity'
        ? ' Dle aktualizované Clause 6 se případné pozastavení týká pouze přístupu k Antigravity/Gemini CLI (bez dopadu na širší Google účet — Gmail/Drive/Photos); před odvoláním ověř oprávnění na myaccount.google.com/permissions.'
        : '';
    return {
      category: 'tos_or_auth_lockout',
      abortRemainingChain: true,
      immediateTrip: true,
      recommendedCooldownMs: 1_800_000, // 30 min protective lockout
      reason: `Ochranný ToS/Auth lockout pro ${harness} (HTTP ${statusCode ?? 'CLI'}): zastavuji opakované pokusy na 30 min.${antigravityNote}`,
    };
  }

  if (statusCode === 402 || GATEWAY_QUOTA_EXHAUSTED_RE.test(text)) {
    return {
      category: 'gateway_quota_exhausted',
      abortRemainingChain: true,
      immediateTrip: true,
      recommendedCooldownMs: 900_000, // 15 min cooldown
      reason: `Globální kvóta / kredit pro ${harness} vyčerpána — ukončuji řetězec bez pálení dalších neúspěšných pokusů.`,
    };
  }

  if (statusCode === 429 || (statusCode !== null && statusCode >= 500) || RATE_LIMIT_RE.test(text)) {
    return {
      category: 'rate_limit',
      abortRemainingChain: false,
      immediateTrip: true,
      recommendedCooldownMs: 180_000, // 3 min default unless Retry-After specifies more
      reason: `Rate-limit / dočasné přetížení pro ${harness}.`,
    };
  }

  return {
    category: 'transient',
    abortRemainingChain: false,
    immediateTrip: false,
    recommendedCooldownMs: 60_000,
    reason: 'Přechodná chyba volání.',
  };
}

/**
 * Parses Retry-After (seconds or HTTP-date) or X-RateLimit-Reset headers into milliseconds,
 * clamped to [5s, 60m] for safe circuit-breaker backoff.
 */
export function parseRetryAfterMs(headers: Headers | Record<string, string | undefined>): number | null {
  const get = (name: string): string | null => {
    if (headers instanceof Headers) return headers.get(name);
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && typeof v === 'string') return v;
    }
    return null;
  };

  const clamp = (ms: number): number => Math.min(Math.max(Math.round(ms), 5_000), 3_600_000);

  const retryAfter = get('retry-after')?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return clamp(seconds * 1000);
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      const diff = parsedDate - Date.now();
      if (diff > 0) return clamp(diff);
    }
  }

  const resetRaw = get('x-ratelimit-reset')?.trim();
  if (resetRaw) {
    const resetNum = Number(resetRaw);
    if (Number.isFinite(resetNum) && resetNum > 0) {
      // Handle both epoch milliseconds (>= 1e12) and epoch seconds
      const resetMs = resetNum >= 1_000_000_000_000 ? resetNum : resetNum * 1000;
      const diff = resetMs - Date.now();
      if (diff > 0) return clamp(diff);
    }
  }

  return null;
}

/**
 * Audits the entire HubConfig (agents + roles + runtime env) against every harness's ToS rules
 * under the active coordination mode (`cross-harness-official-cli` or `strict-api-only`).
 */
export function auditHubConfigTosCompliance(
  cfg: HubConfig,
  env: NodeJS.ProcessEnv = process.env,
  modeOverride?: TosCoordinationMode,
): HubTosAuditReport {
  const coordinationMode: TosCoordinationMode =
    modeOverride ?? cfg.defaults.tosCoordinationMode ?? DEFAULT_TOS_COORDINATION_MODE;
  const allFindings: TosAuditFinding[] = [];
  const rows: HarnessTosAuditRow[] = [];

  for (const harnessId of TOS_AUDIT_HARNESS_ORDER) {
    const policy = HARNESS_TOS_POLICIES[harnessId];
    const harnessAgents = Object.entries(cfg.backends).filter(([, a]) => a.harness === harnessId);
    const configuredAgentIds = harnessAgents.map(([id]) => id);
    const harnessFindings: TosAuditFinding[] = [];

    const firstAgent = harnessAgents[0]?.[1];
    const billingDetected: HarnessTosAuditRow['billingDetected'] =
      policy.defaultBillingMode === 'protocol'
        ? 'protocol'
        : detectHarnessBillingMode(harnessId, firstAgent, env);

    for (const [agentId, aCfg] of harnessAgents) {
      // 1. Claude Code: check CLAUDECODE unsetEnv bypass
      if (harnessId === 'claude-code' && aCfg.unsetEnv?.includes('CLAUDECODE')) {
        harnessFindings.push({
          severity: 'fail',
          scope: `agent:${agentId}`,
          harness: harnessId,
          message:
            'Konfigurace odstraňuje proměnnou CLAUDECODE (unsetEnv), čímž obchází vestavěnou ochranu Anthropicu proti rekurzivnímu spuštění.',
          remediation: 'Odstraň "CLAUDECODE" z unsetEnv v config/agents.json.',
        });
      }

      // 1b. Google Antigravity (Updated Clause 6): unmodified official `agy` binary only,
      // no raw model proxy / OAuth shim, and advisory warning on `--agent` 4x quota multiplier.
      if (harnessId === 'antigravity') {
        const clause6Violation = detectAntigravityClause6Violation(aCfg);
        if (clause6Violation) {
          harnessFindings.push({
            severity: 'fail',
            scope: `agent:${agentId}`,
            harness: harnessId,
            message: clause6Violation.message,
            remediation: clause6Violation.remediation,
          });
        }
        if (hasAntigravityCustomAgentFlag(aCfg.args)) {
          harnessFindings.push({
            severity: 'warn',
            scope: `agent:${agentId}`,
            harness: harnessId,
            message:
              'Konfigurace Antigravity předává příznak --agent, který od agy v1.5.17+ spotřebovává přibližně 4× více kvóty (5h i týdenní) než výchozí agent.',
            remediation:
              'Pro efektivní čerpání kvóty přesuň projektové instrukce do AGENTS.md / SKILL.md a spouštěj výchozího agenta (agy -p) bez --agent.',
          });
        }
      }

      // 2. OpenCode warm daemon must bind explicitly to 127.0.0.1
      if (harnessId === 'opencode' && aCfg.warm) {
        const args = aCfg.warm.args ?? [];
        const hasLoopbackBind = args.includes('127.0.0.1') || args.includes('localhost');
        if (!hasLoopbackBind) {
          harnessFindings.push({
            severity: 'fail',
            scope: `agent:${agentId}`,
            harness: harnessId,
            message:
              'Warm démon `opencode serve` nemá explicitní bind na 127.0.0.1 — hrozí nechtěné vystavení osobního Go předplatného v síti.',
            remediation: 'Přidej "--hostname", "127.0.0.1" do warm.args v config/agents.json.',
          });
        }
      }

      // 3. OpenRouter free tier must have explicit quota cap
      if (harnessId === 'openrouter' && !aCfg.quota) {
        harnessFindings.push({
          severity: 'fail',
          scope: `agent:${agentId}`,
          harness: harnessId,
          message:
            'OpenRouter :free agent nemá nastavenou lokální kvótu (maxCalls/windowMinutes) pro ochranu limitu 50 RPD / 20 RPM.',
          remediation: 'Nastav quota (např. maxCalls: 45, windowMinutes: 1440) v config/agents.json.',
        });
      }

      // 4. Role strategy checks (mode-aware)
      const isSubscription = detectHarnessBillingMode(harnessId, aCfg, env) === 'subscription';
      for (const [roleName, roleCfg] of Object.entries(cfg.roleProfiles)) {
        if (coordinationMode === 'strict-api-only') {
          if (
            roleCfg.strategy === 'race' &&
            roleCfg.backends?.includes(agentId) &&
            !policy.guardrails.allowParallelRace &&
            isSubscription
          ) {
            harnessFindings.push({
              severity: 'fail',
              scope: `role:${roleName}`,
              harness: harnessId,
              message: `Agent "${agentId}" (předplatné ${policy.name}) je v roli "${roleName}" se strategií race (zakázáno v režimu strict-api-only).`,
              remediation: `Přepni na režim "cross-harness-official-cli", odeber "${agentId}" z role "${roleName}", nebo aktivuj API klíč.`,
            });
          }

          if (
            roleCfg.strategy === 'council' &&
            roleCfg.members?.includes(agentId) &&
            !policy.guardrails.allowCouncilFanout &&
            isSubscription
          ) {
            harnessFindings.push({
              severity: 'fail',
              scope: `role:${roleName}`,
              harness: harnessId,
              message: `Agent "${agentId}" (předplatné ${policy.name}) je v paralelních členech role "${roleName}" (zakázáno v režimu strict-api-only).`,
              remediation: `Přepni na režim "cross-harness-official-cli", přesuň "${agentId}" do fallbacku, nebo aktivuj API klíč.`,
            });
          }
        } else if (isSubscription) {
          // In 'cross-harness-official-cli' mode, distinct official harnesses in race/council are
          // allowed, but zero-delay race on subscriptions emits an advisory warning.
          if (
            roleCfg.strategy === 'race' &&
            roleCfg.backends?.includes(agentId) &&
            (roleCfg.hedgeDelayMs ?? 4500) <= 0
          ) {
            harnessFindings.push({
              severity: 'warn',
              scope: `role:${roleName}`,
              harness: harnessId,
              message: `Role "${roleName}" (race) má hedgeDelayMs=0 s předplatným "${agentId}" — oba harnessy startují vždy současně.`,
              remediation: 'Nastav hedgeDelayMs >= 3000 ms, aby druhý harness startoval jen při zpoždění primárního.',
            });
          }
        }
      }

      // 5. Advisory warning when Pi Agent has no BYOK API key detected in env
      if (harnessId === 'pi' && isSubscription) {
        harnessFindings.push({
          severity: 'warn',
          scope: `agent:${agentId}`,
          harness: harnessId,
          message:
            'V prostředí není detekován žádný BYOK API klíč pro Pi Agent — bezobslužný cron a git hooky zůstávají z bezpečnostních důvodů blokovány (FIFO fronta hlídá max 1 souběžný běh).',
          remediation:
            'Pokud chceš Pi používat v bezobslužném cronu, nastav oficiální API klíč (např. ANTHROPIC_API_KEY, OPENAI_API_KEY nebo OPENROUTER_API_KEY).',
        });
      }
    }

    // 6. In ALL modes: block duplicate same-vendor subscription fan-out inside a single role
    //    (e.g. two Claude subscription aliases in the same council.members or race role).
    for (const [roleName, roleCfg] of Object.entries(cfg.roleProfiles)) {
      const targetList =
        roleCfg.strategy === 'council'
          ? (roleCfg.members ?? [])
          : roleCfg.strategy === 'race'
            ? (roleCfg.backends ?? [])
            : [];
      const sameVendorSubs = targetList.filter((id) => {
        const aCfg = cfg.backends[id];
        return (
          aCfg?.harness === harnessId &&
          detectHarnessBillingMode(harnessId, aCfg, env) === 'subscription'
        );
      });
      if (sameVendorSubs.length > 1) {
        harnessFindings.push({
          severity: 'fail',
          scope: `role:${roleName}`,
          harness: harnessId,
          message: `Role "${roleName}" (${roleCfg.strategy}) obsahuje ${sameVendorSubs.length} agentů téhož předplatného ${policy.name} (${sameVendorSubs.join(', ')}) — souběžný fan-out na stejného vendora je zakázán.`,
          remediation: `Ponech v roli "${roleName}" nejvýše 1 agenta pro harness "${harnessId}" a ostatní pozice obsaď jinými oficiálními harnessy.`,
        });
      }
    }

    // If no warnings/failures were found, emit explicit pass confirmation
    if (harnessFindings.length === 0) {
      harnessFindings.push({
        severity: 'pass',
        scope: `harness:${harnessId}`,
        harness: harnessId,
        message:
          policy.riskLevel === 'none'
            ? 'Lokální / otevřený protokol bez rizika blokace cloudového účtu.'
            : harnessId === 'antigravity' && coordinationMode === 'cross-harness-official-cli'
              ? 'V souladu s aktualizovanou Clause 6: neupravené oficiální agy -p přes podporované rozhraní (subagent/ACP/MCP) chráněné FIFO frontou, 5h oknem kvóty a izolovaným 30m lockoutem při 403.'
              : coordinationMode === 'cross-harness-official-cli'
                ? 'Oficiální CLI binárka chráněna per-vendor FIFO frontou (max 1 souběžné volání + lidský rozestup), blokace bezobslužného cronu bez API klíče.'
                : 'Přísný režim strict-api-only: konfigurace a runtime guardraily vyžadují API klíč pro všechny paralelní a automatizované režimy.',
      });
    }

    const hasFail = harnessFindings.some((f) => f.severity === 'fail');
    const hasWarn = harnessFindings.some((f) => f.severity === 'warn');
    const status: HarnessTosAuditRow['status'] = hasFail
      ? 'violation'
      : hasWarn
        ? 'warning'
        : 'compliant';

    allFindings.push(...harnessFindings);
    rows.push({
      harness: harnessId,
      name: policy.name,
      vendor: policy.vendor,
      riskLevel: policy.riskLevel,
      billingDetected,
      configuredAgents: configuredAgentIds,
      status,
      guardrails: policy.guardrails,
      officialAccessRule: policy.officialAccessRule,
      prohibitedPatterns: policy.prohibitedPatterns,
      safeAlternatives: policy.safeAlternatives,
      findings: harnessFindings,
    });
  }

  const compliant = rows.filter((r) => r.status === 'compliant').length;
  const warning = rows.filter((r) => r.status === 'warning').length;
  const violation = rows.filter((r) => r.status === 'violation').length;

  return {
    auditedAt: new Date().toISOString(),
    coordinationMode,
    overallStatus: violation > 0 ? 'violation' : warning > 0 ? 'warning' : 'compliant',
    summary: { compliant, warning, violation },
    harnesses: rows,
    findings: allFindings,
  };
}
