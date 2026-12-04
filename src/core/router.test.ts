import assert from 'node:assert/strict';
import test from 'node:test';
import { runRole, runTaskWithIsolation } from './runner';
import { HubStore, loadConfig } from './store';

test('Fallback strategy automatically fails over on simulated quota limit and emits handoff capsule', async () => {
  const s = new HubStore(':memory:');
  try {
    const cfg = loadConfig();
    const res = await runTaskWithIsolation(
      cfg,
      {
        role: 'architect',
        prompt: 'Navrhni sdílenou vrstvu paměti',
        contextId: 'ctx-fallback-test',
        sourceHarness: 'claude-code',
        simulateLimitAgents: ['claude-sub', 'antigravity', 'opencode-go', 'pi-agent', 'github-copilot', 'local-llm'],
      },
      {},
      s,
    );

    assert.equal(res.ok, true);
    assert.equal(res.handledBy, 'local-simulator');
    assert.equal(res.handoffUsed, true);
    assert.ok((res.hops ?? 0) >= 1);

    const handoffs = s.listHandoffs(10);
    assert.ok(handoffs.length >= 1);
    assert.equal(handoffs[0].contextId, 'ctx-fallback-test');

    const events = s.queryEvents({ contextId: 'ctx-fallback-test' });
    assert.ok(events.some((e) => e.eventType === 'quota.exceeded'));
    assert.ok(events.some((e) => e.eventType === 'agent.fallback'));
    assert.ok(events.some((e) => e.eventType === 'task.completed'));
  } finally {
    s.close();
  }
});

test('Coder role with isolation generates unified diff for human-in-the-loop review', async () => {
  const s = new HubStore(':memory:');
  try {
    const cfg = loadConfig();
    const res = await runTaskWithIsolation(
      cfg,
      {
        role: 'coder',
        prompt: 'Přidej kontrolu prahu kvóty',
        contextId: 'ctx-coder-diff',
        sourceHarness: 'opencode',
        isolate: true,
        simulateLimitAgents: ['opencode-go', 'claude-sub', 'antigravity', 'pi-agent', 'github-copilot', 'local-llm'],
      },
      {},
      s,
    );

    assert.equal(res.ok, true);
    assert.ok(res.diff?.includes('diff --git'));
    assert.ok((res.changedFiles?.length ?? 0) >= 1);
  } finally {
    s.close();
  }
});

test('Race and council strategies complete reliably via resilient fallback layer', async () => {
  const s = new HubStore(':memory:');
  try {
    const cfg = loadConfig();
    const scoutRes = await runRole(
      cfg,
      {
        role: 'scout',
        prompt: 'Zkontroluj stav projektu',
        contextId: 'ctx-race-test',
        simulateLimitAgents: ['opencode-go', 'antigravity', 'openrouter-free', 'local-llm', 'pi-agent'],
      },
      {},
      s,
    );
    assert.equal(scoutRes.ok, true);

    const councilRes = await runRole(
      cfg,
      {
        role: 'council',
        prompt: 'Zhodnoť bezpečnost sandboxu',
        contextId: 'ctx-council-test',
        simulateLimitAgents: ['opencode-go', 'pi-agent', 'claude-sub', 'antigravity', 'github-copilot', 'local-llm'],
      },
      {},
      s,
    );
    assert.equal(councilRes.ok, true);
    assert.ok(councilRes.text.includes('Syntéza Rady agentů'));
  } finally {
    s.close();
  }
});
