import assert from 'node:assert/strict';
import test from 'node:test';
import { HubStore } from './store';

test('HubStore circuit breaker opens on threshold and resets cleanly', () => {
  const s = new HubStore(':memory:');
  try {
    assert.equal(s.checkBreaker('claude-sub').status, 'closed');

    // First failure does not trip threshold=2
    const r1 = s.recordFailure('claude-sub', 'temporary error', {
      failureThreshold: 2,
      baseCooldownMs: 60_000,
      maxCooldownMs: 600_000,
    });
    assert.equal(r1.tripped, false);
    assert.equal(s.checkBreaker('claude-sub').allowed, true);

    // Second failure trips circuit to OPEN
    const r2 = s.recordFailure('claude-sub', '429 rate limit', {
      failureThreshold: 2,
      baseCooldownMs: 60_000,
      maxCooldownMs: 600_000,
    });
    assert.equal(r2.tripped, true);
    const br = s.checkBreaker('claude-sub');
    assert.equal(br.allowed, false);
    assert.equal(br.status, 'open');
    assert.ok((br.remainingSec ?? 0) > 0);

    // Reset restores CLOSED
    s.resetBreaker('claude-sub');
    assert.equal(s.checkBreaker('claude-sub').allowed, true);
    assert.equal(s.checkBreaker('claude-sub').status, 'closed');
  } finally {
    s.close();
  }
});

test('HubStore rolling quota accounting enforces maxCalls inside window', () => {
  const s = new HubStore(':memory:');
  try {
    const cfg = { maxCalls: 2, windowMinutes: 60 };
    assert.equal(s.checkQuota('opencode-go', cfg).allowed, true);

    s.recordTelemetry({ agentId: 'opencode-go', status: 'ok', durationMs: 250 });
    s.recordTelemetry({ agentId: 'opencode-go', status: 'error', durationMs: 120 });
    // Errors do not consume successful quota calls
    assert.equal(s.checkQuota('opencode-go', cfg).used, 1);
    assert.equal(s.checkQuota('opencode-go', cfg).allowed, true);

    s.recordTelemetry({ agentId: 'opencode-go', status: 'ok', durationMs: 300 });
    const q = s.checkQuota('opencode-go', cfg);
    assert.equal(q.used, 2);
    assert.equal(q.allowed, false);
  } finally {
    s.close();
  }
});

test('HubStore unified memory, unified event log, and cross-harness handoff capsule work end-to-end', () => {
  const s = new HubStore(':memory:');
  try {
    const received: string[] = [];
    const unsub = s.onEvent((e) => received.push(e.eventType));

    const mem = s.addMemory({
      scope: 'project',
      kind: 'decision',
      contextId: 'ctx-1',
      sourceHarness: 'claude-code',
      title: 'Použít SolidJS 2.x',
      content: 'Žádný React, jemnozrnná reaktivita.',
      tags: ['ui', 'solidjs'],
      pinned: true,
    });

    assert.ok(mem.id.startsWith('mem_'));
    assert.ok(received.includes('memory.write'));

    s.appendUnifiedTurn('ctx-1', {
      role: 'user',
      content: 'Implementuj MCP App panel',
      harness: 'claude-code',
    });

    const capsule = s.createHandoffCapsule({
      contextId: 'ctx-1',
      fromHarness: 'claude-code',
      toHarness: 'opencode',
      reason: 'Dosažen 5h limit Claude Code',
    });

    assert.equal(capsule.fromHarness, 'claude-code');
    assert.equal(capsule.toHarness, 'opencode');
    assert.equal(capsule.memoryCount, 1);
    assert.equal(capsule.recentTurns, 1);
    assert.ok(capsule.promptEnvelope.includes('Použít SolidJS 2.x'));
    assert.ok(received.includes('harness.handoff'));

    const events = s.queryEvents({ contextId: 'ctx-1' });
    assert.ok(events.length >= 2);

    unsub();
  } finally {
    s.close();
  }
});
