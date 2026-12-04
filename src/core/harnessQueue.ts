import type {
  ExecutionOrigin,
  HarnessId,
  HarnessQueueConfig,
  HarnessQueueEntryInfo,
  HarnessQueueLaneSnapshot,
} from './types';

export const DEFAULT_HARNESS_QUEUE_CONFIG: Required<HarnessQueueConfig> = {
  maxQueueDepth: 16,
  maxQueueWaitMs: 120_000,
};

export interface HarnessQueueAcquireOptions {
  harness: HarnessId;
  agentId: string;
  contextId: string;
  origin: ExecutionOrigin;
  maxConcurrent: number;
  minIntervalMs: number;
  maxQueueDepth?: number;
  maxQueueWaitMs?: number;
  signal?: AbortSignal;
  onQueued?: (info: {
    harness: HarnessId;
    agentId: string;
    position: number;
    activeCount: number;
    estimatedWaitMs: number;
  }) => void;
}

export type HarnessQueueAcquireResult =
  | {
      acquired: true;
      waitedMs: number;
      wasQueued: boolean;
      release: (applyPacing?: boolean) => void;
    }
  | {
      acquired: false;
      reason: 'aborted' | 'queue_full' | 'queue_timeout';
      waitedMs: number;
      message: string;
    };

interface ActiveSlot {
  id: number;
  agentId: string;
  contextId: string;
  origin: ExecutionOrigin;
  startedAt: string;
}

interface QueuedWaiter {
  id: number;
  agentId: string;
  contextId: string;
  origin: ExecutionOrigin;
  maxConcurrent: number;
  minIntervalMs: number;
  enqueuedAtMs: number;
  enqueuedAtIso: string;
  signal?: AbortSignal;
  onAbort?: () => void;
  timeoutTimer?: NodeJS.Timeout;
  resolve: (result: HarnessQueueAcquireResult) => void;
}

interface QueueLane {
  harness: HarnessId;
  active: ActiveSlot[];
  waiters: QueuedWaiter[];
  maxConcurrent: number;
  minIntervalMs: number;
  lastCompletedAtMs: number | null;
  pacingTimer: NodeJS.Timeout | null;
  totalCompleted: number;
  totalQueued: number;
  totalTimedOut: number;
  totalAborted: number;
}

/**
 * Per-vendor-harness FIFO serializing & pacing queue.
 *
 * Allows multiple concurrent user sessions (and cross-harness council/race/DAG tasks)
 * to run distinct vendor harnesses in parallel while cleanly queuing concurrent calls
 * targeting the SAME vendor harness instead of killing or rejecting them.
 */
export class HarnessQueueManager {
  #lanes = new Map<HarnessId, QueueLane>();
  #nextId = 1;

