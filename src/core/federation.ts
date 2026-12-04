import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  FederationDispatchResult,
  FederationPeerHealth,
  FederationPeerRecord,
} from './types';

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
]);

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/**
 * Validates a remote A2A peer URL against SSRF and insecure transport:
 * - Only http/https schemes allowed
 * - Cloud metadata IPs/hostnames are unconditionally blocked
 * - Plain HTTP is permitted strictly for loopback (127.0.0.1 / localhost / ::1)
 * - Remote hosts must use HTTPS
 */
export function assertSafeFederationUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Neplatná URL adresa vzdáleného A2A hubu.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Federovaný A2A hub musí používat protokol https:// (nebo http:// pro localhost).');
  }

  if (parsed.username || parsed.password) {
    throw new Error('URL nesmí obsahovat vložené přihlašovací údaje — použij authEnvVar.');
  }

  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host) || host.startsWith('169.254.')) {
    throw new Error('Cílová adresa spadá do zakázaného cloud metadata rozsahu.');
  }

  if (parsed.protocol === 'http:' && !isLoopbackHost(host)) {
    throw new Error('Vzdálený federovaný A2A hub mimo localhost musí používat šifrované HTTPS.');
  }

  return parsed;
}

export const FederationPeerInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{1,47}$/i, 'ID peeru smí obsahovat jen písmena, čísla, pomlčku a podtržítko.')
      .optional(),
    name: z.string().trim().min(2).max(100),
    url: z
      .string()
      .trim()
      .min(8)
      .max(240)
      .refine((v) => {
        try {
          assertSafeFederationUrl(v);
          return true;
        } catch {
          return false;
        }
      }, 'URL musí být bezpečné HTTPS (nebo localhost HTTP) bez metadata adres a hesel.'),
    roles: z.array(z.string().trim().min(1).max(48)).min(1).max(12).default(['scout', 'implementer']),
    authMode: z.enum(['none', 'bearer', 'mtls']).default('none'),
    authEnvVar: z
      .string()
      .trim()
      .nullable()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : null))
      .refine(
        (v) => v === null || ENV_VAR_NAME_RE.test(v),
        'authEnvVar musí být název env proměnné (např. REMOTE_HUB_TOKEN), nikoli samotný token.',
      ),
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().min(1500).max(60000).default(12000),
  })
  .refine((data) => data.authMode !== 'bearer' || Boolean(data.authEnvVar), {
    message: 'Pro režim autentizace "bearer" zadej název proměnné prostředí (authEnvVar).',
    path: ['authEnvVar'],
  });

