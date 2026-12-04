import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDefu } from 'defu';
import which from 'which';
import { toErrorMessage } from './errors';
import { listHarnessConfigs } from './harnesses';
import { confinePath } from './sandbox';
import { assertSafeLocalLlmUrl } from './security';
import type { HubConfig, MemoryEntry } from './types';

// Keep incoming arrays as-is (do not concatenate CLI args arrays on repeated syncs)
const mergeConfigJson = createDefu((obj, key, value) => {
  if (Array.isArray(obj[key]) && Array.isArray(value)) {
    return true;
  }
});

// --- IDEA-08: Automated Config Sync for 6+ Harnesses ---

export interface HarnessSyncPlanItem {
  harnessId: string;
  name: string;
  targetFile: string;
  status: 'create' | 'update' | 'unchanged';
  content: string;
}

const HARNESS_TARGET_FILES: Record<string, string> = {
  'claude-code': '.mcp.json',
  antigravity: '.agents/mcp_config.json',
  opencode: 'opencode.json',
  pi: '.pi/mcp.json',
  copilot: '.vscode/mcp.json',
  amp: '.amp/settings.json',
  codex: '.codex/mcp.json',
  acp: '.zed/agent-hub-acp.json',
};

const LEGACY_STDIO_KEYS = new Set(['agent-hub-stdio', 'agent-hub-local', 'agent-hub']);

function pruneLegacyStdioEntries(obj: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...obj };
  for (const containerKey of ['mcpServers', 'mcp', 'servers']) {
    const section = copy[containerKey];
    if (section && typeof section === 'object' && !Array.isArray(section)) {
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(section as Record<string, unknown>)) {
        if (LEGACY_STDIO_KEYS.has(k)) continue;
        cleaned[k] = v;
      }
      copy[containerKey] = cleaned;
    }
  }
  return copy;
}

export function buildHarnessSyncPlan(
  publicUrl: string,
  cliEntryPath: string,
  repoRoot: string = process.cwd(),
): HarnessSyncPlanItem[] {
  const configs = listHarnessConfigs(publicUrl, cliEntryPath);
  return configs.map((h) => {
    const relTarget = HARNESS_TARGET_FILES[h.id] || `.agent-hub/${h.id}.json`;
    const absTarget = confinePath(join(repoRoot, relTarget), repoRoot);
    let finalContent = h.snippet.trim();
    let status: HarnessSyncPlanItem['status'] = 'create';

    if (existsSync(absTarget)) {
      const currentRaw = readFileSync(absTarget, 'utf8').trim();
      try {
        const existingParsed: unknown = JSON.parse(currentRaw);
        const incomingParsed: unknown = JSON.parse(finalContent);
        if (
          existingParsed &&
          typeof existingParsed === 'object' &&
          !Array.isArray(existingParsed) &&
          incomingParsed &&
          typeof incomingParsed === 'object' &&
          !Array.isArray(incomingParsed)
        ) {
          // Prune legacy duplicate agent-hub-stdio/agent-hub-local entries while preserving user MCP servers
          const prunedExisting = pruneLegacyStdioEntries(existingParsed as Record<string, unknown>);
          // defu gives priority to incoming keys while recursively preserving existing keys & blocking prototype pollution
          const merged = mergeConfigJson(
            incomingParsed as Record<string, unknown>,
            prunedExisting,
          );
          finalContent = JSON.stringify(merged, null, 2);
          const normalizedExisting = JSON.stringify(existingParsed, null, 2);
          status = normalizedExisting === finalContent ? 'unchanged' : 'update';
        } else {
          status = currentRaw === finalContent ? 'unchanged' : 'update';
        }
      } catch {
        status = currentRaw === finalContent ? 'unchanged' : 'update';
      }
    }

    return {
      harnessId: h.id,
      name: h.name,
      targetFile: relTarget,
      status,
      content: finalContent,
    };
  });
}

