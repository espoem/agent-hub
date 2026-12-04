import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { debugLog, type HubStore } from './store';
import { redactSecrets } from './security';
import type {
  RuntimeCatalogModelEntry,
  RuntimeCatalogSnapshot,
  RuntimeId,
} from './types';

export type { RuntimeCatalogModelEntry, RuntimeCatalogSnapshot };

const execFileAsync = promisify(execFile);

export const DEFAULT_RUNTIME_CATALOG_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_RUNTIME_PROBE_TIMEOUT_MS = 2500;

export type RuntimeCatalogExecProbe = (
  cmd: string,
  args: string[],
  timeoutMs: number,
) => Promise<string>;

export interface RuntimeCatalogProvider {
  getCatalog(
    runtimeId: RuntimeId,
    options?: { forceRefresh?: boolean; ttlMs?: number },
  ): Promise<RuntimeCatalogSnapshot | null>;
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_PATTERN = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}]*${BEL})`,
  'g',
);

const ERROR_OR_PROSE_LINE_PATTERN =
  /^(?:error|warn(?:ing)?|fatal|usage|help|command failed|failed to|not logged in|unauthorized|forbidden)\b/i;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

function parseContextToken(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(cleaned);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return undefined;
  if (match[2] === 'm') return Math.round(value * 1_000_000);
  if (match[2] === 'k') return Math.round(value * 1_000);
  return Math.round(value);
}

function isTruthyFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm === 'yes' || norm === 'true' || norm === '1' || norm === 'y' || norm === '✓';
}

function normalizeModelEntry(
  rawToken: string,
  extra?: Partial<RuntimeCatalogModelEntry>,
): RuntimeCatalogModelEntry | null {
  const token = rawToken.trim();
  if (!token) return null;
  const slashIdx = token.indexOf('/');
  const provider =
    extra?.provider ?? (slashIdx > 0 ? token.slice(0, slashIdx) : undefined);
  const id = slashIdx > 0 ? token.slice(slashIdx + 1) : token;
  if (!id) return null;
  return {
    id,
    rawId: extra?.rawId ?? token,
    ...(provider ? { provider } : {}),
    ...(extra?.capabilities ? { capabilities: [...new Set(extra.capabilities)] } : {}),
    ...(extra?.contextWindow !== undefined ? { contextWindow: extra.contextWindow } : {}),
  };
}

function dedupeEntries(entries: RuntimeCatalogModelEntry[]): RuntimeCatalogModelEntry[] {
  const byId = new Map<string, RuntimeCatalogModelEntry>();
  for (const entry of entries) {
    const existing = byId.get(entry.id);
    if (!existing) {
      byId.set(entry.id, entry);
      continue;
    }
    const mergedCaps = new Set([
      ...(existing.capabilities ?? []),
      ...(entry.capabilities ?? []),
    ]);
    byId.set(entry.id, {
      ...existing,
      ...entry,
      capabilities: mergedCaps.size > 0 ? [...mergedCaps] : undefined,
      contextWindow: existing.contextWindow ?? entry.contextWindow,
    });
  }
  return [...byId.values()];
}

function isNoiseLine(line: string): boolean {
  if (!line || line.startsWith('#') || /^[-=_|+ ]+$/.test(line)) return true;
  if (ERROR_OR_PROSE_LINE_PATTERN.test(line)) return true;
  const firstToken = line.split(/\s+/)[0] ?? '';
  if (!firstToken || firstToken.endsWith(':')) return true;
  return false;
}

function normalizeJsonCatalogEntries(
  parsed: unknown,
  options: { includePiFields?: boolean } = {},
): RuntimeCatalogModelEntry[] {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
      ? (parsed as { models: unknown[] }).models
      : [];
  const entries: RuntimeCatalogModelEntry[] = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const entry = normalizeModelEntry(item);
      if (entry) entries.push(entry);
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const rawId =
        typeof obj.model === 'string'
          ? obj.model
          : typeof obj.id === 'string'
            ? obj.id
            : '';
      const provider = typeof obj.provider === 'string' ? obj.provider : undefined;
      const caps: string[] = Array.isArray(obj.capabilities)
        ? obj.capabilities.filter((c): c is string => typeof c === 'string')
        : [];
      let contextWindow: number | undefined;
      if (options.includePiFields) {
        if (obj.thinking === true || isTruthyFlag(String(obj.thinking ?? ''))) {
          caps.push('thinking');
        }
        if (obj.images === true || isTruthyFlag(String(obj.images ?? ''))) {
          caps.push('images');
        }
        contextWindow =
          typeof obj.contextWindow === 'number'
            ? obj.contextWindow
            : parseContextToken(typeof obj.context === 'string' ? obj.context : undefined);
      }
      const entry = normalizeModelEntry(rawId, {
        provider,
        capabilities: caps.length > 0 ? caps : undefined,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      });
      if (entry) entries.push(entry);
    }
  }
  return dedupeEntries(entries);
}

function tryParseJsonCatalog(
  clean: string,
  options: { includePiFields?: boolean } = {},
): RuntimeCatalogModelEntry[] | null {
  if (!clean.startsWith('[') && !clean.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    return null;
  }
  return normalizeJsonCatalogEntries(parsed, options);
}

/**
 * Parses stdout from `opencode models` (line-based `<provider>/<model>` or JSON) into normalized catalog entries.
 */
export function parseOpencodeModelsOutput(stdout: string): RuntimeCatalogModelEntry[] {
  const clean = stripAnsi(stdout).trim();
  if (!clean) return [];

  const jsonEntries = tryParseJsonCatalog(clean);
  if (jsonEntries !== null) return jsonEntries;

  const entries: RuntimeCatalogModelEntry[] = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (isNoiseLine(line)) continue;
    if (/^(available models|models|provider\b)/i.test(line)) continue;

    const bracketMatch = /\[([^\]]+)\]/.exec(line);
    const capabilities = bracketMatch
      ? bracketMatch[1]
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : undefined;

    const firstToken = line.split(/\s+/)[0] ?? '';
    // Reject multi-word prose lines without provider/model slash or capability brackets
    if (line.includes(' ') && !firstToken.includes('/') && !bracketMatch) continue;

    const entry = normalizeModelEntry(firstToken, {
      ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
    });
    if (entry) entries.push(entry);
  }

  return dedupeEntries(entries);
}

/**
 * Parses stdout from `pi --list-models` (tabular columns, `<provider>/<model>` lines, or JSON) into normalized entries.
 */
export function parsePiModelsOutput(stdout: string): RuntimeCatalogModelEntry[] {
  const clean = stripAnsi(stdout).trim();
  if (!clean) return [];

  const jsonEntries = tryParseJsonCatalog(clean, { includePiFields: true });
  if (jsonEntries !== null) return jsonEntries;

  const entries: RuntimeCatalogModelEntry[] = [];
  let columnIndex: {
    provider: number;
    model: number;
    context: number;
    thinking: number;
    images: number;
  } | null = null;

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (isNoiseLine(line)) continue;

    const cols = line.split(/\s+/);
    const lowerCols = cols.map((c) => c.toLowerCase());
    if (
      lowerCols.includes('model') &&
      (lowerCols.includes('provider') || lowerCols.includes('context') || lowerCols.includes('thinking'))
    ) {
      columnIndex = {
        provider: lowerCols.indexOf('provider'),
        model: lowerCols.indexOf('model'),
        context: lowerCols.indexOf('context'),
        thinking: lowerCols.indexOf('thinking'),
        images: lowerCols.indexOf('images'),
      };
      continue;
    }

    if (columnIndex && columnIndex.model >= 0 && cols.length > columnIndex.model) {
      const provider =
        columnIndex.provider >= 0 && cols[columnIndex.provider]
          ? cols[columnIndex.provider]
          : undefined;
      const modelToken = cols[columnIndex.model];
      const caps: string[] = [];
      if (columnIndex.thinking >= 0 && isTruthyFlag(cols[columnIndex.thinking])) {
        caps.push('thinking');
      }
      if (columnIndex.images >= 0 && isTruthyFlag(cols[columnIndex.images])) {
        caps.push('images');
      }
      const contextWindow =
        columnIndex.context >= 0 ? parseContextToken(cols[columnIndex.context]) : undefined;
      const entry = normalizeModelEntry(modelToken, {
        provider,
        rawId: provider && !modelToken.includes('/') ? `${provider}/${modelToken}` : modelToken,
        capabilities: caps.length > 0 ? caps : undefined,
        contextWindow,
      });
      if (entry) entries.push(entry);
      continue;
    }

    // Fallback when pi outputs `provider  model  ...` without header or `provider/model`
    if (cols.length >= 2 && !cols[0].includes('/')) {
      if (cols.length > 2 && !parseContextToken(cols[2]) && !['yes', 'no', 'true', 'false', '-'].includes(cols[2].toLowerCase())) {
        continue;
      }
      const provider = cols[0];
      const modelToken = cols[1];
      const caps: string[] = [];
      if (cols.length >= 5 && isTruthyFlag(cols[4])) caps.push('thinking');
      if (cols.length >= 6 && isTruthyFlag(cols[5])) caps.push('images');
      const entry = normalizeModelEntry(modelToken, {
        provider,
        rawId: `${provider}/${modelToken}`,
        capabilities: caps.length > 0 ? caps : undefined,
        contextWindow: cols.length >= 3 ? parseContextToken(cols[2]) : undefined,
      });
      if (entry) entries.push(entry);
    } else if (cols.length === 1 && cols[0]) {
      const entry = normalizeModelEntry(cols[0]);
      if (entry) entries.push(entry);
    }
  }

  return dedupeEntries(entries);
}

interface CliProbeSpec {
  cmd: string;
  args: string[];
  parse: (stdout: string) => RuntimeCatalogModelEntry[];
}

const CLI_PROBES: Partial<Record<RuntimeId, CliProbeSpec>> = {
  opencode: {
    cmd: 'opencode',
    args: ['models'],
    parse: parseOpencodeModelsOutput,
  },
  pi: {
    cmd: 'pi',
    args: ['--list-models'],
    parse: parsePiModelsOutput,
  },
};

const SAFE_PROBE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG', 'TERM', 'TMPDIR', 'SHELL'] as const;

export function buildSanitizedProbeEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const key of SAFE_PROBE_ENV_KEYS) {
    if (sourceEnv[key] !== undefined) {
      cleanEnv[key] = sourceEnv[key];
    }
  }
  return cleanEnv;
}

async function defaultExecProbe(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    env: buildSanitizedProbeEnv(),
  });
  return String(stdout ?? '');
}

export interface CliRuntimeCatalogProviderOptions {
  store?: HubStore;
  ttlMs?: number;
  timeoutMs?: number;
  execProbe?: RuntimeCatalogExecProbe;
  onProbeError?: (info: { runtimeId: RuntimeId; error: string }) => void;
}

/**
 * Layer 2 Runtime Catalog Provider probing live runtime CLIs via `execFile`
 * with short bounded timeouts and optional SQLite TTL caching through `HubStore`.
 */
export class CliRuntimeCatalogProvider implements RuntimeCatalogProvider {
  readonly #store?: HubStore;
  readonly #ttlMs: number;
  readonly #timeoutMs: number;
  readonly #execProbe: RuntimeCatalogExecProbe;
  readonly #onProbeError?: (info: { runtimeId: RuntimeId; error: string }) => void;

  constructor(options: CliRuntimeCatalogProviderOptions = {}) {
    this.#store = options.store;
    this.#ttlMs = options.ttlMs ?? DEFAULT_RUNTIME_CATALOG_TTL_MS;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_RUNTIME_PROBE_TIMEOUT_MS;
    this.#execProbe = options.execProbe ?? defaultExecProbe;
    this.#onProbeError = options.onProbeError;
  }

  async getCatalog(
    runtimeId: RuntimeId,
    options?: { forceRefresh?: boolean; ttlMs?: number; nowMs?: number },
  ): Promise<RuntimeCatalogSnapshot | null> {
    const effectiveTtlMs = options?.ttlMs ?? this.#ttlMs;
    const nowMs = options?.nowMs ?? Date.now();
    const staleCached = this.#store ? this.#store.getRuntimeCatalogCache(runtimeId, nowMs) : null;

    if (!options?.forceRefresh && staleCached) {
      const fetchedAtMs = Date.parse(staleCached.fetchedAt);
      const isFresh =
        !Number.isNaN(fetchedAtMs) &&
        effectiveTtlMs > 0 &&
        nowMs - fetchedAtMs < effectiveTtlMs;
      if (isFresh) {
        return { ...staleCached, stale: false };
      }
    }

    const probe = CLI_PROBES[runtimeId];
    if (!probe) {
      return staleCached;
    }

    try {
      const stdout = await this.#execProbe(probe.cmd, probe.args, this.#timeoutMs);
      const entries = probe.parse(stdout);
      const snapshot: RuntimeCatalogSnapshot = {
        runtimeId,
        models: entries.map((e) => e.id),
        entries,
        fetchedAt: new Date(nowMs).toISOString(),
        ttlMs: effectiveTtlMs,
        source: 'cli',
        stale: false,
        error: null,
      };
      if (entries.length > 0) {
        this.#store?.setRuntimeCatalogCache(snapshot);
      }
      return snapshot;
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const errorMsg = redactSecrets(rawMsg).redacted;
      debugLog(`runtimeCatalog probe failed for ${runtimeId}: ${errorMsg}`);
      this.#onProbeError?.({ runtimeId, error: errorMsg });
      if (staleCached) {
        return {
          ...staleCached,
          stale: true,
          error: errorMsg,
        };
      }
      return null;
    }
  }
}