function resolveAuthHeaders(peer: FederationPeerRecord): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (peer.authMode === 'bearer' && peer.authEnvVar) {
    const token = process.env[peer.authEnvVar]?.trim();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

function normalizeBaseUrl(rawUrl: string): string {
  const parsed = assertSafeFederationUrl(rawUrl);
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Probes a remote Agent Hub peer via standard A2A discovery endpoint `/.well-known/agent-card.json`.
 */
export async function probeFederationPeer(
  peer: FederationPeerRecord,
  fetchImpl: typeof fetch = fetch,
): Promise<FederationPeerHealth> {
  const started = Date.now();
  const checkedAt = new Date().toISOString();

  try {
    const base = normalizeBaseUrl(peer.url);
    const res = await fetchImpl(`${base}/.well-known/agent-card.json`, {
      method: 'GET',
      headers: resolveAuthHeaders(peer),
      signal: AbortSignal.timeout(Math.min(peer.timeoutMs, 5000)),
    });
    const latencyMs = Date.now() - started;

    if (!res.ok) {
      return {
        peerId: peer.id,
        status: res.status >= 500 ? 'degraded' : 'unreachable',
        latencyMs,
        agentCardName: null,
        skillsCount: 0,
        error: `HTTP ${res.status} při čtení Agent Card.`,
        checkedAt,
      };
    }

    const card = (await res.json()) as { name?: unknown; skills?: unknown };
    const agentCardName = typeof card.name === 'string' ? card.name : peer.name;
    const skillsCount = Array.isArray(card.skills) ? card.skills.length : 0;

    return {
      peerId: peer.id,
      status: 'healthy',
      latencyMs,
      agentCardName,
      skillsCount,
      error: null,
      checkedAt,
    };
  } catch (err) {
    return {
      peerId: peer.id,
      status: 'unreachable',
      latencyMs: Date.now() - started,
      agentCardName: null,
      skillsCount: 0,
      error: err instanceof Error ? err.message : String(err),
      checkedAt,
    };
  }
}

function extractA2AText(payload: unknown): { taskId: string | null; text: string } {
  if (!payload || typeof payload !== 'object') {
    return { taskId: null, text: '' };
  }
  const obj = payload as Record<string, unknown>;
  const result = (obj.result ?? obj) as Record<string, unknown>;
  const taskId = typeof result.id === 'string' ? result.id : null;

  const parts: string[] = [];
  const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
  for (const art of artifacts) {
    if (!art || typeof art !== 'object') continue;
    const artParts = Array.isArray((art as Record<string, unknown>).parts)
      ? ((art as Record<string, unknown>).parts as Array<Record<string, unknown>>)
      : [];
    for (const p of artParts) {
      if (typeof p.text === 'string' && p.text.trim()) {
        parts.push(p.text.trim());
      }
    }
  }

  if (parts.length === 0 && result.status && typeof result.status === 'object') {
    const statusMsg = (result.status as Record<string, unknown>).message as
      | Record<string, unknown>
      | undefined;
    const msgParts = Array.isArray(statusMsg?.parts)
      ? (statusMsg.parts as Array<Record<string, unknown>>)
      : [];
    for (const p of msgParts) {
      if (typeof p.text === 'string' && p.text.trim()) {
        parts.push(p.text.trim());
      }
    }
  }

  return {
    taskId,
    text: parts.join('\n\n') || JSON.stringify(result).slice(0, 600),
  };
}

/**
 * IDEA-28: Delegates an A2A JSON-RPC `tasks/send` call to a remote federated Agent Hub peer.
 * On transport/auth/HTTP failure, calls the provided local fallback executor so work never stalls.
 */
export async function dispatchToFederationPeer(
  peer: FederationPeerRecord,
  req: {
    role: string;
    prompt: string;
    contextId: string;
  },
  opts: {
    fetchImpl?: typeof fetch;
    localFallback?: () => Promise<{ ok: boolean; text: string; handledBy?: string }>;
  } = {},
): Promise<FederationDispatchResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const started = Date.now();

  try {
    const base = normalizeBaseUrl(peer.url);
    const headers: Record<string, string> = {
      ...resolveAuthHeaders(peer),
      'Content-Type': 'application/json',
    };

    if (peer.authMode === 'bearer' && peer.authEnvVar && !headers.Authorization) {
      throw new Error(
        `Proměnná prostředí "${peer.authEnvVar}" není nastavena — nelze ověřit Bearer požadavek vůči "${peer.name}".`,
      );
    }

    const rpcBody = {
      jsonrpc: '2.0',
      id: `fed-${randomUUID().slice(0, 8)}`,
      method: 'tasks/send',
      params: {
        id: `remote-${randomUUID().slice(0, 8)}`,
        sessionId: req.contextId,
        metadata: {
          role: req.role,
          federatedFrom: 'local-agent-hub',
        },
        message: {
          role: 'user',
          parts: [{ type: 'text', text: req.prompt }],
        },
      },
    };

    const res = await fetchImpl(`${base}/a2a`, {
      method: 'POST',
      headers,
      body: JSON.stringify(rpcBody),
      signal: AbortSignal.timeout(peer.timeoutMs),
    });

    const latencyMs = Date.now() - started;
    if (!res.ok) {
      throw new Error(`Vzdálený peer vrátil HTTP ${res.status}.`);
    }

    const json = (await res.json()) as Record<string, unknown>;
    if (json.error && typeof json.error === 'object') {
      const errMsg = String((json.error as Record<string, unknown>).message ?? 'A2A RPC error');
      throw new Error(errMsg);
    }

    const parsed = extractA2AText(json);
    return {
      ok: true,
      delegatedTo: 'remote-peer',
      peerId: peer.id,
      peerName: peer.name,
      remoteTaskId: parsed.taskId,
      latencyMs,
      outputText: parsed.text,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (opts.localFallback) {
      const fb = await opts.localFallback();
      return {
        ok: fb.ok,
        delegatedTo: 'local-fallback',
        peerId: peer.id,
        peerName: peer.name,
        remoteTaskId: null,
        latencyMs: Date.now() - started,
        outputText: fb.text,
        fallbackReason: reason,
      };
    }
    return {
      ok: false,
      delegatedTo: 'remote-peer',
      peerId: peer.id,
      peerName: peer.name,
      remoteTaskId: null,
      latencyMs: Date.now() - started,
      outputText: '',
      fallbackReason: reason,
    };
  }
}
