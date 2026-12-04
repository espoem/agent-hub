import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSelectivePatch,
  detectWorktreeConflicts,
  normalizeChangedFilePath,
  parseUnifiedDiffHunks,
} from './patchReview';
import { discoverPlugins } from './plugins';
import {
  computeLocalEmbedding,
  cosineSimilarity,
  DEFAULT_ROUTING_POLICIES,
  defaultNetworkPolicyForRole,
  evaluateRoutingPolicy,
  rankAgentsAdaptive,
} from './policies';
import { runShadowBenchmark, runTaskWithIsolation } from './runner';
import { buildBwrapArgs, buildSeatbeltNetworkRules, runVerificationGate } from './sandbox';
import { buildGitHookScript, CronScheduler, validateCronExpression } from './scheduler';
import { HubStore, loadConfig } from './store';
import type { QuotaCheck, RoutingPolicyRule, TaskRecord } from './types';
import {
  createAgentHubMcpServer,
  getMcpSubscriptionSnapshot,
  mapEventTypeToResourceUris,
} from '../transports/mcpServer';

const SAMPLE_MULTI_HUNK_DIFF = [
  'diff --git a/src/example.ts b/src/example.ts',
  '--- a/src/example.ts',
  '+++ b/src/example.ts',
  '@@ -1,3 +1,4 @@',
  ' export function alpha() {',
  '-  return 1;',
  '+  return 2;',
  '+  // hunk-zero',
  ' }',
  '@@ -20,3 +21,4 @@',
  ' export function beta() {',
  '-  return 10;',
  '+  return 20;',
  '+  // hunk-one',
  ' }',
].join('\n');

test('IDEA-02: Immutable Checkpoints & Replay preserve snapshot and restore deleted memories', () => {
  const s = new HubStore(':memory:');
  try {
    const m1 = s.addMemory({
      scope: 'session',
      kind: 'decision',
      contextId: 'ctx-cp-1',
      sourceHarness: 'claude-code',
      title: 'Checkpoint invariant',
      content: 'Neměnný snímek kontextu přežije smazání i přechod na OpenCode.',
      tags: ['checkpoint'],
    });
    const cp = s.createCheckpoint({
      contextId: 'ctx-cp-1',
      sourceHarness: 'claude-code',
      note: 'Před migrací na OpenCode',
    });

    assert.equal(cp.memoryCount, 1);
    assert.ok(cp.eventCursorId >= 1);

    // Delete original memory, append a newer event, then replay into opencode
    assert.equal(s.deleteMemory(m1.id), true);
    s.appendEvent({
      contextId: 'ctx-cp-1',
      harness: 'claude-code',
      eventType: 'task.note',
      severity: 'info',
      message: 'Událost po vytvoření checkpointu',
    });

    const replay = s.replayCheckpoint(cp.id, 'opencode');
    assert.equal(replay.restoredMemories, 1);
    assert.equal(replay.skippedMemories, 0);
    assert.ok(replay.eventsSinceCursor >= 1);
    assert.ok(replay.replayEnvelope.includes('AGENT HUB CHECKPOINT REPLAY'));

    // Replaying a second time deduplicates (idempotent, zero duplicate inflation)
    const replay2 = s.replayCheckpoint(cp.id, 'pi');
    assert.equal(replay2.restoredMemories, 0);
    assert.equal(replay2.skippedMemories, 1);

    // Original checkpoint snapshot remains immutable
    const fetched = s.getCheckpoint(cp.id);
    assert.equal(fetched?.sourceHarness, 'claude-code');
    assert.equal(fetched?.memoryCount, 1);
  } finally {
    s.close();
  }
});

