import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HarnessQueueManager } from './harnessQueue';

describe('HarnessQueueManager — Per-Vendor FIFO Queue for Multi-Session Coordination', () => {
	it('serializes concurrent sessions targeting the SAME vendor harness in FIFO order without killing them', async () => {
		const q = new HarnessQueueManager();
		const order: string[] = [];
		const queuedEvents: Array<{ agentId: string; position: number }> = [];

		const slot1 = await q.acquire({
			harness: 'claude-code',
			agentId: 'claude-sub',
			contextId: 'session-A',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 0,
		});
		assert.equal(slot1.acquired, true);
		assert.equal(slot1.wasQueued, false);
		order.push('start:A');

		// Two additional sessions request the SAME vendor harness while session-A is active
		const p2 = q
			.acquire({
				harness: 'claude-code',
				agentId: 'claude-sub',
				contextId: 'session-B',
				origin: 'interactive',
				maxConcurrent: 1,
				minIntervalMs: 0,
				onQueued: (info) => queuedEvents.push({ agentId: info.agentId, position: info.position }),
			})
			.then((res) => {
				assert.equal(res.acquired, true);
				assert.equal(res.wasQueued, true);
				order.push('start:B');
				res.release();
				order.push('end:B');
			});

		const p3 = q
			.acquire({
				harness: 'claude-code',
				agentId: 'claude-sub',
				contextId: 'session-C',
				origin: 'council-member',
				maxConcurrent: 1,
				minIntervalMs: 0,
				onQueued: (info) => queuedEvents.push({ agentId: info.agentId, position: info.position }),
			})
			.then((res) => {
				assert.equal(res.acquired, true);
				assert.equal(res.wasQueued, true);
				order.push('start:C');
				res.release();
				order.push('end:C');
			});

		const [lane] = q.getSnapshot();
		assert.equal(lane?.activeCount, 1);
		assert.equal(lane?.queuedCount, 2);
		assert.deepEqual(queuedEvents, [
			{ agentId: 'claude-sub', position: 1 },
			{ agentId: 'claude-sub', position: 2 },
		]);

		// Release session-A -> B and C drain cleanly in strict FIFO order
		order.push('end:A');
		slot1.release();
		await Promise.all([p2, p3]);

		assert.deepEqual(order, ['start:A', 'end:A', 'start:B', 'end:B', 'start:C', 'end:C']);
		const snap = q.getSnapshot().find((l) => l.harness === 'claude-code');
		assert.ok(snap);
		assert.equal(snap.activeCount, 0);
		assert.equal(snap.queuedCount, 0);
		assert.equal(snap.totalCompleted, 3);
		assert.equal(snap.totalQueued, 2);
	});

	it('runs distinct vendor harnesses simultaneously in parallel without blocking each other', async () => {
		const q = new HarnessQueueManager();

		const [claude, agy, opencode, copilot] = await Promise.all([
			q.acquire({
				harness: 'claude-code',
				agentId: 'claude-sub',
				contextId: 'council-1',
				origin: 'council-member',
				maxConcurrent: 1,
				minIntervalMs: 50,
			}),
			q.acquire({
				harness: 'antigravity',
				agentId: 'antigravity',
				contextId: 'council-1',
				origin: 'council-member',
				maxConcurrent: 1,
				minIntervalMs: 50,
			}),
			q.acquire({
				harness: 'opencode',
				agentId: 'opencode-go',
				contextId: 'council-1',
				origin: 'council-member',
				maxConcurrent: 1,
				minIntervalMs: 50,
			}),
			q.acquire({
				harness: 'copilot',
				agentId: 'copilot',
				contextId: 'session-2',
				origin: 'interactive',
				maxConcurrent: 1,
				minIntervalMs: 50,
			}),
		]);

		assert.equal(claude.acquired && !claude.wasQueued, true);
		assert.equal(agy.acquired && !agy.wasQueued, true);
		assert.equal(opencode.acquired && !opencode.wasQueued, true);
		assert.equal(copilot.acquired && !copilot.wasQueued, true);
		assert.equal(q.getSnapshot().length, 4);

		if (claude.acquired) claude.release();
		if (agy.acquired) agy.release();
		if (opencode.acquired) opencode.release();
		if (copilot.acquired) copilot.release();
		q.reset();
	});

	it('enforces human-paced minIntervalMs delay between consecutive same-harness turns', async () => {
		const q = new HarnessQueueManager();

		const first = await q.acquire({
			harness: 'antigravity',
			agentId: 'antigravity',
			contextId: 's1',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 60,
		});
		assert.equal(first.acquired, true);
		const releasedAt = Date.now();
		first.release();

		const second = await q.acquire({
			harness: 'antigravity',
			agentId: 'antigravity',
			contextId: 's2',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 60,
		});
		assert.equal(second.acquired, true);
		const elapsed = Date.now() - releasedAt;
		assert.ok(elapsed >= 45, `Expected at least ~60ms pacing interval, got ${elapsed}ms`);
		second.release();
		q.reset();
	});

	it('removes aborted waiters immediately without consuming a slot or blocking subsequent sessions', async () => {
		const q = new HarnessQueueManager();

		const active = await q.acquire({
			harness: 'opencode',
			agentId: 'opencode-go',
			contextId: 's1',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 0,
		});
		assert.equal(active.acquired, true);

		const abortCtrl = new AbortController();
		const abortedPromise = q.acquire({
			harness: 'opencode',
			agentId: 'opencode-go',
			contextId: 's2-race-loser',
			origin: 'race',
			maxConcurrent: 1,
			minIntervalMs: 0,
			signal: abortCtrl.signal,
		});

		const survivingPromise = q.acquire({
			harness: 'opencode',
			agentId: 'opencode-go',
			contextId: 's3-survivor',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 0,
		});

		abortCtrl.abort();
		const abortedRes = await abortedPromise;
		assert.equal(abortedRes.acquired, false);
		if (!abortedRes.acquired) assert.equal(abortedRes.reason, 'aborted');

		active.release();
		const survivorRes = await survivingPromise;
		assert.equal(survivorRes.acquired, true);
		if (survivorRes.acquired) survivorRes.release();

		const snap = q.getSnapshot().find((l) => l.harness === 'opencode');
		assert.equal(snap?.totalAborted, 1);
		assert.equal(snap?.totalCompleted, 2);
		q.reset();
	});

	it('rejects cleanly on queue_full and queue_timeout boundaries', async () => {
		const q = new HarnessQueueManager();

		const active = await q.acquire({
			harness: 'copilot',
			agentId: 'copilot',
			contextId: 's1',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 0,
			maxQueueDepth: 1,
			maxQueueWaitMs: 120,
		});
		assert.equal(active.acquired, true);

		const queuedWaiter = q.acquire({
			harness: 'copilot',
			agentId: 'copilot',
			contextId: 's2',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 0,
			maxQueueDepth: 1,
			maxQueueWaitMs: 120,
		});

		const overflow = await q.acquire({
			harness: 'copilot',
			agentId: 'copilot',
			contextId: 's3',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 0,
			maxQueueDepth: 1,
			maxQueueWaitMs: 120,
		});
		assert.equal(overflow.acquired, false);
		if (!overflow.acquired) assert.equal(overflow.reason, 'queue_full');

		const timedOut = await queuedWaiter;
		assert.equal(timedOut.acquired, false);
		if (!timedOut.acquired) assert.equal(timedOut.reason, 'queue_timeout');

		active.release();
		q.reset();
	});

	it('estimates queue wait from active holder deadlines, not a pacing fiction', async () => {
		const q = new HarnessQueueManager();
		let observedEta: number | undefined;

		const holder = await q.acquire({
			harness: 'claude-code',
			agentId: 'claude-sub',
			contextId: 'holder',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 0,
			holderTimeoutMs: 60_000,
		});
		assert.equal(holder.acquired, true);

		const waiterPromise = q.acquire({
			harness: 'claude-code',
			agentId: 'claude-sub',
			contextId: 'waiter',
			origin: 'interactive',
			maxConcurrent: 1,
			minIntervalMs: 0,
			holderTimeoutMs: 60_000,
			maxQueueWaitMs: 5_000,
			onQueued: (info) => {
				observedEta = info.estimatedWaitMs;
			},
		});

		// Deadline-aware ETA ≈ remaining holder runtime (~60s), not max(minInterval,1500)*position.
		assert.ok(observedEta !== undefined, 'waiter must report an ETA');
		assert.ok(
			observedEta >= 55_000,
			`estimatedWaitMs should reflect holder deadline, got ${observedEta}`,
		);

		holder.release();
		const waiter = await waiterPromise;
		assert.equal(waiter.acquired, true);
		if (waiter.acquired) waiter.release();
		q.reset();
	});
});
