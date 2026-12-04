import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import {
  COUNCIL_7_AGENTS,
  COUNCIL_7_GROUP_L_DECISIONS,
  COUNCIL_7_GROUP_L_STORIES,
} from './council5Data';
import { buildDefaultDagTemplate, executeDagPlan, validateAndPlanDag } from './dag';
import {
  assertSafeFederationUrl,
  dispatchToFederationPeer,
  FederationPeerInputSchema,
  probeFederationPeer,
} from './federation';
import { ROADMAP_IDEAS } from './roadmapData';
import {
  buildContainerArgs,
  buildMicrosandboxArgs,
  buildMicrosandboxFileYaml,
  buildSrtSettings,
  DEFAULT_SANDBOX_CONFIG,
  previewSandboxInvocation,
  resolveEffectiveSandboxBackend,
  SandboxRuntimeConfigSchema,
  wrapWithSandbox,
} from './sandbox';
import { HubStore, loadConfig } from './store';
import { evaluateAgentTosGuard } from './tosCompliance';
import type { FederationPeerRecord, SandboxBackendProbe } from './types';

describe('Group L — IDEA-29: Configurable Sandbox (srt, Microsandbox, Docker/Podman)', () => {
  it('generates srt-settings.json respecting deny-all, localhost-only, and allowlist network modes', () => {
    const deny = buildSrtSettings('/tmp/demo-ws', [], { mode: 'deny-all' }, DEFAULT_SANDBOX_CONFIG.srt);
    assert.deepEqual(deny.network.allowedDomains, []);
    assert.ok(deny.filesystem.denyRead.includes('~/.ssh'));
    assert.ok(deny.filesystem.allowWrite.includes('/tmp'));

    const localOnly = buildSrtSettings(
      '/tmp/demo-ws',
      [],
      { mode: 'localhost-only' },
      DEFAULT_SANDBOX_CONFIG.srt,
    );
    assert.deepEqual(localOnly.network.allowedDomains, ['localhost', '127.0.0.1']);

    const allowlist = buildSrtSettings(
      '/tmp/demo-ws',
      ['/tmp/extra'],
      { mode: 'allowlist', allowedHosts: ['api.github.com'] },
      DEFAULT_SANDBOX_CONFIG.srt,
    );
    assert.ok(allowlist.network.allowedDomains.includes('api.github.com'));
    assert.ok(allowlist.network.allowedDomains.includes('registry.npmjs.org'));
    assert.ok(allowlist.filesystem.allowWrite.includes('/tmp/extra'));
  });

  it('builds Microsandbox (msb) CLI arguments and Sandboxfile YAML with resource limits', () => {
    const args = buildMicrosandboxArgs(
      '/tmp/ws-msb',
      'node',
      ['--version'],
      { mode: 'deny-all' },
      {
        enabled: true,
        binaryPath: 'msb',
        image: 'node:26-trixie-slim',
        cpus: 4,
        memoryMb: 2048,
        guestWorkdir: '/workspace',
        serverUrl: 'http://127.0.0.1:5555',
      },
    );
    assert.equal(args[0], 'exe');
    assert.ok(args.includes('--image'));
    assert.ok(args.includes('node:26-trixie-slim'));
    assert.ok(args.includes('4'));
    assert.ok(args.includes('2048'));
    assert.ok(args.includes('--no-network'));
    assert.ok(args.includes('--server-url'));
    assert.deepEqual(args.slice(-3), ['--', 'node', '--version']);

    const yaml = buildMicrosandboxFileYaml('/tmp/ws-msb', DEFAULT_SANDBOX_CONFIG.microsandbox, {
      mode: 'deny-all',
    });
    assert.match(yaml, /sandboxes:/);
    assert.match(yaml, /image: node:26-trixie-slim/);
    assert.match(yaml, /workdir: \/workspace/);
  });

  it('builds hardened Docker/Podman arguments with cap-drop, no-new-privileges, and read-only rootfs', () => {
    const args = buildContainerArgs(
      '/tmp/ws-cnt',
      'claude',
      ['-p', 'audit'],
      { mode: 'deny-all' },
      DEFAULT_SANDBOX_CONFIG.container,
    );
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('no-new-privileges:true'));
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('--network'));
    assert.ok(args.includes('none'));
  });

  it('rejects unsafe sandbox config values (shell metacharacters in binary/image or non-loopback serverUrl)', () => {
    assert.throws(() =>
      SandboxRuntimeConfigSchema.parse({
        ...DEFAULT_SANDBOX_CONFIG,
        srt: { ...DEFAULT_SANDBOX_CONFIG.srt, binaryPath: 'srt; rm -rf /' },
      }),
    );
    assert.throws(() =>
      SandboxRuntimeConfigSchema.parse({
        ...DEFAULT_SANDBOX_CONFIG,
        microsandbox: {
          ...DEFAULT_SANDBOX_CONFIG.microsandbox,
          serverUrl: 'http://169.254.169.254/latest',
        },
      }),
    );
  });

  it('respects configurable autoPreference ordering when selecting effective backend', () => {
    const probes: SandboxBackendProbe[] = [
      {
        id: 'srt',
        name: 'srt',
        binary: 'srt',
        enabled: true,
        available: true,
        resolvedPath: '/usr/local/bin/srt',
        supportedOnPlatform: true,
        isolationLevel: 'os-sandbox',
        notes: '',
      },
      {
        id: 'microsandbox',
        name: 'msb',
        binary: 'msb',
        enabled: true,
        available: true,
        resolvedPath: '/usr/local/bin/msb',
        supportedOnPlatform: true,
        isolationLevel: 'microvm',
        notes: '',
      },
    ];

    const preferMsb = {
      ...DEFAULT_SANDBOX_CONFIG,
      autoPreference: ['microsandbox', 'srt'] as const,
    };
    assert.equal(
      resolveEffectiveSandboxBackend('auto', {
        ...preferMsb,
        autoPreference: [...preferMsb.autoPreference],
      }, probes),
      'microsandbox',
    );
    assert.equal(resolveEffectiveSandboxBackend('srt', DEFAULT_SANDBOX_CONFIG, probes), 'srt');
    assert.equal(resolveEffectiveSandboxBackend('none', DEFAULT_SANDBOX_CONFIG, probes), 'none');
  });

  it('produces dry-run preview artifacts for srt and microsandbox and persists config in SQLite', () => {
    const srtPreview = previewSandboxInvocation({
      mode: 'srt',
      workDir: '/tmp',
      networkPolicy: { mode: 'allowlist', allowedHosts: ['github.com'] },
    });
    assert.equal(srtPreview.effectiveBackend, 'srt');
    assert.equal(srtPreview.configArtifactLabel, 'srt-settings.json');
    assert.match(srtPreview.configArtifactContent, /"allowedDomains"/);

    const msbPreview = previewSandboxInvocation({
      mode: 'microsandbox',
      workDir: '/tmp',
      networkPolicy: { mode: 'deny-all' },
    });
    assert.equal(msbPreview.effectiveBackend, 'microsandbox');
    assert.equal(msbPreview.configArtifactLabel, 'Sandboxfile (YAML)');
    assert.match(msbPreview.configArtifactContent, /sandboxes:/);

    const store = new HubStore(':memory:');
    try {
      const saved = store.saveSandboxConfig({
        ...DEFAULT_SANDBOX_CONFIG,
        defaultMode: 'microsandbox',
        microsandbox: { ...DEFAULT_SANDBOX_CONFIG.microsandbox, cpus: 4, memoryMb: 2048 },
      });
      assert.equal(saved.defaultMode, 'microsandbox');
      const reloaded = store.getSandboxConfig();
      assert.equal(reloaded.defaultMode, 'microsandbox');
      assert.equal(reloaded.microsandbox.cpus, 4);
      assert.equal(reloaded.microsandbox.memoryMb, 2048);
    } finally {
      store.close();
    }
  });

  it('creates and cleans up temporary srt settings file when srt binary is resolved', () => {
    // Use process.execPath as a guaranteed existing binaryPath for the srt wrapper lifecycle check
    const wrapped = wrapWithSandbox('echo', ['hello'], {
      workDir: '/tmp',
      sandbox: 'srt',
      sandboxConfig: {
        ...DEFAULT_SANDBOX_CONFIG,
        srt: { ...DEFAULT_SANDBOX_CONFIG.srt, binaryPath: process.execPath },
      },
    });
    assert.equal(wrapped.sandboxUsed, 'srt');
    const settingsIdx = wrapped.args.indexOf('--settings');
    assert.ok(settingsIdx >= 0);
    const settingsFile = wrapped.args[settingsIdx + 1];
    assert.ok(existsSync(settingsFile), 'temp srt settings file should exist before cleanup');
    wrapped.cleanup?.();
    assert.equal(existsSync(settingsFile), false, 'temp srt settings file must be deleted on cleanup');
  });
});