test('IDEA-03: Hybrid FTS5 BM25 + Local Vector Search ranks relevant entries and sanitizes FTS5 syntax', () => {
  const s = new HubStore(':memory:');
  try {
    s.addMemory({
      scope: 'project',
      kind: 'decision',
      sourceHarness: 'claude-code',
      title: 'Karanténa sítě v OS sandboxu',
      content: 'Seatbelt a bubblewrap blokují odchozí síť pro read-only role.',
      tags: ['sandbox', 'security'],
    });
    s.addMemory({
      scope: 'project',
      kind: 'fact',
      sourceHarness: 'opencode',
      title: 'Barevná paleta UI tlačítek',
      content: 'Používáme Tailwind v4 a čisté typografické škály bez neonových efektů.',
      tags: ['ui', 'css'],
    });

    const hits = s.hybridSearchMemories('sandbox síť karanténa', { limit: 5 });
    const topHit = hits[0];
    assert.ok(topHit);
    assert.equal(topHit.entry.title, 'Karanténa sítě v OS sandboxu');
    assert.ok(topHit.bm25Score > 0);
    assert.ok(topHit.vectorScore > 0);
    assert.ok(topHit.hybridScore > 0);

    // Must not throw on FTS5 metacharacters (quotes, parens, NOT/NEAR operators)
    const safeHits = s.hybridSearchMemories('"sandbox" (OR NOT) * : ^', { limit: 5 });
    assert.ok(Array.isArray(safeHits));

    // Vector similarity sanity check for Czech morphological inflection
    const v1 = computeLocalEmbedding('karanténa sandboxu');
    const v2 = computeLocalEmbedding('karanténu v sandbox');
    const v3 = computeLocalEmbedding('kuchařka na palačinky');
    assert.ok(cosineSimilarity(v1, v2) > cosineSimilarity(v1, v3));
  } finally {
    s.close();
  }
});

test('IDEA-18: Memory Lifecycle detects TTL expiry + missing bound files and revalidates with version bump', () => {
  const s = new HubStore(':memory:');
  try {
    const expMem = s.addMemory({
      scope: 'session',
      kind: 'fact',
      sourceHarness: 'claude-code',
      title: 'Dočasný fakt s krátkým TTL',
      content: 'Platí jen 10 sekund.',
      ttlSeconds: 10,
    });
    const missingFileMem = s.addMemory({
      scope: 'project',
      kind: 'code_pattern',
      sourceHarness: 'opencode',
      title: 'Neexistující navázaný soubor',
      content: 'Vázáno na smazaný soubor.',
      boundFiles: ['src/definitely-does-not-exist-999.ts'],
    });

    const futureMs = Date.now() + 60_000;
    const sweep = s.detectStaleMemories(process.cwd(), futureMs);
    assert.equal(sweep.checked, 2);
    assert.equal(sweep.newlyStale, 2);
    assert.ok(sweep.staleIds.includes(expMem.id));
    assert.ok(sweep.staleIds.includes(missingFileMem.id));

    const revalidated = s.revalidateMemory(expMem.id, {
      content: 'Aktualizovaný a ověřený fakt.',
      ttlSeconds: 3600,
    });
    assert.ok(revalidated !== null);
    assert.equal(revalidated.version, 2);
    assert.equal(revalidated.stale, false);
    assert.equal(revalidated.staleReason, null);
    assert.equal(revalidated.content, 'Aktualizovaný a ověřený fakt.');
  } finally {
    s.close();
  }
});

test('IDEA-22: MCP Resource Subscriptions map events accurately and clean up session state on server.close()', async () => {
  const memUris = mapEventTypeToResourceUris('memory.write');
  assert.ok(memUris.includes('memory://agent-hub/entries'));
  assert.ok(memUris.includes('events://agent-hub/recent'));

  const patchUris = mapEventTypeToResourceUris('patch.approved');
  assert.ok(patchUris.includes('patches://agent-hub/pending'));

  const breakerUris = mapEventTypeToResourceUris('breaker.open');
  assert.ok(breakerUris.includes('breakers://agent-hub/status'));

  const before = getMcpSubscriptionSnapshot().activeSessions;
  const server = createAgentHubMcpServer('http://localhost:3000');
  assert.equal(getMcpSubscriptionSnapshot().activeSessions, before + 1);
  await server.close();
  assert.equal(getMcpSubscriptionSnapshot().activeSessions, before);
});