export function applyHarnessSync(
  publicUrl: string,
  cliEntryPath: string,
  repoRoot: string = process.cwd(),
  selectedHarnessIds?: string[],
): { written: string[]; unchanged: string[]; plan: HarnessSyncPlanItem[] } {
  const plan = buildHarnessSyncPlan(publicUrl, cliEntryPath, repoRoot).filter(
    (item) => !selectedHarnessIds?.length || selectedHarnessIds.includes(item.harnessId),
  );
  const written: string[] = [];
  const unchanged: string[] = [];

  for (const item of plan) {
    if (item.status === 'unchanged') {
      unchanged.push(item.targetFile);
      continue;
    }
    const absTarget = confinePath(join(repoRoot, item.targetFile), repoRoot);
    mkdirSync(dirname(absTarget), { recursive: true });
    writeFileSync(absTarget, `${item.content.trim()}\n`, 'utf8');
    written.push(item.targetFile);
  }
  return { written, unchanged, plan };
}

// --- IDEA-16: Canonical Project Instructions Sync (AGENTS.md / CLAUDE.md / copilot-instructions) ---

export interface InstructionTarget {
  id: 'agents-md' | 'claude-md' | 'copilot-md' | 'opencode-md';
  label: string;
  targetFile: string;
  harness: string;
  content: string;
  status: 'create' | 'update' | 'unchanged';
}

export function buildProjectInstructions(
  memories: MemoryEntry[],
  cfg: HubConfig,
  repoRoot: string = process.cwd(),
): InstructionTarget[] {
  const canonicalMemories = memories.filter(
    (m) => m.pinned || m.scope === 'project' || m.scope === 'global',
  );
  const constraints = canonicalMemories.filter((m) => m.kind === 'constraint');
  const decisions = canonicalMemories.filter((m) => m.kind === 'decision');
  const patterns = canonicalMemories.filter(
    (m) => m.kind === 'code_pattern' || m.kind === 'fact',
  );

  const roleLines = Object.entries(cfg.roleProfiles).map(([roleId, rc]) => {
    const chain = (rc.backends ?? rc.members ?? []).join(' -> ');
    return `- \`${roleId}\` (${rc.strategy}${rc.isolate ? ', git worktree + INPUT_REQUIRED' : ''}): ${chain}`;
  });

  const formatList = (items: MemoryEntry[], emptyText: string) =>
    items.length > 0
      ? items.map((m) => `- **${m.title}** _(${m.sourceHarness})_: ${m.content}`).join('\n')
      : `- ${emptyText}`;

  const body = [
    '<!-- Generated from Agent Hub Unified Memory (IDEA-16) -->',
    '',
    '## Architektonická omezení a pravidla',
    formatList(constraints, 'Žádná explicitní omezení zatím nebyla zaznamenána.'),
    '',
    '## Klíčová rozhodnutí projektu',
    formatList(decisions, 'Žádná architektonická rozhodnutí zatím nebyla zaznamenána.'),
    '',
    '## Ověřené vzory a fakta',
    formatList(patterns.slice(0, 8), 'Zatím bez záznamů.'),
    '',
    '## Role a fallback řetězce Agent Hubu',
    ...roleLines,
    '',
    '## Cross-Harness Handoff protokol',
    '- Při dosažení 85 % kvóty nebo přepínání harnessu zavolej MCP nástroj `session_handoff` nebo `memory_write`.',
    '- Veškeré zápisy do kódu role `implementer` musí projít přes izolovaný `git worktree` a lidské schválení (`review_patch`).',
    '',
    '## Pravidla souladu s ToS (ochrana účtů a podporovaná rozhraní)',
    '- Nikdy neextrahuj ani neproxyuj OAuth tokeny spotřebitelských předplatných (Claude Pro/Max, Antigravity, Copilot, OpenCode Go) a nepoužívej Antigravity jako raw model proxy pro cizí agentní smyčku.',
    '- Uživatelem spuštěná koordinace napříč odlišnými oficiálními CLI binárkami (vč. neupraveného `agy -p` jako subagenta dle aktualizované Clause 6) běží s max 1 souběžným voláním / vendor přes FIFO frontu; bezobslužné cron úlohy a git hooky směruj na API klíče nebo `local-llm`.',
    '- U Google Antigravity preferuj výchozího agenta s `AGENTS.md` / `SKILL.md` (příznak `--agent` od v1.5.17 čerpá ~4× kvóty); při chybě 401/403 respektuj 30m ochranný lockout a nepoužívej `force=true`.',
  ].join('\n');

  const specs: Array<{
    id: InstructionTarget['id'];
    label: string;
    targetFile: string;
    harness: string;
    header: string;
  }> = [
    {
      id: 'agents-md',
      label: 'AGENTS.md (OpenCode / Pi / Antigravity / Univerzální)',
      targetFile: 'AGENTS.md',
      harness: 'opencode / pi / antigravity',
      header: '# AGENTS.md — Kanonické instrukce projektu (Agent Hub)\n',
    },
    {
      id: 'claude-md',
      label: 'CLAUDE.md (Claude Code)',
      targetFile: 'CLAUDE.md',
      harness: 'claude-code',
      header: '# CLAUDE.md — Instrukce pro Claude Code (Agent Hub)\n',
    },
    {
      id: 'copilot-md',
      label: '.github/copilot-instructions.md (GitHub Copilot)',
      targetFile: '.github/copilot-instructions.md',
      harness: 'copilot',
      header: '# GitHub Copilot Instructions (Agent Hub)\n',
    },
    {
      id: 'opencode-md',
      label: '.opencode/instructions.md (OpenCode)',
      targetFile: '.opencode/instructions.md',
      harness: 'opencode',
      header: '# OpenCode Project Instructions (Agent Hub)\n',
    },
  ];

  return specs.map((spec) => {
    const content = `${spec.header}\n${body}\n`;
    const absTarget = confinePath(join(repoRoot, spec.targetFile), repoRoot);
    let status: InstructionTarget['status'] = 'create';
    if (existsSync(absTarget)) {
      const prev = readFileSync(absTarget, 'utf8');
      status = prev.trim() === content.trim() ? 'unchanged' : 'update';
    }
    return {
      id: spec.id,
      label: spec.label,
      targetFile: spec.targetFile,
      harness: spec.harness,
      content,
      status,
    };
  });
}

