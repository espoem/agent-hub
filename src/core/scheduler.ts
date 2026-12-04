import { CronExpressionParser } from 'cron-parser';
import { toErrorMessage } from './errors';
import type { ScheduledJobRecord } from './types';

export function computeNextCronRun(cronExpr: string, fromDate: Date = new Date()): string {
  const interval = CronExpressionParser.parse(cronExpr, { currentDate: fromDate });
  return interval.next().toDate().toISOString();
}

export function validateCronExpression(cronExpr: string): { valid: boolean; nextRunAt?: string; error?: string } {
  try {
    const nextRunAt = computeNextCronRun(cronExpr);
    return { valid: true, nextRunAt };
  } catch (err) {
    return { valid: false, error: toErrorMessage(err) };
  }
}

export function buildGitHookScript(
  hookName: 'pre-commit' | 'pre-push' | 'post-merge',
  jobId: string,
  cliEntryPath: string,
): { hookFile: string; script: string } {
  // Strictly sanitize jobId so generated hook never interpolates shell metacharacters
  const safeJobId = jobId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeCli = cliEntryPath.replace(/'/g, "'\\''");
  return {
    hookFile: `.git/hooks/${hookName}`,
    script: [
      '#!/usr/bin/env sh',
      '# Managed by Local Agent Hub (IDEA-26 Git Hook Trigger)',
      'set -eu',
      `npx --yes tsx '${safeCli}' --run-job '${safeJobId}'`,
      '',
    ].join('\n'),
  };
}

export interface SchedulerStoreAdapter {
  listScheduledJobs(): ScheduledJobRecord[];
  recordJobRun(
    id: string,
    status: 'ok' | 'error',
    output: string,
    nextRunAt: string | null,
  ): void;
}

/**
 * IDEA-26: Explicit-lifecycle background Cron scheduler.
 * Holds zero implicit module timers — callers explicitly invoke `start()` and `stop()`,
 * while all job definitions & schedules persist exclusively in SQLite.
 */
export class CronScheduler {
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #inFlight = new Set<string>();
  #store: SchedulerStoreAdapter;
  #executor: (job: ScheduledJobRecord) => Promise<{ ok: boolean; text: string }>;
  #pollIntervalMs: number;

  constructor(
    store: SchedulerStoreAdapter,
    executor: (job: ScheduledJobRecord) => Promise<{ ok: boolean; text: string }>,
    pollIntervalMs = 30_000,
  ) {
    this.#store = store;
    this.#executor = executor;
    this.#pollIntervalMs = Math.max(1_000, pollIntervalMs);
  }

  get isRunning(): boolean {
    return this.#running;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#timer = setInterval(() => {
      void this.tick(new Date());
    }, this.#pollIntervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    this.#running = false;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  async tick(now: Date = new Date()): Promise<string[]> {
    const dueIds: string[] = [];
    const jobs = this.#store.listScheduledJobs();
    for (const job of jobs) {
      if (!job.enabled || job.triggerType !== 'cron' || !job.cronExpr) continue;
      if (this.#inFlight.has(job.id)) continue;
      const nextMs = job.nextRunAt ? Date.parse(job.nextRunAt) : 0;
      if (!nextMs || nextMs <= now.getTime()) {
        dueIds.push(job.id);
        await this.executeJob(job, now);
      }
    }
    return dueIds;
  }

  async executeJob(
    job: ScheduledJobRecord,
    now: Date = new Date(),
  ): Promise<{ ok: boolean; text: string; nextRunAt: string | null }> {
    this.#inFlight.add(job.id);
    try {
      const res = await this.#executor(job);
      const nextRunAt =
        job.triggerType === 'cron' && job.cronExpr
          ? computeNextCronRun(job.cronExpr, now)
          : null;
      this.#store.recordJobRun(
        job.id,
        res.ok ? 'ok' : 'error',
        res.text.slice(0, 600),
        nextRunAt,
      );
      return { ok: res.ok, text: res.text, nextRunAt };
    } catch (err) {
      const msg = toErrorMessage(err);
      const nextRunAt =
        job.triggerType === 'cron' && job.cronExpr
          ? computeNextCronRun(job.cronExpr, now)
          : null;
      this.#store.recordJobRun(job.id, 'error', msg.slice(0, 600), nextRunAt);
      return { ok: false, text: msg, nextRunAt };
    } finally {
      this.#inFlight.delete(job.id);
    }
  }
}