test('IDEA-07: Routing Policy DSL matches sensitive globs/prompts without mutating input rules', () => {
  const cfg = loadConfig();
  const rules: RoutingPolicyRule[] = DEFAULT_ROUTING_POLICIES.map((r) => ({
    ...r,
    updatedAt: new Date().toISOString(),
  }));

  const secDecision = evaluateRoutingPolicy(rules, cfg, {
    prompt: 'Uprav token verifier v src/core/auth/verifier.ts',
    targetFiles: ['src/core/auth/verifier.ts'],
  });
  assert.equal(secDecision.matchedRuleId, 'policy-auth-security');
  assert.equal(secDecision.effectiveRole, 'reviewer');
  assert.equal(secDecision.isolate, true);
  assert.equal(secDecision.runGate, true);
  assert.equal(secDecision.networkPolicy.mode, 'localhost-only');

  const docsDecision = evaluateRoutingPolicy(rules, cfg, {
    prompt: 'Shrň obsah README.md',
    targetFiles: ['README.md'],
  });
  assert.equal(docsDecision.matchedRuleId, 'policy-readonly-docs');
  assert.equal(docsDecision.effectiveRole, 'scout');
  assert.equal(docsDecision.isolate, false);
  assert.equal(docsDecision.networkPolicy.mode, 'deny-all');
});

test('IDEA-12: Adaptive EWMA ranking favors healthy fast agents, pins local-simulator last, and does not mutate input', () => {
  const now = Date.now();
  const inputOrder = ['claude-sub', 'opencode-go', 'local-simulator'];
  const snapshotCopy = [...inputOrder];

  const samples = [
    // claude-sub failing recently + slow
    { agentId: 'claude-sub', status: 'error', ttftMs: 4200, durationMs: 6000, createdAt: now - 30_000 },
    { agentId: 'claude-sub', status: 'error', ttftMs: 4000, durationMs: 5500, createdAt: now - 15_000 },
    // opencode-go fast & healthy
    { agentId: 'opencode-go', status: 'ok', ttftMs: 180, durationMs: 700, createdAt: now - 20_000 },
    { agentId: 'opencode-go', status: 'ok', ttftMs: 210, durationMs: 750, createdAt: now - 10_000 },
    // local-simulator fast & healthy, yet must remain pinned last
    { agentId: 'local-simulator', status: 'ok', ttftMs: 15, durationMs: 25, createdAt: now - 5_000 },
  ];

  const quotaMap = new Map<string, QuotaCheck>([
    ['claude-sub', { allowed: true, used: 38, max: 40, windowMinutes: 300 }],
    ['opencode-go', { allowed: true, used: 5, max: 60, windowMinutes: 60 }],
    ['local-simulator', { allowed: true, used: 0, max: 0, windowMinutes: 0 }],
  ]);

  const ranked = rankAgentsAdaptive(inputOrder, samples, quotaMap, now);
  assert.deepEqual(inputOrder, snapshotCopy);
  assert.equal(ranked.ordered[0], 'opencode-go');
  assert.equal(ranked.ordered[ranked.ordered.length - 1], 'local-simulator');
});

test('IDEA-09: Verification Gate runs cleanly in virtual mode and attaches gateReport + policyDecision on isolated run', async () => {
  const virtualGate = runVerificationGate('/tmp/virtual-ws', { virtualMode: true });
  assert.equal(virtualGate.passed, true);
  assert.equal(virtualGate.checks.length, 2);
  assert.deepEqual(
    virtualGate.checks.map((c) => c.name),
    ['lint', 'test'],
  );

  const cfg = loadConfig();
  const s = new HubStore(':memory:');
  try {
    const res = await runTaskWithIsolation(
      cfg,
      {
        agent: 'local-simulator',
        role: 'implementer',
        prompt: 'Přidej kontrolu do src/core/store.ts',
        targetFiles: ['src/core/store.ts'],
        contextId: 'ctx-gate-test',
        sourceHarness: 'ui',
        isolate: true,
        runGate: true,
      },
      {},
      s,
    );
    assert.equal(res.ok, true);
    assert.ok(res.policyDecision !== undefined);
    assert.equal(res.policyDecision?.matchedRuleId, 'policy-core-code');
    assert.equal(res.gateReport?.passed, true);
  } finally {
    s.close();
  }
});