describe('Group L — IDEA-17: Hierarchical DAG Orchestrator', () => {
  it('computes topological parallel waves and rejects cycles and unknown dependencies', () => {
    const template = buildDefaultDagTemplate('Refaktoruj sandbox');
    const plan = validateAndPlanDag(template);
    assert.deepEqual(plan.waves, [['plan'], ['scout-audit', 'impl-worker'], ['integrator']]);
    assert.equal(plan.integratorNodeId, 'integrator');

    // Cycle detection
    assert.throws(
      () =>
        validateAndPlanDag([
          { id: 'a', title: 'A', role: 'scout', prompt: 'aaa', dependsOn: ['b'] },
          { id: 'b', title: 'B', role: 'scout', prompt: 'bbb', dependsOn: ['a'] },
        ]),
      /cyklus/i,
    );

    // Missing dependency
    assert.throws(
      () =>
        validateAndPlanDag([
          { id: 'a', title: 'A', role: 'scout', prompt: 'aaa', dependsOn: ['missing'] },
        ]),
      /neexistující závislost/i,
    );
  });

  it('executes DAG waves in order, shares memory across waves, and persists run to SQLite', async () => {
    const store = new HubStore(':memory:');
    const cfg = loadConfig();
    const seenOrigins: string[] = [];
    try {
      const run = await executeDagPlan(
        store,
        cfg,
        { objective: 'Ověř end-to-end DAG integraci' },
        async (req) => {
          seenOrigins.push(req.executionOrigin ?? 'interactive');
          return {
            ok: true,
            handledBy: 'local-simulator',
            handledHarness: 'hub-simulator',
            text: `Hotovo pro roli ${req.role}`,
            durationMs: 12,
          };
        },
      );
      assert.equal(run.status, 'completed');
      assert.equal(run.nodeResults.length, 4);
      assert.ok(seenOrigins.includes('dag-node'), 'parallel wave nodes must tag executionOrigin=dag-node');
      assert.ok(
        seenOrigins.includes('dag-integrator'),
        'integrator node must tag executionOrigin=dag-integrator',
      );
      assert.equal(store.listDagRuns(5).length, 1);
      assert.ok(store.queryMemories({ contextId: run.contextId, limit: 10 }).length >= 4);
    } finally {
      store.close();
    }
  });

  it('aborts remaining waves and marks run rolled-back when abortOnFailure is true', async () => {
    const store = new HubStore(':memory:');
    const cfg = loadConfig();
    try {
      let calls = 0;
      const run = await executeDagPlan(
        store,
        cfg,
        { objective: 'Test rollbacku při selhání vlny', abortOnFailure: true },
        async (req) => {
          calls += 1;
          if (req.role === 'implementer') {
            return { ok: false, text: 'Syntetická chyba implementace', durationMs: 8 };
          }
          return {
            ok: true,
            handledBy: 'local-simulator',
            handledHarness: 'hub-simulator',
            text: 'OK',
            durationMs: 5,
          };
        },
      );
      assert.equal(run.status, 'rolled-back');
      assert.equal(calls, 3, 'integrator wave should not execute after wave 2 failure');
      const integratorRes = run.nodeResults.find((n) => n.nodeId === 'integrator');
      assert.equal(integratorRes?.status, 'skipped');
    } finally {
      store.close();
    }
  });

  it('enforces ToS guard modes on dag-node waves (blocks in strict-api-only, allows 1/vendor in cross-harness-official-cli)', () => {
    const cfg = loadConfig();
    const claudeCfg = cfg.backends['claude-sub'];
    const strictGuard = evaluateAgentTosGuard('claude-sub', claudeCfg, {
      origin: 'dag-node',
      mode: 'strict-api-only',
      env: {},
    });
    assert.equal(strictGuard.allowed, false);
    assert.equal(strictGuard.code, 'dag_fanout_prohibited');

    const crossHarnessGuard = evaluateAgentTosGuard('claude-sub', claudeCfg, {
      origin: 'dag-node',
      mode: 'cross-harness-official-cli',
      managedByHarnessQueue: true,
      env: {},
    });
    assert.equal(crossHarnessGuard.allowed, true);
  });
});

