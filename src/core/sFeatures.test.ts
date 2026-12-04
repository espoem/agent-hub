import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defu } from 'defu';
import type { Request } from 'express';
import { buildAgentCard, verifyBearerToken } from '../transports/a2aHttp';
import {
  buildOtlpTraceExport,
  compactHandoffContext,
  evaluateBudgetStatus,
  evaluatePredictiveQuota,
} from './finops';
import { executeAgent, runRole, runTaskWithIsolation, WarmPool } from './runner';
import {
  assertSafeLocalLlmUrl,
  decryptMemoryBundle,
  encryptMemoryBundle,
  redactSecrets,
} from './security';
import { getRuntimeContext, HubStore, loadConfig } from './store';
import {
  applyHarnessSync,
  applyProjectInstructionsSync,
  buildHarnessSyncPlan,
  buildProjectInstructions,
  PROMPT_TEMPLATES,
  runActiveHealthProbes,
} from './sync';

test('IDEA-05: DLP guard redacts API keys, JWTs, PEM blocks, and env secrets before SQLite persistence', () => {
  const sample = [
    'OpenAI key sk-proj-1234567890abcdef123456',
    'JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789',
    'API_KEY=supersecretvalue999',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----',
  ].join('\n');

  const res = redactSecrets(sample);
  assert.ok(res.totalRedacted >= 4);
  assert.ok(!res.redacted.includes('sk-proj-1234567890abcdef123456'));
  assert.ok(!res.redacted.includes('supersecretvalue999'));
  assert.ok(res.redacted.includes('[REDACTED:API_KEY]'));
  assert.ok(res.redacted.includes('[REDACTED:JWT]'));
  assert.ok(res.redacted.includes('[REDACTED:PRIVATE_KEY]'));
  assert.ok(res.redacted.includes('[REDACTED:ENV_SECRET]'));

  const s = new HubStore(':memory:');
  try {
    const saved = s.addMemory({
      scope: 'project',
      kind: 'fact',
      sourceHarness: 'claude-code',
      title: 'Token check sk-ant-abcdef12345678901234',
      content: 'Použij klíč sk-proj-abcdef12345678901234 pro test.',
      tags: ['dlp'],
    });
    assert.ok((saved.dlpRedactedCount ?? 0) >= 2);
    assert.ok(!saved.title.includes('sk-ant-abcdef12345678901234'));
    assert.ok(!saved.content.includes('sk-proj-abcdef12345678901234'));
    const dlpSummary = s.getDlpSummary();
    assert.ok(dlpSummary.totalRedactedSecrets >= 2);
  } finally {
    s.close();
  }
});

test('IDEA-20: SHA-256 hash-chain verifies cleanly and detects tampered event rows', () => {
  const s = new HubStore(':memory:');
  try {
    s.appendEvent({
      harness: 'claude-code',
      eventType: 'task.start',
      severity: 'info',
      message: 'První událost v řetězci',
    });
    s.appendEvent({
      harness: 'opencode',
      eventType: 'task.done',
      severity: 'success',
      message: 'Druhá událost v řetězci',
    });

    const validReport = s.verifyEventChain();
    assert.equal(validReport.valid, true);
    assert.equal(validReport.checkedCount, 2);
    assert.equal(validReport.brokenIds.length, 0);

    // Tamper directly with row #1 message in SQLite
    s.db.prepare('UPDATE events SET message = ? WHERE id = 1').run('Podvržená zpráva');
    const brokenReport = s.verifyEventChain();
    assert.equal(brokenReport.valid, false);
    assert.ok(brokenReport.brokenIds.includes(1));
  } finally {
    s.close();
  }
});