test('IDEA-13 & IDEA-15: Hunk-level selective patch builder & zero-shadow-lock worktree conflict detection', () => {
  const parsed = parseUnifiedDiffHunks(SAMPLE_MULTI_HUNK_DIFF);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.hunks.length, 2);
  assert.equal(parsed[0]?.hunks[0]?.id, '0:0');
  assert.equal(parsed[0]?.hunks[1]?.id, '0:1');

  const selective = buildSelectivePatch(SAMPLE_MULTI_HUNK_DIFF, ['0:1']);
  assert.equal(selective.selectedCount, 1);
  assert.equal(selective.totalCount, 2);
  assert.ok(selective.patchText.includes('// hunk-one'));
  assert.ok(!selective.patchText.includes('// hunk-zero'));
  assert.ok(!selective.patchText.startsWith('Index:'));

  assert.throws(() => buildSelectivePatch(SAMPLE_MULTI_HUNK_DIFF, ['9:9']), /Nebyl vybrán/);

  assert.equal(normalizeChangedFilePath('M  src/core/store.ts'), 'src/core/store.ts');
  assert.equal(normalizeChangedFilePath('R  old.ts -> src/core/store.ts'), 'src/core/store.ts');

  const tasks: TaskRecord[] = [
    {
      id: 'task-pending-1',
      contextId: 'ctx-a',
      state: 'input-required',
      role: 'implementer',
      sourceHarness: 'opencode',
      handledBy: 'opencode-go',
      outputText: '',
      diffText: '',
      statusText: '',
      pending: {
        workDir: '/tmp/ws1',
        repoDir: process.cwd(),
        mode: 'virtual',
        isGit: false,
        diff: '',
        changedFiles: ['M src/core/store.ts'],
        req: { prompt: 'x', contextId: 'ctx-a' },
      },
      history: [],
      updatedAt: new Date().toISOString(),
    },
    {
      id: 'task-done-2',
      contextId: 'ctx-b',
      state: 'completed',
      role: 'implementer',
      sourceHarness: 'claude-code',
      handledBy: 'claude-sub',
      outputText: '',
      diffText: '',
      statusText: '',
      pending: {
        workDir: '/tmp/ws2',
        repoDir: process.cwd(),
        mode: 'virtual',
        isGit: false,
        diff: '',
        changedFiles: ['M src/core/store.ts'],
        req: { prompt: 'y', contextId: 'ctx-b' },
      },
      history: [],
      updatedAt: new Date().toISOString(),
    },
  ];

  const conflicts = detectWorktreeConflicts(tasks, ['src/core/store.ts']);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]?.otherTaskId, 'task-pending-1');
  assert.equal(conflicts[0]?.severity, 'high');

  // Excluding self yields 0 conflicts
  assert.equal(detectWorktreeConflicts(tasks, ['src/core/store.ts'], 'task-pending-1').length, 0);
});

test('IDEA-19: OS Sandbox Network Quarantine enforces deny-all, localhost-only, and sanitized allowlist', () => {
  const denyRules = buildSeatbeltNetworkRules({ mode: 'deny-all' });
  assert.deepEqual(denyRules, ['(deny network*)']);

  const localRules = buildSeatbeltNetworkRules({ mode: 'localhost-only' });
  assert.ok(localRules.includes('(deny network*)'));
  assert.ok(localRules.some((r) => r.includes('127.0.0.1')));

  const allowRules = buildSeatbeltNetworkRules({
    mode: 'allowlist',
    allowedHosts: ['registry.npmjs.org', 'bad host; (allow default)'],
  });
  assert.ok(allowRules.some((r) => r.includes('registry.npmjs.org')));
  assert.ok(!allowRules.some((r) => r.includes('bad host')));

  const bwrapDeny = buildBwrapArgs('/tmp/ws', 'node', ['-v'], { mode: 'deny-all' });
  assert.ok(bwrapDeny.includes('--unshare-net'));

  const bwrapLocal = buildBwrapArgs('/tmp/ws', 'node', ['-v'], { mode: 'localhost-only' });
  assert.ok(!bwrapLocal.includes('--unshare-net'));
});

