import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { startAcpStdio } from '../transports/acpStdio';
import {
  forwardMcpJsonRpcToDaemon,
  parseMcpHttpResponsePayload,
  startMcpStdioBridge,
} from '../transports/stdioProxy';
import {
  acquireDaemonLock,
  checkDaemonHealth,
  DEFAULT_HUB_PORT,
  ensureDaemonRunning,
  getDaemonStatus,
  HUB_API_VERSION,
  readDaemonLock,
  resolveDefaultBindHost,
  resolveDefaultPort,
  resolveHubPaths,
} from './daemon';
import { listHarnessConfigs } from './harnesses';
import { applyHarnessSync } from './sync';

test('daemon port, bind host, and portable AGENT_HUB_HOME resolution', () => {
  assert.equal(DEFAULT_HUB_PORT, 3000);
  assert.equal(resolveDefaultPort({}), 3000);
  assert.equal(resolveDefaultPort({ PORT: '4123' }), 4123);
  assert.equal(resolveDefaultPort({ AGENT_HUB_PORT: '3555', PORT: '4123' }), 3555);
  assert.equal(resolveDefaultPort({ PORT: 'not-a-number' }), 3000);

  // Local workstation defaults to loopback 127.0.0.1; container previews bind 0.0.0.0
  assert.equal(resolveDefaultBindHost({}), '127.0.0.1');
  assert.equal(resolveDefaultBindHost({ DISABLE_HMR: 'true' }), '0.0.0.0');
  assert.equal(resolveDefaultBindHost({ APP_URL: 'https://ais-dev-abc.run.app' }), '0.0.0.0');
  assert.equal(resolveDefaultBindHost({ AGENT_HUB_HOST: '127.0.0.1', DISABLE_HMR: 'true' }), '127.0.0.1');

  const tmp = mkdtempSync(join(tmpdir(), 'agent-hub-paths-'));
  try {
    const repoDir = join(tmp, 'repo');
    const otherDir = join(tmp, 'outside');
    const customHome = join(tmp, 'custom-home');
    const fakeUserHome = join(tmp, 'user-home');
    mkdirSync(join(repoDir, 'config'), { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(repoDir, 'config', 'agents.json'), '{}', 'utf8');

    const explicit = resolveHubPaths({
      cwd: otherDir,
      packageRoot: repoDir,
      homeBase: fakeUserHome,
      env: { AGENT_HUB_HOME: customHome },
    });
    assert.equal(explicit.homeDir, customHome);
    assert.equal(explicit.dbPath, join(customHome, 'data', 'agent-hub.sqlite'));
    assert.equal(explicit.lockPath, join(customHome, 'data', 'daemon.lock'));
    // Falls back to package default config when customHome has no config/agents.json yet
    assert.equal(explicit.configPath, join(repoDir, 'config', 'agents.json'));

    const repoLocal = resolveHubPaths({
      cwd: repoDir,
      packageRoot: repoDir,
      homeBase: fakeUserHome,
      env: {},
    });
    assert.equal(repoLocal.homeDir, repoDir);
    assert.equal(repoLocal.dbPath, join(repoDir, 'data', 'agent-hub.sqlite'));

    const globalFallback = resolveHubPaths({
      cwd: otherDir,
      packageRoot: repoDir,
      homeBase: fakeUserHome,
      env: {},
    });
    assert.equal(globalFallback.homeDir, join(fakeUserHome, '.agent-hub'));
    assert.equal(globalFallback.lockPath, join(fakeUserHome, '.agent-hub', 'data', 'daemon.lock'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('acquireDaemonLock enforces singleton PID, auto-recovers stale locks, and releases cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-lock-'));
  const lockPath = join(dir, 'daemon.lock');
  try {
    // 1. Acquire lock for current live process
    const first = acquireDaemonLock(lockPath, {
      pid: process.pid,
      host: '127.0.0.1',
      port: 3000,
      url: 'http://127.0.0.1:3000',
    });
    assert.equal(first.acquired, true);
    assert.equal(existsSync(lockPath), true);
    assert.equal(readDaemonLock(lockPath)?.pid, process.pid);
    assert.equal(readDaemonLock(lockPath)?.apiVersion, HUB_API_VERSION);

    // 2. Second distinct PID must be rejected while owner PID is alive
    const second = acquireDaemonLock(lockPath, {
      pid: process.pid + 100_000,
      host: '127.0.0.1',
      port: 3000,
      url: 'http://127.0.0.1:3000',
    });
    assert.equal(second.acquired, false);
    if (!second.acquired) {
      assert.equal(second.existing.pid, process.pid);
    }

    // 3. Release removes lockfile
    first.release();
    assert.equal(existsSync(lockPath), false);

    // 4. Stale lockfile with dead PID is automatically recovered
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999_991,
        host: '127.0.0.1',
        port: 1,
        url: 'http://127.0.0.1:1',
        startedAt: new Date(0).toISOString(),
        version: '2.0.0',
      }),
      'utf8',
    );
    const statusBefore = await getDaemonStatus({ lockPath, url: 'http://127.0.0.1:1' });
    assert.equal(statusBefore.staleLock, true);
    assert.equal(statusBefore.running, false);

    const recovered = acquireDaemonLock(lockPath, {
      pid: process.pid,
      host: '127.0.0.1',
      port: 3000,
      url: 'http://127.0.0.1:3000',
    });
    assert.equal(recovered.acquired, true);
    if (recovered.acquired) {
      assert.equal(readDaemonLock(lockPath)?.pid, process.pid);
      recovered.release();
    }
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP harness configs expose ONLY agent-hub-http and sync prunes legacy stdio entries', () => {
  const harnesses = listHarnessConfigs('http://localhost:3000', '/opt/agent-hub/dist-server/cli.mjs');
  const mcpHarnesses = harnesses.filter((h) => h.id !== 'acp');

  for (const h of mcpHarnesses) {
    assert.ok(
      !h.snippet.includes('agent-hub-stdio'),
      `Harness ${h.id} must not emit duplicate agent-hub-stdio entry`,
    );
    assert.ok(
      !h.snippet.includes('agent-hub-local'),
      `Harness ${h.id} must not emit legacy agent-hub-local entry`,
    );
    assert.ok(
      h.snippet.includes('agent-hub-http'),
      `Harness ${h.id} must expose agent-hub-http pointing to the single HTTP daemon`,
    );
  }

  // Verify ACP editor points to compiled CLI bridge with AGENT_HUB_URL
  const acp = harnesses.find((h) => h.id === 'acp');
  assert.ok(acp);
  assert.ok(acp.snippet.includes('/opt/agent-hub/dist-server/cli.mjs'));
  assert.ok(acp.snippet.includes('AGENT_HUB_URL'));

  // Verify applyHarnessSync removes legacy stdio keys while keeping unrelated servers
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-prune-'));
  try {
    mkdirSync(join(dir, '.agents'), { recursive: true });
    writeFileSync(
      join(dir, '.agents', 'mcp_config.json'),
      JSON.stringify(
        {
          mcpServers: {
            github: { command: 'npx', args: ['github-mcp'] },
            'agent-hub-stdio': { command: 'node', args: ['/old/hub.ts', '--mcp'] },
            'agent-hub-local': { command: 'node', args: ['/old/hub.ts', '--mcp'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    applyHarnessSync('http://localhost:3000', '/opt/agent-hub/dist-server/cli.mjs', dir, ['antigravity']);
    const after = JSON.parse(
      readFileSync(join(dir, '.agents', 'mcp_config.json'), 'utf8'),
    ) as { mcpServers: Record<string, unknown> };
    assert.ok(after.mcpServers.github !== undefined);
    assert.ok(after.mcpServers['agent-hub-http'] !== undefined);
    assert.equal(after.mcpServers['agent-hub-stdio'], undefined);
    assert.equal(after.mcpServers['agent-hub-local'], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stdioProxy parses JSON + SSE MCP responses and forwards Bearer token to single HTTP daemon', async () => {
  const sseBody = [
    'event: message',
    'data: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"delegate_role"}]}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}',
    '',
  ].join('\n');
  const parsedSse = parseMcpHttpResponsePayload('text/event-stream; charset=utf-8', sseBody);
  assert.equal(parsedSse.length, 2);
  assert.equal((parsedSse[0] as { id: number }).id, 1);

  const receivedAuth: string[] = [];
  const server = createServer((req, res) => {
    receivedAuth.push(req.headers.authorization ?? '');
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const msg = JSON.parse(body) as { id?: unknown; method?: string };
      if (msg.method === 'notifications/initialized') {
        res.statusCode = 202;
        res.end();
        return;
      }
      if (msg.method === 'tools/list') {
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'delegate_role' }] } })}\n\n`,
        );
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26' } }));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const single = await forwardMcpJsonRpcToDaemon(
      baseUrl,
      { jsonrpc: '2.0', id: 10, method: 'initialize', params: {} },
      { token: 'secret-test-token' },
    );
    assert.equal(single.responses.length, 1);
    assert.equal(receivedAuth[0], 'Bearer secret-test-token');

    // End-to-end stdio bridge stream
    const input = new PassThrough();
    const output = new PassThrough();
    let outText = '';
    output.on('data', (chunk) => {
      outText += chunk.toString('utf8');
    });

    const done = startMcpStdioBridge(baseUrl, { input, output, token: 'secret-test-token' });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' })}\n`);
    input.end();
    await done;

    const lines = outText
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: number; result?: { tools?: Array<{ name: string }> } });
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.id, 11);
    assert.equal(lines[0]?.result?.tools?.[0]?.name, 'delegate_role');
  } finally {
    server.close();
  }
});

test('daemon health handshake detects legacy/mismatched apiVersion and rejects reuse', async () => {
  let healthPayload: Record<string, unknown> = { ok: true, pid: 1234, port: 3000 };
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/health') {
      res.end(JSON.stringify(healthPayload));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = `http://127.0.0.1:${addr.port}`;
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-apiver-'));

  try {
    // 1. Legacy v1 daemon missing apiVersion triggers mismatch
    const legacyHealth = await checkDaemonHealth(url);
    assert.equal(legacyHealth.ok, true);
    assert.equal(legacyHealth.apiVersionMismatch, true);

    await assert.rejects(
      ensureDaemonRunning({
        url,
        port: addr.port,
        lockPath: join(dir, 'daemon.lock'),
      }),
      /Nesoulad API verze.*npm run hub -- --stop/,
    );

    // 2. Matching apiVersion passes handshake cleanly
    healthPayload = { ok: true, apiVersion: HUB_API_VERSION, pid: 1234, port: addr.port };
    const matched = await ensureDaemonRunning({
      url,
      port: addr.port,
      lockPath: join(dir, 'daemon.lock'),
    });
    assert.equal(matched.started, false);
    assert.equal(matched.url, url);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP stdio bridge delegates session/new, session/prompt, and permission review to central HTTP daemon', async () => {
  const calls: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsedBody = raw ? JSON.parse(raw) : undefined;
      calls.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        body: parsedBody,
      });

      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/overview') {
        res.end(
          JSON.stringify({
            defaults: { defaultRole: 'architect' },
            roleProfiles: {
              scout: { strategy: 'race', description: 'Průzkum' },
              architect: { strategy: 'fallback', description: 'Návrh' },
              implementer: { strategy: 'fallback', description: 'Kódování', isolate: true },
            },
            backends: [{ id: 'claude-sub', breaker: { status: 'closed' } }],
          }),
        );
        return;
      }
      if (req.url === '/api/tasks/dispatch') {
        res.end(
          JSON.stringify({
            ok: true,
            task: {
              id: 'task-acp-1',
              state: 'input-required',
              handledBy: 'claude-sub',
              outputText: 'Hotový patch ze sdíleného daemona',
              diffText: '--- a/x.ts\n+++ b/x.ts\n',
              pending: { changedFiles: ['x.ts'] },
            },
          }),
        );
        return;
      }
      if (req.url === '/api/tasks/task-acp-1/review') {
        res.end(
          JSON.stringify({
            ok: true,
            message: 'Patch aplikován centrálním daemonem.',
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const daemonUrl = `http://127.0.0.1:${address.port}`;

  try {
    const input = new PassThrough();
    const output = new PassThrough();
    const messages: Array<Record<string, unknown>> = [];
    let buffer = '';
    let sessionId = '';
    let promptDone = false;

    const done = startAcpStdio({ daemonUrl, input, output, token: 'acp-token-1' });

    output.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const parts = buffer.split('\n');
      buffer = parts.pop() ?? '';
      for (const line of parts) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        messages.push(msg);

        // Once session/new responds, send session/prompt using its sessionId
        if (msg.id === 2 && msg.result && typeof msg.result === 'object') {
          sessionId = String((msg.result as { sessionId?: string }).sessionId ?? '');
          input.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 3,
              method: 'session/prompt',
              params: { sessionId, prompt: [{ type: 'text', text: '@implementer Přidej test' }] },
            })}\n`,
          );
        }

        // Answer server-initiated permission request with "apply"
        if (msg.method === 'session/request_permission' && msg.id !== undefined) {
          input.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { outcome: { outcome: 'selected', optionId: 'apply' } },
            })}\n`,
          );
        }

        // Close stdin once session/prompt finishes
        if (msg.id === 3 && !promptDone) {
          promptDone = true;
          input.end();
        }
      }
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} })}\n`);
    await done;

    const initResp = messages.find((r) => r.id === 1);
    const agentInfo = (initResp?.result as { agentInfo?: { title?: string } } | undefined)?.agentInfo;
    assert.equal(agentInfo?.title, 'Local Agent Hub (Daemon Bridge)');

    const newResp = messages.find((r) => r.id === 2);
    const modes = (newResp?.result as { modes?: { availableModes?: Array<{ id: string }> } } | undefined)?.modes;
    assert.deepEqual(
      modes?.availableModes?.map((m) => m.id),
      ['scout', 'architect', 'implementer'],
    );

    const promptResp = messages.find((r) => r.id === 3);
    assert.equal((promptResp?.result as { stopReason?: string } | undefined)?.stopReason, 'end_turn');

    assert.ok(calls.some((c) => c.url === '/api/tasks/dispatch' && c.auth === 'Bearer acp-token-1'));
    assert.ok(
      calls.some(
        (c) =>
          c.url === '/api/tasks/task-acp-1/review' &&
          c.auth === 'Bearer acp-token-1' &&
          (c.body as { action?: string })?.action === 'approve',
      ),
    );
  } finally {
    server.close();
  }
});

test('daemon health handshake detects legacy/mismatched apiVersion and rejects reuse', async () => {
  let healthPayload: Record<string, unknown> = { ok: true, pid: 1234, port: 3000 };
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/health') {
      res.end(JSON.stringify(healthPayload));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = `http://127.0.0.1:${addr.port}`;
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-apiver-'));

  try {
    // 1. Legacy v1 daemon missing apiVersion triggers mismatch
    const legacyHealth = await checkDaemonHealth(url);
    assert.equal(legacyHealth.ok, true);
    assert.equal(legacyHealth.apiVersionMismatch, true);

    await assert.rejects(
      ensureDaemonRunning({
        url,
        port: addr.port,
        lockPath: join(dir, 'daemon.lock'),
      }),
      /Nesoulad API verze.*npm run hub -- --stop/,
    );

    // 2. Matching apiVersion passes handshake cleanly
    healthPayload = { ok: true, apiVersion: HUB_API_VERSION, pid: 1234, port: addr.port };
    const matched = await ensureDaemonRunning({
      url,
      port: addr.port,
      lockPath: join(dir, 'daemon.lock'),
    });
    assert.equal(matched.started, false);
    assert.equal(matched.url, url);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
