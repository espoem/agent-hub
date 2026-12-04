import assert from 'node:assert/strict';
import test from 'node:test';
import { runRole, runTaskWithIsolation } from './runner';
import { HubStore, loadConfig } from './store';
import type { HubConfig } from './types';

/**
 * Clones production config with explicit `local-simulator` test fallback tails and no network/local-llm
 * backends in role chains so router tests never invoke live CLIs or external/local HTTP servers.
 */
function loadSimulatorFallbackConfig(): HubConfig {
  const cfg = structuredClone(loadConfig());
  cfg.roleProfiles.architect = {
    ...cfg.roleProfiles.architect,
    backends: ['antigravity', 'claude-sub', 'pi', 'opencode-go', 'copilot', 'local-simulator'],
  };
  cfg.roleProfiles.implementer = {
    ...cfg.roleProfiles.implementer,
    backends: ['claude-sub', 'antigravity', 'opencode-go', 'pi', 'copilot', 'local-simulator'],
  };
  cfg.roleProfiles.scout = {
    ...cfg.roleProfiles.scout,
    backends: ['claude-sub', 'opencode-go', 'antigravity', 'local-simulator'],
  };
  cfg.roleProfiles.reviewer = {
    ...cfg.roleProfiles.reviewer,
    members: ['antigravity', 'claude-sub', 'opencode-go', 'copilot'],
    synthesizer: ['copilot', 'antigravity', 'claude-sub', 'opencode-go', 'local-simulator'],
  };
  return cfg;
}

test('Fallback strategy automatically fails over on simulated quota limit and emits handoff capsule', async () => {
  const s = new HubStore(':memory:');
  try {
    const cfg = loadSimulatorFallbackConfig();
    const res = await runTaskWithIsolation(
      cfg,
      {
        role: 'architect',
        prompt: 'Navrhni sdílenou vrstvu paměti',
        contextId: 'ctx-fallback-test',
        sourceHarness: 'claude-code',
        simulateLimitAgents: ['antigravity', 'claude-sub', 'pi', 'opencode-go', 'copilot'],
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

test('Implementer role with isolation generates unified diff for human-in-the-loop review', async () => {
  const s = new HubStore(':memory:');
  try {
    const cfg = loadSimulatorFallbackConfig();
    const res = await runTaskWithIsolation(
      cfg,
      {
        role: 'implementer',
        prompt: 'Přidej kontrolu prahu kvóty',
        contextId: 'ctx-implementer-diff',
        sourceHarness: 'opencode',
        isolate: true,
        simulateLimitAgents: ['claude-sub', 'antigravity', 'opencode-go', 'pi', 'copilot'],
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
    const cfg = loadSimulatorFallbackConfig();
    const scoutRes = await runRole(
      cfg,
      {
        role: 'scout',
        prompt: 'Zkontroluj stav projektu',
        contextId: 'ctx-race-test',
        simulateLimitAgents: ['claude-sub', 'opencode-go', 'antigravity'],
      },
      {},
      s,
    );
    assert.equal(scoutRes.ok, true);

    const councilRes = await runRole(
      cfg,
      {
        role: 'reviewer',
        prompt: 'Zhodnoť bezpečnost sandboxu',
        contextId: 'ctx-council-test',
        simulateLimitAgents: ['antigravity', 'claude-sub', 'opencode-go', 'copilot'],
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