test('IDEA-06: Semantic Compaction reduces handoff envelope size and reports token savings', () => {
  const s = new HubStore(':memory:');
  try {
    for (let i = 0; i < 6; i++) {
      s.addMemory({
        scope: 'project',
        kind: i < 2 ? 'decision' : 'fact',
        contextId: 'ctx-compact',
        sourceHarness: 'claude-code',
        title: `Architektonický poznatek #${i + 1}`,
        content:
          'Velmi detailní technický popis kontextu migrace se spoustou doplňujících vět, ' +
          'které při předání do jiného harnessu zbytečně zabírají kontextové okno a navyšují náklady na tokeny.',
        pinned: i === 0,
      });
    }
    for (let i = 0; i < 6; i++) {
      s.appendUnifiedTurn('ctx-compact', {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Konverzační krok #${i + 1}: podrobná analýza přepnutí mezi harnessy a zachování paměti bez ztráty kontextu.`,
        harness: 'claude-code',
      });
    }

    const full = s.createHandoffCapsule({
      contextId: 'ctx-compact',
      fromHarness: 'claude-code',
      toHarness: 'opencode',
      reason: 'Kontrola plné obálky',
      compact: false,
    });
    const compacted = s.createHandoffCapsule({
      contextId: 'ctx-compact',
      fromHarness: 'claude-code',
      toHarness: 'opencode',
      reason: 'Dosaženo 85 % kvóty',
      compact: true,
    });

    assert.equal(full.compacted, false);
    assert.equal(compacted.compacted, true);
    assert.ok((compacted.savedTokensPercent ?? 0) > 15);
    assert.ok(compacted.promptEnvelope.length < full.promptEnvelope.length);
    assert.ok(compacted.promptEnvelope.includes('COMPACTED HANDOFF CAPSULE'));

    const pure = compactHandoffContext({
      contextId: 'ctx-compact',
      fromHarness: 'claude-code',
      toHarness: 'opencode',
      reason: 'Limit',
      memories: s.queryMemories({ contextId: 'ctx-compact' }),
      turns: [
        {
          role: 'user',
          content: 'Konverzační krok #1: podrobná analýza přepnutí mezi harnessy.',
          harness: 'claude-code',
        },
        {
          role: 'assistant',
          content: 'Handoff kapsle byla sestavena se sdílenou pamětí.',
          harness: 'claude-code',
        },
      ],
      rawEnvelope: full.promptEnvelope,
    });
    assert.ok(pure.estimatedCompactedTokens < pure.estimatedOriginalTokens);
  } finally {
    s.close();
  }
});

test('IDEA-27: Encrypted .ahub memory bundle round-trips with AES-256-GCM + scrypt and rejects tampering or malformed schemas', () => {
  const s = new HubStore(':memory:');
  try {
    const m1 = s.addMemory({
      scope: 'project',
      kind: 'constraint',
      sourceHarness: 'antigravity',
      title: 'Zero React rule',
      content: 'Používat výhradně SolidJS 2.x pro UI.',
      pinned: true,
    });
    const bundle = encryptMemoryBundle([m1], 'SilneHeslo2026!');

    // Valid decrypt
    const decrypted = decryptMemoryBundle(bundle, 'SilneHeslo2026!');
    assert.equal(decrypted.verifiedSha256, true);
    assert.equal(decrypted.entries.length, 1);
    assert.equal(decrypted.entries[0]?.title, 'Zero React rule');

    // Wrong passphrase fails
    assert.throws(() => decryptMemoryBundle(bundle, 'SpatneHeslo999'), /Dešifrování/);

    // Tampered SHA-256 fails
    const tampered = { ...bundle, plaintextSha256: 'f'.repeat(64) };
    assert.throws(() => decryptMemoryBundle(tampered, 'SilneHeslo2026!'), /integrity SHA-256/);

    // Schema validation rejects malformed bundle
    assert.throws(() => decryptMemoryBundle({ format: 'invalid' } as never, 'SilneHeslo2026!'), /formát/);

    // Import deduplicates existing entries and imports into fresh store
    const s2 = new HubStore(':memory:');
    try {
      const imp1 = s2.importMemoriesBatch(decrypted.entries);
      assert.equal(imp1.imported, 1);
      assert.equal(imp1.skippedDuplicates, 0);
      const imp2 = s2.importMemoriesBatch(decrypted.entries);
      assert.equal(imp2.imported, 0);
      assert.equal(imp2.skippedDuplicates, 1);
    } finally {
      s2.close();
    }
  } finally {
    s.close();
  }
});