export function applyProjectInstructionsSync(
  memories: MemoryEntry[],
  cfg: HubConfig,
  repoRoot: string = process.cwd(),
  selectedIds?: string[],
): { written: string[]; unchanged: string[]; targets: InstructionTarget[] } {
  const targets = buildProjectInstructions(memories, cfg, repoRoot).filter(
    (t) => !selectedIds?.length || selectedIds.includes(t.id),
  );
  const written: string[] = [];
  const unchanged: string[] = [];

  for (const t of targets) {
    if (t.status === 'unchanged') {
      unchanged.push(t.targetFile);
      continue;
    }
    const absTarget = confinePath(join(repoRoot, t.targetFile), repoRoot);
    mkdirSync(dirname(absTarget), { recursive: true });
    writeFileSync(absTarget, t.content, 'utf8');
    written.push(t.targetFile);
  }

  return { written, unchanged, targets };
}

// --- IDEA-23: Active Health Probe for CLI Binaries, Warm Daemons, Local LLM & HALF-OPEN Breakers ---

export interface HealthProbeItem {
  agentId: string;
  harness: string;
  kind: 'cli' | 'warm-daemon' | 'openrouter' | 'local-llm' | 'simulator';
  status: 'healthy' | 'degraded' | 'unavailable';
  latencyMs: number;
  detail: string;
  breakerRecovered?: boolean;
}

async function pingLocalUrl(url: string, timeoutMs = 1200): Promise<{ ok: boolean; status?: number; error?: string }> {
  try {
    assertSafeLocalLlmUrl(url);
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: toErrorMessage(err) };
  }
}