describe('Group L — IDEA-28: A2A Multi-Hub Federation', () => {
  it('enforces SSRF and transport security rules on peer URLs and env-var-only Bearer auth', () => {
    assert.doesNotThrow(() => assertSafeFederationUrl('https://hub.example.internal'));
    assert.doesNotThrow(() => assertSafeFederationUrl('http://127.0.0.1:3001'));
    assert.throws(() => assertSafeFederationUrl('http://hub.example.com'));
    assert.throws(() => assertSafeFederationUrl('http://169.254.169.254/latest/meta-data'));
    assert.throws(() => assertSafeFederationUrl('https://user:pass@hub.example.com'));

    const badBearer = FederationPeerInputSchema.safeParse({
      name: 'Team Hub',
      url: 'https://hub.example.com',
      roles: ['implementer'],
      authMode: 'bearer',
      authEnvVar: 'sk-raw-secret-not-allowed',
    });
    assert.equal(badBearer.success, false);

    const goodBearer = FederationPeerInputSchema.safeParse({
      name: 'Team Hub',
      url: 'https://hub.example.com',
      roles: ['implementer'],
      authMode: 'bearer',
      authEnvVar: 'TEAM_HUB_TOKEN',
    });
    assert.equal(goodBearer.success, true);
  });

  it('probes Agent Card and delegates A2A tasks/send against a loopback peer, with local fallback on failure', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/.well-known/agent-card.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'Remote Loopback Hub',
            skills: [{ id: 'scout' }, { id: 'implementer' }],
          }),
        );
        return;
      }
      if (req.url === '/a2a' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: '1',
            result: {
              id: 'remote-task-42',
              artifacts: [{ parts: [{ type: 'text', text: 'Odpověď ze vzdáleného A2A hubu' }] }],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;

    const peer: FederationPeerRecord = {
      id: 'peer-loopback',
      name: 'Loopback Peer',
      url: `http://127.0.0.1:${port}`,
      roles: ['scout'],
      authMode: 'none',
      authEnvVar: null,
      enabled: true,
      timeoutMs: 4000,
      lastHealthStatus: 'unknown',
      lastLatencyMs: null,
      lastAgentCardName: null,
      lastCheckedAt: null,
      lastError: null,
      updatedAt: new Date().toISOString(),
    };

    try {
      const health = await probeFederationPeer(peer);
      assert.equal(health.status, 'healthy');
      assert.equal(health.agentCardName, 'Remote Loopback Hub');
      assert.equal(health.skillsCount, 2);

      const delegated = await dispatchToFederationPeer(peer, {
        role: 'scout',
        prompt: 'Zkontroluj vzdálený uzel',
        contextId: 'ctx-fed-1',
      });
      assert.equal(delegated.ok, true);
      assert.equal(delegated.delegatedTo, 'remote-peer');
      assert.equal(delegated.remoteTaskId, 'remote-task-42');
      assert.match(delegated.outputText, /vzdáleného A2A hubu/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Now server is closed -> verify clean local fallback
    const fallbackRes = await dispatchToFederationPeer(
      peer,
      { role: 'scout', prompt: 'Záloha', contextId: 'ctx-fed-2' },
      {
        localFallback: async () => ({ ok: true, text: 'Vyřešeno lokálně v záloze' }),
      },
    );
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.delegatedTo, 'local-fallback');
    assert.match(fallbackRes.outputText, /lokálně/);
  });
});

describe('Council of 7 & Complete 30/30 Roadmap', () => {
  it('marks all 30 roadmap ideas (S + M + L) as implemented and defines all 7 Council members', () => {
    assert.equal(ROADMAP_IDEAS.length, 30);
    assert.equal(ROADMAP_IDEAS.filter((i) => i.implemented).length, 30);
    assert.equal(COUNCIL_7_AGENTS.length, 7);
    assert.equal(COUNCIL_7_GROUP_L_DECISIONS.length, 3);
    assert.equal(COUNCIL_7_GROUP_L_STORIES.length, 3);
  });
});