test('IDEA-14: Local LLM loopback validator enforces SSRF protection', () => {
  assert.equal(assertSafeLocalLlmUrl('http://127.0.0.1:11434/v1').hostname, '127.0.0.1');
  assert.equal(assertSafeLocalLlmUrl('http://localhost:1234/v1').hostname, 'localhost');
  assert.throws(() => assertSafeLocalLlmUrl('http://169.254.169.254/latest/meta-data'), /loopback/);
  assert.throws(() => assertSafeLocalLlmUrl('https://api.example.com/v1'), /loopback/);
  assert.throws(() => assertSafeLocalLlmUrl('file:///etc/passwd'), /protokol/);
});

test('IDEA-01 & IDEA-10: Predictive 85% pre-handoff and FinOps budget caps evaluate accurately', () => {
  const nominal = evaluatePredictiveQuota('claude-sub', { allowed: true, used: 10, max: 40, windowMinutes: 300 }, 0.85);
  assert.equal(nominal.level, 'nominal');
  assert.equal(nominal.shouldPreHandoff, false);

  const pre = evaluatePredictiveQuota('claude-sub', { allowed: true, used: 35, max: 40, windowMinutes: 300 }, 0.85);
  assert.equal(pre.level, 'pre-handoff');
  assert.equal(pre.shouldPreHandoff, true);

  const exhausted = evaluatePredictiveQuota('claude-sub', { allowed: false, used: 40, max: 40, windowMinutes: 300 }, 0.85);
  assert.equal(exhausted.level, 'exhausted');

  const budget = {
    harness: 'claude-code' as const,
    dailyLimitUsd: 2.0,
    weeklyLimitUsd: 10.0,
    softWarnRatio: 0.8,
    hardFallbackToFree: true,
    updatedAt: new Date().toISOString(),
  };
  assert.equal(evaluateBudgetStatus(budget, 0.5, 2.0, 4, 15).alarmState, 'ok');
  assert.equal(evaluateBudgetStatus(budget, 1.7, 2.0, 14, 20).alarmState, 'soft-warning');
  assert.equal(evaluateBudgetStatus(budget, 2.1, 2.1, 18, 20).alarmState, 'hard-cap');
});

test('IDEA-11: OpenTelemetry JsonTraceSerializer produces valid OTLP/JSON spans and maps error status', () => {
  const s = new HubStore(':memory:');
  try {
    s.appendEvent({
      harness: 'claude-code',
      agentId: 'local-simulator',
      eventType: 'task.done',
      severity: 'success',
      message: 'Dokončeno',
      durationMs: 42,
    });
    s.appendEvent({
      harness: 'opencode',
      agentId: 'opencode-go',
      eventType: 'task.failed',
      severity: 'error',
      message: 'Rate limit 429',
      durationMs: 120,
    });
    const otlp = buildOtlpTraceExport(s.queryEvents({ limit: 10 }));
    assert.equal(otlp.resourceSpans.length, 1);
    const spans = otlp.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    assert.equal(spans.length, 2);

    const errSpan = spans.find((sp) => sp.name === 'task.failed');
    const okSpan = spans.find((sp) => sp.name === 'task.done');
    assert.ok(okSpan && okSpan.traceId.length === 32 && okSpan.spanId.length === 16);
    assert.ok(errSpan && errSpan.status?.code === 2);
    assert.ok(BigInt(okSpan.endTimeUnixNano) > BigInt(okSpan.startTimeUnixNano));
  } finally {
    s.close();
  }
});

test('IDEA-21: Scout Semantic Cache returns fast HIT on repeated query and honors bypassCache', async () => {
  const baseCfg = loadConfig();
  const cfg = {
    ...baseCfg,
    roleProfiles: {
      ...baseCfg.roleProfiles,
      scout: {
        ...baseCfg.roleProfiles.scout,
        backends: ['local-simulator'],
      },
    },
  };
  const s = new HubStore(':memory:');
  try {
    const prompt = 'Zmapuj strukturu fallback vrstev pro roli scout';
    const first = await runTaskWithIsolation(
      cfg,
      {
        role: 'scout',
        prompt,
        contextId: 'ctx-cache-test',
        sourceHarness: 'ui',
      },
      {},
      s,
    );
    assert.equal(first.ok, true);
    assert.notEqual(first.cacheHit, true);

    const second = await runTaskWithIsolation(
      cfg,
      {
        role: 'scout',
        prompt,
        contextId: 'ctx-cache-test',
        sourceHarness: 'ui',
      },
      {},
      s,
    );
    assert.equal(second.ok, true);
    assert.equal(second.cacheHit, true);
    assert.ok((second.durationMs ?? 0) <= 50);

    const bypassed = await runTaskWithIsolation(
      cfg,
      {
        role: 'scout',
        prompt,
        contextId: 'ctx-cache-test',
        sourceHarness: 'ui',
        bypassCache: true,
      },
      {},
      s,
    );
    assert.equal(bypassed.ok, true);
    assert.notEqual(bypassed.cacheHit, true);
  } finally {
    s.close();
  }
});

