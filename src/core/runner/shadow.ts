import { randomUUID } from 'node:crypto';
import type { HubStore } from '../store';
import { cleanupWorkspace } from '../workspace';
import { runTask } from './task';
import type { HubConfig, ShadowBenchmarkResult, ShadowRunBranch } from '../types';

// --- Shadow A/B Benchmark Runner Across Two Agents / Harnesses ---

function scoreShadowBranch(b: ShadowRunBranch): number {
	if (!b.ok) return -1000;
	let s = 100;
	if (b.gatePassed === true) s += 35;
	if (b.gatePassed === false) s -= 25;
	s -= Math.min(40, b.durationMs / 250);
	s -= Math.min(25, b.estimatedCostUsd * 150);
	return s;
}

export async function runShadowBenchmark(
	cfgDoc: HubConfig,
	hubStore: HubStore,
	opts: {
		prompt: string;
		agentA: string;
		agentB: string;
		role: string;
		contextId?: string;
	},
): Promise<ShadowBenchmarkResult> {
	const id = `bench-${randomUUID().slice(0, 8)}`;
	const contextId = opts.contextId || `bench-${id}`;

	const runBranch = async (agentId: string): Promise<ShadowRunBranch> => {
		const aCfg = cfgDoc.backends[agentId];
		const started = Date.now();
		const res = await runTask(
			cfgDoc,
			{
				agent: agentId,
				role: opts.role,
				prompt: opts.prompt,
				contextId: `${contextId}-${agentId}`,
				sourceHarness: 'ui',
				executionOrigin: 'shadow-benchmark',
				force: false,
				bypassCache: true,
			},
			{},
			hubStore,
		);
		if (res.workspace) cleanupWorkspace(res.workspace);
		const durationMs = res.durationMs ?? Math.max(1, Date.now() - started);
		const diffLines = res.diff ? res.diff.split(/\r?\n/).length : 0;
		return {
			agentId,
			harness: aCfg?.harness ?? res.handledHarness ?? 'ui',
			ok: res.ok,
			ttftMs: res.ttftMs ?? null,
			durationMs,
			estimatedCostUsd: aCfg?.estimatedCostPerCallUsd ?? 0,
			diffLines,
			changedFiles: res.changedFiles ?? [],
			gatePassed: res.gateReport ? res.gateReport.passed : null,
			outputPreview: res.text.slice(0, 500),
		};
	};

	const [branchA, branchB] = await Promise.all([runBranch(opts.agentA), runBranch(opts.agentB)]);

	const scoreA = scoreShadowBranch(branchA);
	const scoreB = scoreShadowBranch(branchB);
	let winner: 'A' | 'B' | 'tie' = 'tie';
	let verdict = 'Even outcome between both branches.';

	if (Math.abs(scoreA - scoreB) > 2) {
		winner = scoreA > scoreB ? 'A' : 'B';
		const winB = winner === 'A' ? branchA : branchB;
		const loseB = winner === 'A' ? branchB : branchA;
		verdict = !loseB.ok
			? `${winB.agentId} succeeded while ${loseB.agentId} failed.`
			: `${winB.agentId} won on speed (${winB.durationMs}ms vs ${loseB.durationMs}ms) and cost ($${winB.estimatedCostUsd.toFixed(3)} vs $${loseB.estimatedCostUsd.toFixed(3)}).`;
	}

	const record: ShadowBenchmarkResult = {
		id,
		prompt: opts.prompt,
		contextId,
		role: opts.role,
		createdAt: new Date().toISOString(),
		branchA,
		branchB,
		winner,
		verdict,
	};

	hubStore.saveBenchmark(record);
	return record;
}