export async function runActiveHealthProbes(
  cfg: HubConfig,
  breakerStatusOf: (agentId: string) => 'closed' | 'open' | 'half-open',
  onHalfOpenRecovered?: (agentId: string) => void,
): Promise<{ probedAt: string; results: HealthProbeItem[] }> {
  const results: HealthProbeItem[] = [];

  for (const [agentId, a] of Object.entries(cfg.backends)) {
    const t0 = Date.now();
    const brState = breakerStatusOf(agentId);

    if (a.type === 'simulator') {
      results.push({
        agentId,
        harness: a.harness,
        kind: 'simulator',
        status: 'healthy',
        latencyMs: Math.max(1, Date.now() - t0),
        detail: 'Vestavěná odolná simulační vrstva připravena v paměti Node.js.',
      });
      continue;
    }

    if (a.type === 'openrouter') {
      const hasKey = Boolean(process.env.OPENROUTER_API_KEY?.trim());
      results.push({
        agentId,
        harness: a.harness,
        kind: 'openrouter',
        status: hasKey ? 'healthy' : 'degraded',
        latencyMs: Math.max(1, Date.now() - t0),
        detail: hasKey
          ? `OPENROUTER_API_KEY nakonfigurován (${a.models?.length ?? 0} bezplatných modelů v řetězci).`
          : 'OPENROUTER_API_KEY není nastaven — při delegaci se použije automatický fallback.',
      });
      continue;
    }

    if (a.type === 'local-llm') {
      const base = (process.env.LOCAL_LLM_BASE_URL || a.baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
      const ping = await pingLocalUrl(`${base}/models`, 1200);
      let recovered = false;
      if (ping.ok && brState === 'half-open') {
        onHalfOpenRecovered?.(agentId);
        recovered = true;
      }
      results.push({
        agentId,
        harness: a.harness,
        kind: 'local-llm',
        status: ping.ok ? 'healthy' : 'unavailable',
        latencyMs: Math.max(1, Date.now() - t0),
        detail: ping.ok
          ? `Lokální OpenAI-kompatibilní server odpovídá na ${base}/models (HTTP ${ping.status}).`
          : `Lokální LLM (${base}) neběží — spusť Ollama / LM Studio nebo llama.cpp server.`,
        breakerRecovered: recovered,
      });
      continue;
    }

    // CLI agent (+ optional warm daemon probe via cross-platform `which` package)
    const binPath = a.cmd ? await which(a.cmd, { nothrow: true }) : null;
    const binFound = Boolean(binPath);
    let warmNote = '';
    if (a.warm?.healthUrl) {
      const warmPing = await pingLocalUrl(a.warm.healthUrl, 900);
      warmNote = warmPing.ok
        ? ` | Warm démon běží (${a.warm.healthUrl})`
        : ` | Warm démon neaktivní (${a.warm.healthUrl})`;
    }
    let recovered = false;
    if (binFound && brState === 'half-open') {
      onHalfOpenRecovered?.(agentId);
      recovered = true;
    }
    results.push({
      agentId,
      harness: a.harness,
      kind: a.warm ? 'warm-daemon' : 'cli',
      status: binFound ? 'healthy' : 'unavailable',
      latencyMs: Math.max(1, Date.now() - t0),
      detail: binFound
        ? `Binárka "${a.cmd}" nalezena (${binPath})${warmNote}`
        : `Binárka "${a.cmd}" není v PATH tohoto prostředí${warmNote} — vrstva automaticky přepne na fallback.`,
      breakerRecovered: recovered,
    });
  }

  return {
    probedAt: new Date().toISOString(),
    results,
  };
}

// --- IDEA-24: Reusable Prompt & Workflow Templates Library (MCP Prompts) ---

export interface PromptTemplate {
  id: string;
  title: string;
  category: 'Audit' | 'Migrace' | 'Review' | 'Handoff' | 'Refaktoring';
  recommendedRole: 'architect' | 'implementer' | 'scout' | 'reviewer';
  description: string;
  arguments: Array<{ name: string; label: string; placeholder: string; required: boolean }>;
  render: (args: Record<string, string>) => string;
}

export const PROMPT_TEMPLATES: PromptTemplate[] = [
  {
    id: 'security-audit',
    title: 'Bezpečnostní audit modulu',
    category: 'Audit',
    recommendedRole: 'reviewer',
    description: 'Víceagentní bezpečnostní revize vstupů, SQL dotazů, cest na disku, autentizace a práce s tajemstvími.',
    arguments: [
      { name: 'target_area', label: 'Cílová oblast / modul', placeholder: 'src/transports/a2aHttp.ts', required: true },
      { name: 'threat_focus', label: 'Hlavní riziko', placeholder: 'validace vstupů, SSRF, únik klíčů', required: false },
    ],
    render: (args) =>
      [
        `Proveď důkladný bezpečnostní audit oblasti: ${args.target_area || 'celý projekt'}.`,
        args.threat_focus ? `Zaměř se primárně na: ${args.threat_focus}.` : '',
        'Zkontroluj: (1) parametrizaci SQL dotazů, (2) ochranu proti path traversal, (3) práci s tajemstvími a DLP redakci, (4) validaci externích URL a (5) autorizaci mutačních endpointů.',
        'Výstup strukturuj podle závažnosti (Kritické / Vysoké / Střední) s konkrétním návrhem opravy.',
      ]
        .filter(Boolean)
        .join('\n'),
  },
  {
    id: 'migration-plan',
    title: 'Architektonický plán migrace',
    category: 'Migrace',
    recommendedRole: 'architect',
    description: 'Postupný plán refaktoringu nebo přechodu bez výpadku s definovanými fallbacky a rollback body.',
    arguments: [
      { name: 'from_state', label: 'Výchozí stav', placeholder: 'jednovláknová lokální paměť', required: true },
      { name: 'to_state', label: 'Cílový stav', placeholder: 'SQLite WAL + FTS5 + šifrovaný export', required: true },
    ],
    render: (args) =>
      [
        `Navrhni fázovaný plán migrace z "${args.from_state || 'stávajícího stavu'}" na "${args.to_state || 'cílovou architekturu'}".`,
        'Pro každou fázi uveď: změněné kontrakty, ověřovací testy (node:test), metriku úspěchu a rollback postup.',
      ].join('\n'),
  },
  {
    id: 'pr-review',
    title: 'Multi-Harness PR & Diff Review',
    category: 'Review',
    recommendedRole: 'reviewer',
    description: 'Rychlé review diffu optikou architektury, výkonu, typové bezpečnosti a zpětné kompatibility.',
    arguments: [
      { name: 'scope', label: 'Popis změny / PR', placeholder: 'Přidání FinOps rozpočtů a hash-chain auditu', required: true },
    ],
    render: (args) =>
      [
        `Proveď detailní code review pro změnu: ${args.scope || 'poslední patch v repozitáři'}.`,
        'Ověř: typovou bezpečnost TypeScriptu, edge-case chyby, dopad na výkon a čistotu veřejných rozhraní.',
        'Uveď konkrétní doporučení rozdělená na Blokery před mergem vs. Volitelná vylepšení.',
      ].join('\n'),
  },
  {
    id: 'solidjs-refactor',
    title: 'Optimalizace reaktivity SolidJS 2.x',
    category: 'Refaktoring',
    recommendedRole: 'implementer',
    description: 'Kontrola a refaktoring SolidJS 2.x komponent (keyed For, tracking scope v Show, nulová zbytečná re-tvorba DOM).',
    arguments: [
      { name: 'component_path', label: 'Cesta ke komponentě', placeholder: 'src/ui/components/AgentsView.tsx', required: true },
    ],
    render: (args) =>
      [
        `Zreviduj a zoptimalizuj SolidJS 2.x komponentu "${args.component_path || 'src/ui/App.tsx'}".`,
        'Zajisti: správné použití keyed u <For>, žádné netrackované čtení signálů uvnitř <Show>, přístupnost nativních HTML prvků a nulové závislosti na Reactu.',
      ].join('\n'),
  },
  {
    id: 'incident-postmortem',
    title: 'Analýza výpadku a fallback řetězce',
    category: 'Audit',
    recommendedRole: 'scout',
    description: 'Rychlý průzkum příčiny otevřených circuit breakerů, vyčerpaných kvót a doporučení pro úpravu agents.json.',
    arguments: [
      { name: 'incident_summary', label: 'Popis incidentu', placeholder: 'Opakovaný 429 limit na claude-sub ve špičce', required: true },
    ],
    render: (args) =>
      [
        `Analyzuj příčinu a navrhni prevenci pro incident: ${args.incident_summary || 'vyčerpání primární kvóty'}.`,
        'Vyhodnoť nastavení klouzavých kvót, 85 % pre-handoff prahu, cooldownů circuit breakeru a pořadí záložních vrstev včetně lokálního LLM.',
      ].join('\n'),
  },
];