test('IDEA-08 & IDEA-16: Harness CLI Sync & Canonical Project Instructions Sync are idempotent in temp repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-sync-'));
  try {
    const planBefore = buildHarnessSyncPlan('http://127.0.0.1:3000', '/app/hub.ts', dir);
    assert.ok(planBefore.every((p) => p.status === 'create'));

    const applied = applyHarnessSync('http://127.0.0.1:3000', '/app/hub.ts', dir);
    assert.equal(applied.written.length, planBefore.length);
    assert.ok(existsSync(join(dir, '.mcp.json')));
    assert.ok(existsSync(join(dir, '.vscode/mcp.json')));

    const planAfter = buildHarnessSyncPlan('http://127.0.0.1:3000', '/app/hub.ts', dir);
    assert.ok(planAfter.every((p) => p.status === 'unchanged'));

    const cfg = loadConfig();
    const s = new HubStore(':memory:');
    try {
      s.addMemory({
        scope: 'project',
        kind: 'constraint',
        sourceHarness: 'claude-code',
        title: 'Nepoužívat React',
        content: 'Používat výhradně SolidJS 2.x.',
        pinned: true,
      });
      const memories = s.queryMemories({ limit: 50 });
      const targets = buildProjectInstructions(memories, cfg, dir);
      const writtenInstr = applyProjectInstructionsSync(memories, cfg, dir);
      assert.equal(writtenInstr.written.length, targets.length);
      const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
      assert.ok(agentsMd.includes('Nepoužívat React'));
    } finally {
      s.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('IDEA-23 & IDEA-24: Active Health Probe resolves binaries via which and prompt templates render dynamic args', async () => {
  const cfg = loadConfig();
  const probe = await runActiveHealthProbes(cfg, () => 'closed');
  const sim = probe.results.find((r) => r.agentId === 'local-simulator');
  assert.equal(sim?.status, 'healthy');
  const localLlm = probe.results.find((r) => r.agentId === 'local-llm');
  assert.ok(localLlm !== undefined);

  for (const tpl of PROMPT_TEMPLATES) {
    const rendered = tpl.render({ target_area: 'src/core/store.ts' });
    assert.ok(rendered.length > 30);
  }
});

test('Council-4 Fixes: DLP covers tasks & turns, defu sync preserves MCP servers & blocks __proto__, pre-handoff targets next harness', async () => {
  const s = new HubStore(':memory:');
  try {
    // 1. DLP on unified session turns & tasks
    s.appendUnifiedTurn('ctx-dlp-turn', {
      role: 'user',
      content: 'Použij sk-proj-aaaa1111bbbb2222cccc3333 pro debug.',
      harness: 'claude-code',
    });
    const turns = s.getUnifiedContextHistory('ctx-dlp-turn');
    assert.ok(!turns[0]?.content.includes('sk-proj-aaaa1111bbbb2222cccc3333'));
    assert.ok(turns[0]?.content.includes('[REDACTED:API_KEY]'));

    s.saveTask({
      id: 'task-dlp-1',
      contextId: 'ctx-dlp-turn',
      state: 'completed',
      role: 'architect',
      sourceHarness: 'claude-code',
      handledBy: 'local-simulator',
      outputText: 'Výstup s klíčem sk-ant-zzzz9999yyyy8888xxxx7777',
      diffText: '',
      statusText: 'Hotovo',
      pending: null,
      history: [{ messageId: 'm1', role: 'user', text: 'Token ghp_1234567890abcdefghij123456' }],
      updatedAt: new Date().toISOString(),
    });
    const savedTask = s.getTask('task-dlp-1');
    assert.ok(!savedTask?.outputText.includes('sk-ant-zzzz9999yyyy8888xxxx7777'));
    assert.ok(!savedTask?.history[0]?.text.includes('ghp_1234567890abcdefghij123456'));

    // 2. CLI sync JSON merge via defu preserves pre-existing MCP servers & blocks prototype pollution
    const dir = mkdtempSync(join(tmpdir(), 'agent-hub-merge-'));
    try {
      writeFileSync(
        join(dir, '.mcp.json'),
        JSON.stringify(
          {
            mcpServers: {
              postgres: { command: 'npx', args: ['pg-mcp'] },
              'agent-hub-stdio': { command: 'node', args: ['/legacy/hub.ts', '--mcp'] },
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      applyHarnessSync('http://127.0.0.1:3000', '/app/hub.ts', dir, ['claude-code']);
      const mergedMcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      assert.ok(mergedMcp.mcpServers.postgres !== undefined);
      assert.ok(mergedMcp.mcpServers['agent-hub-http'] !== undefined);
      assert.equal(mergedMcp.mcpServers['agent-hub-stdio'], undefined);

      const polluted = defu(JSON.parse('{"__proto__":{"polluted":true},"safe":1}'), {}) as Record<string, unknown>;
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      assert.equal(polluted.safe, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 3. Dynamic pre-handoff target harness & FinOps 80% soft-warning event
    const cfg = structuredClone(loadConfig());
    cfg.roleProfiles.architect = {
      ...cfg.roleProfiles.architect,
      backends: ['antigravity', 'claude-sub', 'pi', 'opencode-go', 'copilot', 'local-simulator'],
    };
    const openCfg = cfg.backends['opencode-go'];
    const quotaMax = openCfg?.quota?.maxCalls ?? 60;
    const targetCalls = Math.ceil(quotaMax * 0.85);
    for (let i = 0; i < targetCalls; i++) {
      s.recordTelemetry({ agentId: 'opencode-go', status: 'ok', durationMs: 25 });
    }
    const spentUsd = targetCalls * (openCfg?.estimatedCostPerCallUsd ?? 0.04);
    s.upsertBudget({
      harness: 'opencode',
      dailyLimitUsd: Math.round((spentUsd / 0.85) * 100) / 100,
      weeklyLimitUsd: 100,
      softWarnRatio: 0.8,
      hardFallbackToFree: true,
    });

    await executeAgent(
      cfg,
      'opencode-go',
      {
        role: 'implementer',
        prompt: 'Krátký test pre-handoff a budget warningu',
        contextId: 'ctx-c4-dyn',
        sourceHarness: 'opencode',
        simulateLimitAgents: ['opencode-go'],
      },
      {},
      s,
    );

    const events = s.queryEvents({ limit: 40 });
    assert.ok(events.some((e) => e.eventType === 'finops.budget_warning'));
    const preEvt = events.find((e) => e.eventType === 'quota.pre_handoff');
    assert.ok(preEvt !== undefined);
    assert.equal(preEvt.metadata.targetHarness, 'pi');
    const handoffs = s.listHandoffs(10);
    const preCap = handoffs.find((h) => h.contextId === 'ctx-c4-dyn');
    assert.equal(preCap?.toHarness, 'pi');
    assert.equal(preCap?.compacted, true);

    // 4. Automatic fallback chain uses semantic compaction
    const fbRes = await runTaskWithIsolation(
      cfg,
      {
        role: 'architect',
        prompt: 'Ověř komprimovaný automatický fallback',
        contextId: 'ctx-c4-fb',
        sourceHarness: 'claude-code',
        simulateLimitAgents: ['antigravity', 'claude-sub', 'pi', 'opencode-go', 'copilot'],
      },
      {},
      s,
    );
    assert.equal(fbRes.ok, true);
    const fbCap = s.listHandoffs(10).find((h) => h.contextId === 'ctx-c4-fb');
    assert.equal(fbCap?.compacted, true);
  } finally {
    s.close();
  }
});

test('Implicit state audit: env vars are read dynamically (no import-time freeze) and self-agent exclusion works live', async () => {
  const prevDepth = process.env.AGENT_HUB_DEPTH;
  const prevSelf = process.env.AGENT_HUB_SELF;
  const prevToken = process.env.AGENT_HUB_TOKEN;
  const s = new HubStore(':memory:');
  try {
    process.env.AGENT_HUB_DEPTH = '2';
    process.env.AGENT_HUB_SELF = 'claude-sub';
    const ctx = getRuntimeContext();
    assert.equal(ctx.depth, 2);
    assert.equal(ctx.selfAgent, 'claude-sub');

    // Dynamic AGENT_HUB_TOKEN verification + Agent Card security scheme reflection
    process.env.AGENT_HUB_TOKEN = 'dynamic-secret-token-26';
    const cfg = loadConfig();
    const cardWithAuth = buildAgentCard(cfg, 'http://localhost:3000');
    assert.ok(cardWithAuth.securitySchemes !== undefined);
    assert.equal(verifyBearerToken({ headers: { authorization: 'Bearer dynamic-secret-token-26' } } as Request), true);
    assert.equal(verifyBearerToken({ headers: { authorization: 'Bearer wrong-token' } } as Request), false);

    delete process.env.AGENT_HUB_TOKEN;
    const cardWithoutAuth = buildAgentCard(cfg, 'http://localhost:3000');
    assert.equal(cardWithoutAuth.securitySchemes, undefined);
    assert.equal(verifyBearerToken({ headers: {} } as Request), true);

    // Dynamic AGENT_HUB_SELF skips claude-sub inside fallback chain without restarting process
    process.env.AGENT_HUB_DEPTH = '0';
    process.env.AGENT_HUB_SELF = 'claude-sub';
    const simCfg = structuredClone(cfg);
    simCfg.roleProfiles.architect = {
      ...simCfg.roleProfiles.architect,
      backends: ['antigravity', 'claude-sub', 'pi', 'opencode-go', 'copilot', 'local-simulator'],
    };
    const res = await runRole(
      simCfg,
      {
        role: 'architect',
        prompt: 'Ověř přeskočení SELF agenta',
        contextId: 'ctx-self-skip',
        simulateLimitAgents: ['antigravity', 'pi', 'opencode-go', 'copilot'],
      },
      {},
      s,
    );
    assert.equal(res.ok, true);
    assert.equal(res.handledBy, 'local-simulator');
    assert.ok(!s.queryEvents({ contextId: 'ctx-self-skip' }).some((e) => e.agentId === 'claude-sub' && e.eventType === 'quota.exceeded'));
  } finally {
    s.close();
    if (prevDepth === undefined) delete process.env.AGENT_HUB_DEPTH;
    else process.env.AGENT_HUB_DEPTH = prevDepth;
    if (prevSelf === undefined) delete process.env.AGENT_HUB_SELF;
    else process.env.AGENT_HUB_SELF = prevSelf;
    if (prevToken === undefined) delete process.env.AGENT_HUB_TOKEN;
    else process.env.AGENT_HUB_TOKEN = prevToken;
  }
});

test('Justified process-local states: HubStore EventEmitter isolates throwing listeners & WarmPool cleans up safely', async () => {
  // 1. HubStore EventEmitter pub/sub isolation & unsubscribe
  const s = new HubStore(':memory:');
  try {
    const received: string[] = [];
    const unsubBad = s.onEvent(() => {
      throw new Error('listener failure');
    });
    const unsubGood = s.onEvent((evt) => {
      received.push(evt.eventType);
    });

    s.appendEvent({ harness: 'ui', eventType: 'state.first', severity: 'info', message: 'První' });
    assert.deepEqual(received, ['state.first']);

    unsubGood();
    unsubBad();
    s.appendEvent({ harness: 'ui', eventType: 'state.second', severity: 'info', message: 'Druhá' });
    assert.deepEqual(received, ['state.first']);
  } finally {
    s.close();
  }

  // 2. WarmPool fails gracefully for missing binaries without leaking pool entries
  const pool = new WarmPool();
  assert.deepEqual(pool.getStatus(), []);
  const ready = await pool.ensureWarm('ghost-agent', {
    cmd: '__definitely_missing_binary_agent_hub__',
    args: [],
    healthUrl: 'http://127.0.0.1:59999/health',
    idleShutdownMs: 1_000,
  });
  assert.equal(ready, false);
  assert.deepEqual(pool.getStatus(), []);
  pool.shutdownAll();
});