  #getOrCreateLane(harness: HarnessId, maxConcurrent: number, minIntervalMs: number): QueueLane {
    let lane = this.#lanes.get(harness);
    if (!lane) {
      lane = {
        harness,
        active: [],
        waiters: [],
        maxConcurrent: Math.max(1, maxConcurrent),
        minIntervalMs: Math.max(0, minIntervalMs),
        lastCompletedAtMs: null,
        pacingTimer: null,
        totalCompleted: 0,
        totalQueued: 0,
        totalTimedOut: 0,
        totalAborted: 0,
      };
      this.#lanes.set(harness, lane);
    } else {
      lane.maxConcurrent = Math.max(1, maxConcurrent);
      lane.minIntervalMs = Math.max(0, minIntervalMs);
    }
    return lane;
  }

  #remainingPacingMs(lane: QueueLane, minIntervalMs: number, now: number): number {
    if (minIntervalMs <= 0 || lane.lastCompletedAtMs === null) return 0;
    const elapsed = now - lane.lastCompletedAtMs;
    return elapsed >= minIntervalMs ? 0 : minIntervalMs - elapsed;
  }

  #clearWaiterHooks(waiter: QueuedWaiter): void {
    if (waiter.timeoutTimer) {
      clearTimeout(waiter.timeoutTimer);
      waiter.timeoutTimer = undefined;
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.onAbort = undefined;
    }
  }

  #grantSlot(
    lane: QueueLane,
    entry: { id: number; agentId: string; contextId: string; origin: ExecutionOrigin },
    waitedMs: number,
    wasQueued: boolean,
  ): HarnessQueueAcquireResult {
    const slot: ActiveSlot = {
      id: entry.id,
      agentId: entry.agentId,
      contextId: entry.contextId,
      origin: entry.origin,
      startedAt: new Date().toISOString(),
    };
    lane.active.push(slot);

    let released = false;
    const release = (applyPacing = true) => {
      if (released) return;
      released = true;
      const idx = lane.active.findIndex((s) => s.id === slot.id);
      if (idx >= 0) lane.active.splice(idx, 1);
      if (applyPacing) {
        lane.lastCompletedAtMs = Date.now();
      }
      lane.totalCompleted += 1;
      this.#drainLane(lane);
    };

    return {
      acquired: true,
      waitedMs,
      wasQueued,
      release,
    };
  }

  #drainLane(lane: QueueLane): void {
    if (lane.pacingTimer) {
      clearTimeout(lane.pacingTimer);
      lane.pacingTimer = null;
    }

    while (lane.waiters.length > 0) {
      const next = lane.waiters[0];
      const maxConc = Math.max(1, next.maxConcurrent);
      if (lane.active.length >= maxConc) {
        return;
      }

      const now = Date.now();
      const pacingWaitMs = this.#remainingPacingMs(lane, next.minIntervalMs, now);
      if (pacingWaitMs > 0) {
        // Keep timer ref'd while an active caller is awaiting pacing so Node event loop stays alive.
        lane.pacingTimer = setTimeout(() => {
          lane.pacingTimer = null;
          this.#drainLane(lane);
        }, pacingWaitMs);
        return;
      }

      lane.waiters.shift();
      this.#clearWaiterHooks(next);
      const waitedMs = Math.max(0, Date.now() - next.enqueuedAtMs);
      next.resolve(
        this.#grantSlot(
          lane,
          {
            id: next.id,
            agentId: next.agentId,
            contextId: next.contextId,
            origin: next.origin,
          },
          waitedMs,
          true,
        ),
      );
    }
  }

  async acquire(opts: HarnessQueueAcquireOptions): Promise<HarnessQueueAcquireResult> {
    if (opts.signal?.aborted) {
      return {
        acquired: false,
        reason: 'aborted',
        waitedMs: 0,
        message: `Požadavek pro "${opts.agentId}" (${opts.harness}) byl zrušen před zařazením do fronty.`,
      };
    }

    const maxConcurrent = Math.max(1, opts.maxConcurrent);
    const minIntervalMs = Math.max(0, opts.minIntervalMs);
    const maxQueueDepth = Math.max(1, opts.maxQueueDepth ?? DEFAULT_HARNESS_QUEUE_CONFIG.maxQueueDepth);
    const maxQueueWaitMs = Math.max(
      100,
      opts.maxQueueWaitMs ?? DEFAULT_HARNESS_QUEUE_CONFIG.maxQueueWaitMs,
    );

    const lane = this.#getOrCreateLane(opts.harness, maxConcurrent, minIntervalMs);
    const now = Date.now();
    const pacingWaitMs = this.#remainingPacingMs(lane, minIntervalMs, now);
    const entryId = this.#nextId++;

    // Fast path: slot free, nobody waiting ahead, and pacing interval satisfied
    if (lane.waiters.length === 0 && lane.active.length < maxConcurrent && pacingWaitMs === 0) {
      return this.#grantSlot(
        lane,
        {
          id: entryId,
          agentId: opts.agentId,
          contextId: opts.contextId,
          origin: opts.origin,
        },
        0,
        false,
      );
    }

    if (lane.waiters.length >= maxQueueDepth) {
      return {
        acquired: false,
        reason: 'queue_full',
        waitedMs: 0,
        message: `Fronta harnessu "${opts.harness}" je plná (${lane.waiters.length}/${maxQueueDepth}) — přepínám na další dostupný harness.`,
      };
    }

    const position = lane.waiters.length + 1;
    const estimatedWaitMs = Math.max(
      pacingWaitMs,
      lane.active.length > 0 ? Math.max(minIntervalMs, 1500) * position : pacingWaitMs,
    );
    lane.totalQueued += 1;

    opts.onQueued?.({
      harness: opts.harness,
      agentId: opts.agentId,
      position,
      activeCount: lane.active.length,
      estimatedWaitMs,
    });

    return new Promise<HarnessQueueAcquireResult>((resolvePromise) => {
      const waiter: QueuedWaiter = {
        id: entryId,
        agentId: opts.agentId,
        contextId: opts.contextId,
        origin: opts.origin,
        maxConcurrent,
        minIntervalMs,
        enqueuedAtMs: now,
        enqueuedAtIso: new Date(now).toISOString(),
        signal: opts.signal,
        resolve: resolvePromise,
      };

      const removeWaiter = (): boolean => {
        const idx = lane.waiters.findIndex((w) => w.id === waiter.id);
        if (idx === -1) return false;
        lane.waiters.splice(idx, 1);
        this.#clearWaiterHooks(waiter);
        return true;
      };

      waiter.onAbort = () => {
        if (!removeWaiter()) return;
        lane.totalAborted += 1;
        resolvePromise({
          acquired: false,
          reason: 'aborted',
          waitedMs: Math.max(0, Date.now() - waiter.enqueuedAtMs),
          message: `Požadavek pro "${opts.agentId}" (${opts.harness}) byl zrušen během čekání ve frontě.`,
        });
        this.#drainLane(lane);
      };
      opts.signal?.addEventListener('abort', waiter.onAbort, { once: true });

      waiter.timeoutTimer = setTimeout(() => {
        if (!removeWaiter()) return;
        lane.totalTimedOut += 1;
        resolvePromise({
          acquired: false,
          reason: 'queue_timeout',
          waitedMs: Math.max(0, Date.now() - waiter.enqueuedAtMs),
          message: `Vypršel limit čekání ve frontě harnessu "${opts.harness}" (${Math.round(maxQueueWaitMs / 1000)}s) — přepínám na fallback.`,
        });
        this.#drainLane(lane);
      }, maxQueueWaitMs);

      lane.waiters.push(waiter);
      this.#drainLane(lane);
    });
  }

  getActiveCount(harness: HarnessId): number {
    return this.#lanes.get(harness)?.active.length ?? 0;
  }

  getQueuedCount(harness: HarnessId): number {
    return this.#lanes.get(harness)?.waiters.length ?? 0;
  }

  getSnapshot(): HarnessQueueLaneSnapshot[] {
    const out: HarnessQueueLaneSnapshot[] = [];
    for (const lane of this.#lanes.values()) {
      const activeEntries: HarnessQueueEntryInfo[] = lane.active.map((a) => ({
        agentId: a.agentId,
        contextId: a.contextId,
        origin: a.origin,
        since: a.startedAt,
      }));
      const queuedEntries: HarnessQueueEntryInfo[] = lane.waiters.map((w) => ({
        agentId: w.agentId,
        contextId: w.contextId,
        origin: w.origin,
        since: w.enqueuedAtIso,
      }));
      out.push({
        harness: lane.harness,
        activeCount: lane.active.length,
        maxConcurrent: lane.maxConcurrent,
        queuedCount: lane.waiters.length,
        minIntervalMs: lane.minIntervalMs,
        totalCompleted: lane.totalCompleted,
        totalQueued: lane.totalQueued,
        totalTimedOut: lane.totalTimedOut,
        totalAborted: lane.totalAborted,
        lastCompletedAt: lane.lastCompletedAtMs ? new Date(lane.lastCompletedAtMs).toISOString() : null,
        activeEntries,
        queuedEntries,
      });
    }
    return out.sort((a, b) => a.harness.localeCompare(b.harness));
  }

  reset(): void {
    for (const lane of this.#lanes.values()) {
      if (lane.pacingTimer) {
        clearTimeout(lane.pacingTimer);
        lane.pacingTimer = null;
      }
      for (const w of lane.waiters) {
        this.#clearWaiterHooks(w);
        w.resolve({
          acquired: false,
          reason: 'aborted',
          waitedMs: Math.max(0, Date.now() - w.enqueuedAtMs),
          message: 'Fronta harnessu byla resetována.',
        });
      }
      lane.waiters.length = 0;
      lane.active.length = 0;
    }
    this.#lanes.clear();
  }
}
