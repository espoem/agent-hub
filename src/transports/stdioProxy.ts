import { createInterface } from 'node:readline';
import { toErrorMessage } from '../core/errors';

export interface McpBridgeForwardResult {
  responses: unknown[];
}

/**
 * Parses an MCP Streamable HTTP response body — supports both direct JSON (`application/json`)
 * and Server-Sent Events (`text/event-stream`) frames returned by `@modelcontextprotocol/sdk`.
 */
export function parseMcpHttpResponsePayload(contentType: string, rawBody: string): unknown[] {
  const trimmed = rawBody.trim();
  if (!trimmed) return [];

  if (contentType.toLowerCase().includes('text/event-stream')) {
    const out: unknown[] = [];
    const blocks = trimmed.split(/\r?\n\r?\n/);
    for (const block of blocks) {
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue;
      const joined = dataLines.join('\n').trim();
      if (!joined || joined === '[DONE]') continue;
      try {
        out.push(JSON.parse(joined));
      } catch {
        // Ignore non-JSON SSE heartbeat/comment frames
      }
    }
    return out;
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/**
 * Forwards a single JSON-RPC 2.0 MCP message to the central singleton HTTP daemon (`POST /mcp`).
 * Passes `Authorization: Bearer <token>` when `token` / `AGENT_HUB_TOKEN` is present.
 */
export async function forwardMcpJsonRpcToDaemon(
  daemonBaseUrl: string,
  payload: Record<string, unknown>,
  opts: {
    token?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<McpBridgeForwardResult> {
  const endpoint = `${daemonBaseUrl.replace(/\/+$/, '')}/mcp`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const token = (opts.token ?? process.env.AGENT_HUB_TOKEN ?? '').trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: opts.signal,
  });

  // Notifications often return HTTP 202 Accepted with empty body
  if (res.status === 202 || res.status === 204) {
    return { responses: [] };
  }

  const rawText = await res.text();
  if (!res.ok) {
    const id = payload.id;
    if (id !== undefined && id !== null) {
      let errMsg = `HTTP ${res.status} z centrálního Agent Hub daemona`;
      try {
        const parsed = JSON.parse(rawText) as { error?: string | { message?: string } };
        if (typeof parsed.error === 'string') errMsg = parsed.error;
        else if (parsed.error?.message) errMsg = parsed.error.message;
      } catch {
        if (rawText.trim()) errMsg = rawText.trim().slice(0, 300);
      }
      return {
        responses: [
          {
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: errMsg },
          },
        ],
      };
    }
    return { responses: [] };
  }

  const contentType = res.headers.get('content-type') || 'application/json';
  return { responses: parseMcpHttpResponsePayload(contentType, rawText) };
}

/**
 * Thin MCP stdio-to-HTTP bridge.
 * Guarantees that stdio MCP clients reuse the single central HTTP daemon (sharing one
 * in-memory per-vendor FIFO queue, one WarmPool, one CronScheduler, and live Web UI SSE)
 * instead of spawning an isolated duplicate server process.
 */
export function startMcpStdioBridge(
  daemonBaseUrl: string,
  opts: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    token?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;

  return new Promise<void>((resolveDone) => {
    const rl = createInterface({ input, crlfDelay: Infinity });
    const inFlight = new Set<Promise<void>>();

    const writeLine = (obj: unknown) => {
      output.write(`${JSON.stringify(obj)}\n`);
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeLine({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Neplatný JSON-RPC vstup.' },
        });
        return;
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      const msg = parsed as Record<string, unknown>;

      const task = (async () => {
        try {
          const { responses } = await forwardMcpJsonRpcToDaemon(daemonBaseUrl, msg, {
            token: opts.token,
            fetchImpl: opts.fetchImpl,
          });
          for (const resp of responses) {
            writeLine(resp);
          }
        } catch (err) {
          if (msg.id !== undefined && msg.id !== null) {
            writeLine({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32603,
                message: `Chyba komunikace s centrálním Agent Hub daemonem (${daemonBaseUrl}): ${toErrorMessage(err)}`,
              },
            });
          }
        }
      })();

      inFlight.add(task);
      void task.finally(() => {
        inFlight.delete(task);
      });
    });

    rl.on('close', () => {
      void Promise.allSettled(inFlight).then(() => resolveDone());
    });
  });
}