test('IDEA-25: Shadow A/B Benchmark runs two isolated branches in parallel and persists verdict', async () => {
  const cfg = loadConfig();
  const s = new HubStore(':memory:');
  try {
    const res = await runShadowBenchmark(cfg, s, {
      prompt: 'Porovnej implementaci routeru',
      agentA: 'local-simulator',
      agentB: 'local-simulator',
      isolate: true,
    });
    assert.equal(res.branchA.ok, true);
    assert.equal(res.branchB.ok, true);
    assert.equal(res.branchA.gatePassed, true);
    assert.ok(['A', 'B', 'tie'].includes(res.winner));
    assert.equal(s.listBenchmarks(5).length, 1);
    assert.equal(s.listBenchmarks(5)[0]?.id, res.id);
  } finally {
    s.close();
  }
});

test('IDEA-26: Cron Scheduler validates expressions, sanitizes git hooks, and enforces explicit lifecycle', async () => {
  assert.equal(validateCronExpression('*/15 * * * *').valid, true);
  assert.equal(validateCronExpression('invalid cron').valid, false);

  const hook = buildGitHookScript('pre-push', 'job-1; rm -rf /', '/app/src/cli/hub.ts');
  assert.equal(hook.hookFile, '.git/hooks/pre-push');
  assert.ok(!hook.script.includes('rm -rf'));
  assert.ok(hook.script.includes("--run-job 'job-1rm-rf'"));

  const s = new HubStore(':memory:');
  try {
    const job = s.upsertScheduledJob({
      id: 'job-due-test',
      name: 'Due Cron Test',
      triggerType: 'cron',
      cronExpr: '* * * * *',
      role: 'scout',
      prompt: 'Kontrola stavu',
      enabled: true,
    });
    // Force next_run_at into the past so tick() triggers it deterministically
    s.db
      .prepare('UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), job.id);

    const ran: string[] = [];
    const scheduler = new CronScheduler(s, async (j) => {
      ran.push(j.id);
      return { ok: true, text: 'hotovo' };
    });

    assert.equal(scheduler.isRunning, false);
    scheduler.start();
    assert.equal(scheduler.isRunning, true);

    const dueIds = await scheduler.tick(new Date());
    assert.deepEqual(dueIds, ['job-due-test']);
    assert.deepEqual(ran, ['job-due-test']);
    assert.equal(s.getScheduledJob(job.id)?.lastStatus, 'ok');

    scheduler.stop();
    assert.equal(scheduler.isRunning, false);
  } finally {
    s.close();
  }
});

test('IDEA-30: Plugin SDK discovers sample plugin safely and blocks path traversal', () => {
  const snapshot = discoverPlugins('plugins', process.cwd());
  assert.equal(snapshot.errors.length, 0);
  const secPlugin = snapshot.plugins.find((p) => p.id === 'security-reviewer-strategy');
  assert.ok(secPlugin !== undefined);
  assert.equal(secPlugin.kind, 'strategy');

  assert.throws(() => discoverPlugins('../../etc', process.cwd()), /mimo povolený pracovní adresář/);
});

test('defaultNetworkPolicyForRole enforces deny-all on all readOnly roles and localhost-only on implementer/integrator', () => {
  for (const roRole of [
    'dispatcher',
    'scout',
    'researcher',
    'visual',
    'juror',
    'verifier',
    'reviewer',
    'challenger',
    'advisor',
  ]) {
    assert.equal(defaultNetworkPolicyForRole(roRole).mode, 'deny-all', `Expected deny-all for ${roRole}`);
  }
  assert.equal(defaultNetworkPolicyForRole('custom-ro', { readOnly: true }).mode, 'deny-all');
  assert.equal(defaultNetworkPolicyForRole('implementer').mode, 'localhost-only');
  assert.equal(defaultNetworkPolicyForRole('integrator').mode, 'localhost-only');
});
