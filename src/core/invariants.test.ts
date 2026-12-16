import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import picomatch from 'picomatch';
import {
	buildContextEnvelope,
	buildEscalationPayload,
	ContextFirewallViolationError,
	prepareBlindEvalEnvelope,
	scrubUnifiedDiffHeaders,
	stripProvenanceBanners,
} from './contextFirewall';
import { validateAndPlanDag } from './dag';
import { DispatchInvariantError, resolveBackendRuntime } from './dispatchPlanner';
import { HARNESS_IDS, RUNTIME_IDS } from './errors';
import { HarnessQueueManager } from './harnessQueue';
import { globsOverlap, normalizeGlob, normalizeRelPath, validateOwnsGlob } from './laneCheck';
import { DEFAULT_ORCHESTRATION_CONFIG, resolveFallbackChain } from './orchestrationConfig';
import {
	buildSeatbeltNetworkRules,
	buildSrtSettings,
	DEFAULT_SANDBOX_CONFIG,
	previewSandboxInvocation,
} from './sandbox';
import {
	computeEventHash,
	GENESIS_HASH,
	type HashableEventFields,
	redactSecrets,
	sanitizeEventText,
	verifyHashChainRecords,
} from './security';
import { HubStore } from './store';
import {
	applyManagedBlock,
	MANAGED_BLOCK_END,
	MANAGED_BLOCK_START,
	parseManagedBlock,
} from './sync';
import { transitionTask } from './taskService';
import { classifyProviderError, parseQuotaResetMs } from './tosCompliance';
import type {
	DagNodeSpec,
	EscalationReason,
	HarnessId,
	PendingPatch,
	SandboxNetworkPolicy,
	TaskRecord,
	TaskState,
	TaskTransitionEvent,
} from './types';

// --- Zero-dependency seeded property-test harness with deterministic shrinking ---

interface Rng {
	next(): number;
	int(min: number, max: number): number;
	bool(): boolean;
	pick<T>(items: readonly T[]): T;
	string(maxLen?: number, alphabet?: string): string;
}

function mulberry32(seed: number): Rng {
	let state = seed >>> 0;
	const next = (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
	const bool = (): boolean => next() < 0.5;
	const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
	const string = (
		maxLen = 32,
		alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789 _-/.\n\t',
	): string => {
		const len = int(0, maxLen);
		let out = '';
		for (let i = 0; i < len; i++) out += alphabet[int(0, alphabet.length - 1)]!;
		return out;
	};
	return { next, int, bool, pick, string };
}

// The scheduled CI sweep sets this so fixed-seed properties keep exploring new
// cases instead of replaying the same 1,000 forever. A failure prints the
// effective seed, so any counterexample stays reproducible locally.
const PROPERTY_SEED_OVERRIDE = (() => {
	const parsed = Number.parseInt(process.env.AGENT_HUB_PROPERTY_SEED ?? '', 10);
	return Number.isFinite(parsed) ? parsed >>> 0 : 0;
})();

function forAll<T>(opts: {
	name: string;
	cases?: number;
	seed?: number;
	gen: (rng: Rng) => T;
	shrink?: (value: T) => T[];
	property: (value: T) => void | boolean;
}): { passed: number; seed: number } {
	const cases = opts.cases ?? 1000;
	const seed = ((opts.seed ?? 0x5eed1234) ^ PROPERTY_SEED_OVERRIDE) >>> 0;
	const rng = mulberry32(seed);

	const fails = (val: T): unknown | null => {
		try {
			const res = opts.property(val);
			return res === false ? new Error('Property returned false') : null;
		} catch (err) {
			return err;
		}
	};

	for (let i = 0; i < cases; i++) {
		const sample = opts.gen(rng);
		let err = fails(sample);
		if (err === null) continue;

		let minimal = sample;
		let steps = 0;
		if (opts.shrink) {
			let improved = true;
			while (improved && steps < 64) {
				improved = false;
				for (const candidate of opts.shrink(minimal)) {
					const candErr = fails(candidate);
					if (candErr !== null) {
						minimal = candidate;
						err = candErr;
						steps++;
						improved = true;
						break;
					}
				}
			}
		}

		const detail = err instanceof Error ? err.message : String(err);
		throw new Error(
			`Property "${opts.name}" failed at case #${i + 1}/${cases} (seed=${seed}, shrinks=${steps}): ${detail}\nCounterexample: ${JSON.stringify(minimal)}`,
		);
	}

	return { passed: cases, seed };
}

// --- 1. Differential Oracle: Parallel Lane Disjointness (laneCheck.ts) ---

test('Invariant [Differential]: globsOverlap has zero false negatives against picomatch (1,000 cases)', () => {
	const dirs = ['src', 'core', 'ui', 'tests', 'pkg'];
	const names = ['a', 'b', 'foo', 'bar', 'index', 'util'];
	const exts = ['ts', 'tsx', 'js', 'json'];

	const genSegment = (rng: Rng): string => {
		const kind = rng.int(0, 8);
		if (kind === 0) return rng.pick(dirs);
		if (kind === 1) return '*';
		if (kind === 2) return '**';
		if (kind === 3) return `${rng.pick(names)}.${rng.pick(exts)}`;
		if (kind === 4) return `*.${rng.pick(exts)}`;
		if (kind === 5) return `{${rng.pick(names)},${rng.pick(names)}}.${rng.pick(exts)}`;
		if (kind === 6) return `@(${rng.pick(names)}|${rng.pick(names)}).${rng.pick(exts)}`;
		if (kind === 7) return `!(${rng.pick(names)}).${rng.pick(exts)}`;
		return `[a-z]*.${rng.pick(exts)}`;
	};

	const genPattern = (rng: Rng): string => {
		if (rng.int(0, 19) === 0) {
			// High-cardinality brace expansion (>64 variants)
			return '{a,b,c,d,e,f,g,h,i}/{1,2,3,4,5,6,7,8}.ts';
		}
		const depth = rng.int(1, 3);
		const segs: string[] = [];
		for (let i = 0; i < depth; i++) segs.push(genSegment(rng));
		return segs.join('/');
	};

	const genWitnessPath = (rng: Rng): string => {
		if (rng.int(0, 15) === 0) {
			return `${rng.pick(['a', 'e', 'i'])}/${rng.pick(['1', '4', '8'])}.ts`;
		}
		const depth = rng.int(1, 3);
		const segs: string[] = [];
		for (let i = 0; i < depth - 1; i++) segs.push(rng.pick(dirs));
		segs.push(`${rng.pick(names)}.${rng.pick(exts)}`);
		return segs.join('/');
	};

	const deriveConcreteWitness = (pat: string, rng: Rng): string =>
		pat
			.replace(/\{([^}]+)\}/g, (_m, body: string) => rng.pick(body.split(',')))
			.replace(/@\(([^)]+)\)/g, (_m, body: string) => rng.pick(body.split('|')))
			.replace(/!\(([^)]+)\)/g, () => rng.pick(names))
			.replace(/\[[^\]]+\]/g, 'a')
			.replace(/\*\*/g, rng.pick(dirs))
			.replace(/\*/g, rng.pick(names));

	forAll({
		name: 'globsOverlap-differential-soundness',
		cases: 1000,
		seed: 0x1a2b3c4d,
		gen: (rng) => {
			const patA = genPattern(rng);
			const patB = rng.int(0, 3) === 0 ? deriveConcreteWitness(patA, rng) : genPattern(rng);
			const witnesses = [
				deriveConcreteWitness(patA, rng),
				deriveConcreteWitness(patB, rng),
				...Array.from({ length: 4 }, () => genWitnessPath(rng)),
			];
			return { patA, patB, witnesses };
		},
		property: ({ patA, patB, witnesses }) => {
			if (validateOwnsGlob(patA) !== null || validateOwnsGlob(patB) !== null) return true;
			const overlapAB = globsOverlap(patA, patB);
			const overlapBA = globsOverlap(patB, patA);
			assert.equal(overlapAB, overlapBA, `symmetry broken for (${patA}, ${patB})`);

			const mA = picomatch(normalizeGlob(patA), { dot: true });
			const mB = picomatch(normalizeGlob(patB), { dot: true });
			for (const w of witnesses) {
				if (mA(w) && mB(w)) {
					assert.equal(
						overlapAB,
						true,
						`FALSE NEGATIVE: witness "${w}" matched both "${patA}" and "${patB}" via picomatch, but globsOverlap returned false`,
					);
				}
			}
			return true;
		},
	});
});

test('Invariant [Boundary]: validateOwnsGlob rejects backslash-rooted paths & normalizeRelPath is idempotent (1,000 cases)', () => {
	assert.notEqual(
		validateOwnsGlob('\\etc\\passwd'),
		null,
		'validateOwnsGlob must reject leading backslash absolute path',
	);
	forAll({
		name: 'normalizeRelPath-idempotency',
		cases: 1000,
		seed: 0x22334455,
		gen: (rng) => {
			const prefix = rng.pick(['', './', '././', '.\\./', '/', '//']);
			const body = `${rng.pick(['src', 'a', 'core'])}/${rng.pick(['x.ts', 'y.ts'])}`;
			return `${prefix}${body}`;
		},
		property: (raw) => {
			const once = normalizeRelPath(raw);
			const twice = normalizeRelPath(once);
			assert.equal(
				once,
				twice,
				`normalizeRelPath not idempotent for "${raw}" -> "${once}" -> "${twice}"`,
			);
			assert.ok(!once.startsWith('./'), `normalizeRelPath left leading "./" in "${once}"`);
			return true;
		},
	});
});

// --- 2. Idempotency & Tamper-Sensitivity Oracle: DLP + Hash Chain (security.ts) ---

test('Invariant [Idempotency & Non-Leakage]: redactSecrets is strictly idempotent and leaks zero generated secrets (1,000 cases)', () => {
	const alphaNum = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	const genSecret = (rng: Rng): { raw: string; token: string } => {
		const tail = rng.string(24, alphaNum).padEnd(24, 'a');
		const kind = rng.int(0, 6);
		if (kind === 0) {
			const tok = `sk-proj-${tail}`;
			return { raw: tok, token: tok };
		}
		if (kind === 1) {
			const tok = `sk-ant-${tail}`;
			return { raw: `API_KEY=${tok}`, token: tok };
		}
		if (kind === 2) {
			const tok = `AIza${tail}`;
			return { raw: `GOOGLE_API_KEY="${tok}"`, token: tok };
		}
		if (kind === 3) {
			const tok = `ghp_${tail}`;
			return { raw: `GITHUB_TOKEN=${tok}`, token: tok };
		}
		if (kind === 4) {
			const tok = `AKIA${tail.toUpperCase().slice(0, 16)}`;
			return { raw: tok, token: tok };
		}
		if (kind === 5) {
			const tok = `eyJ${tail.slice(0, 12)}.eyJ${tail.slice(0, 12)}.${tail.slice(0, 12)}`;
			return { raw: `Authorization: Bearer ${tok}`, token: tok };
		}
		const tok = `supersecret_${tail.slice(0, 12)}`;
		return { raw: `DB_PASSWORD=${tok}`, token: tok };
	};

	forAll({
		name: 'redactSecrets-idempotent-non-leakage',
		cases: 1000,
		seed: 0x33445566,
		gen: (rng) => {
			const secrets = Array.from({ length: rng.int(1, 3) }, () => genSecret(rng));
			const text = secrets.map((s) => `${rng.string(12)} ${s.raw} ${rng.string(8)}`).join('\n');
			return { text, tokens: secrets.map((s) => s.token) };
		},
		property: ({ text, tokens }) => {
			const r1 = redactSecrets(text);
			for (const tok of tokens) {
				assert.ok(!r1.redacted.includes(tok), `Secret token "${tok}" leaked after redaction`);
			}
			const r2 = redactSecrets(r1.redacted);
			assert.equal(r2.redacted, r1.redacted, '2nd pass altered redacted string');
			assert.equal(
				r2.totalRedacted,
				0,
				`2nd pass re-redacted ${r2.totalRedacted} time(s) on already-redacted output: "${r1.redacted}"`,
			);
			return true;
		},
	});
});

test('Invariant [Tamper Sensitivity]: verifyHashChainRecords catches every single-field mutation (1,000 cases)', () => {
	forAll({
		name: 'hash-chain-tamper-detection',
		cases: 1000,
		seed: 0x44556677,
		gen: (rng) => {
			const len = rng.int(1, 8);
			const rows: Array<HashableEventFields & { id: number; prevHash: string; eventHash: string }> =
				[];
			let prev = GENESIS_HASH;
			for (let i = 0; i < len; i++) {
				const fields: HashableEventFields = {
					timestamp: `2026-12-08T12:00:0${i}.000Z`,
					traceId: `tr_${rng.string(8, 'abcdef0123456789')}`,
					taskId: rng.bool() ? `task_${i}` : null,
					contextId: rng.bool() ? `ctx_${i}` : null,
					harness: rng.pick(['claude', 'antigravity', 'opencode', 'ui']),
					agentId: rng.bool() ? 'worker-1' : null,
					eventType: 'task.step',
					severity: rng.pick(['info', 'warn', 'error']),
					message: rng.string(24, 'abcdefghijklmnopqrstuvwxyz 0123456789'),
					metadataJson: JSON.stringify({ step: i }),
				};
				const eventHash = computeEventHash(prev, fields);
				rows.push({ id: i + 1, ...fields, prevHash: prev, eventHash });
				prev = eventHash;
			}
			const tamperIdx = rng.int(0, len - 1);
			return { rows, tamperIdx };
		},
		property: ({ rows, tamperIdx }) => {
			const clean = verifyHashChainRecords(rows);
			assert.equal(clean.valid, true);
			assert.equal(clean.checkedCount, rows.length);

			const tampered = rows.map((r, idx) =>
				idx === tamperIdx ? { ...r, message: `${r.message}!` } : r,
			);
			const bad = verifyHashChainRecords(tampered);
			assert.equal(bad.valid, false);
			assert.ok(bad.brokenIds.includes(rows[tamperIdx]!.id));
			return true;
		},
	});
});

// --- 3. Security & Conservation Oracle: Context Firewall (contextFirewall.ts) ---

test('Invariant [Zero-Leak & Conservation]: contextFirewall blocks non-word provenance leaks, redacts decision_context, and conserves diff hunks (1,000 cases)', () => {
	forAll({
		name: 'contextFirewall-blind-eval-zero-leak',
		cases: 1000,
		seed: 0x55667788,
		gen: (rng) => {
			const forbidden = rng.pick([
				'@anthropic/claude',
				'worker1',
				'claude-sonnet-4',
				'gemini-3-pro',
			]);
			const wrapper = rng.pick([
				`Review output from ${forbidden} carefully`,
				`Check run_${forbidden}_result`,
				`Compare (${forbidden}) implementation`,
			]);
			return { forbidden, spec: wrapper };
		},
		property: ({ forbidden, spec }) => {
			let threw = false;
			try {
				prepareBlindEvalEnvelope({
					contextMode: 'blind_eval',
					spec,
					rubric: [{ criterion: 'correctness', weight: 1 }],
					forbiddenProvenance: [forbidden],
					candidates: [
						{ workerRunId: 'run-alpha', diffText: '' },
						{ workerRunId: 'run-beta', diffText: '' },
					],
				});
			} catch (err) {
				if (err instanceof ContextFirewallViolationError) threw = true;
				else throw err;
			}
			assert.equal(
				threw,
				true,
				`blind_eval failed to block provenance token "${forbidden}" in spec "${spec}"`,
			);
			return true;
		},
	});

	// decision_context must redact secrets & banners in expectedDeliverable
	const dc = buildContextEnvelope({
		contextMode: 'decision_context',
		goal: 'Ship fix',
		expectedDeliverable: '[handled by: claude]\nkey sk-proj-1234567890abcdefghijklmnop',
	});
	assert.ok(!dc.renderedPrompt.includes('sk-proj-1234567890abcdefghijklmnop'));
	assert.ok(!dc.renderedPrompt.includes('[handled by: claude]'));

	// Diff hunk conservation (including trailing space context lines and --no-prefix diffs)
	forAll({
		name: 'scrubUnifiedDiffHeaders-hunk-conservation',
		cases: 1000,
		seed: 0x66778899,
		gen: (rng) => {
			const noPrefix = rng.bool();
			const trailingSpace = rng.bool();
			const hunkLines = [
				' context line',
				`-Author: ${rng.pick(['claude', 'gpt'])}`,
				'+Co-Authored-By: someone',
				...(trailingSpace ? [' '] : [' end']),
			];
			const header = noPrefix
				? ['--- src/file.ts', '+++ src/file.ts']
				: ['diff --git a/src/file.ts b/src/file.ts', '--- a/src/file.ts', '+++ b/src/file.ts'];
			const preamble = ['From: bot@example.com', 'Subject: [PATCH] test', ''];
			return {
				diff: [...preamble, ...header, '@@ -1,3 +1,3 @@', ...hunkLines].join('\n'),
				hunkLines,
			};
		},
		property: ({ diff, hunkLines }) => {
			const { scrubbedDiff } = scrubUnifiedDiffHeaders(diff);
			const outLines = scrubbedDiff.split('\n');
			for (const hl of hunkLines) {
				assert.ok(
					outLines.includes(hl),
					`scrubUnifiedDiffHeaders dropped/mutated hunk line ${JSON.stringify(hl)} in output:\n${scrubbedDiff}`,
				);
			}
			return true;
		},
	});

	// stripProvenanceBanners idempotency
	forAll({
		name: 'stripProvenanceBanners-idempotency',
		cases: 1000,
		seed: 0x778899aa,
		gen: (rng) =>
			[
				rng.bool() ? '[handled by: claude]' : '',
				rng.string(20),
				rng.bool() ? '[fallback log: opencode -> antigravity]' : '',
				rng.string(20),
			].join('\n'),
		property: (s) => {
			const once = stripProvenanceBanners(s);
			assert.equal(stripProvenanceBanners(once), once);
			return true;
		},
	});
});

// --- 4. Round-Trip & Fence-Invariance Oracle: Managed Blocks (sync.ts) ---

test('Invariant [Round-Trip & Idempotency]: applyManagedBlock always produces valid, idempotent managed blocks even with unclosed fences (1,000 cases)', () => {
	forAll({
		name: 'applyManagedBlock-roundtrip-idempotency',
		cases: 1000,
		seed: 0x8899aabb,
		gen: (rng) => {
			const eol = rng.bool() ? '\r\n' : '\n';
			const existingHasUnclosedFence = rng.bool();
			const bodyHasUnclosedFence = rng.bool();
			const existing = existingHasUnclosedFence
				? `# Header${eol}\`\`\`ts${eol}const a = 1;${eol}`
				: `# Header${eol}User prose ${rng.string(12, 'abcdef 0123')}${eol}`;
			const body = [
				`Rule ${rng.string(10, 'abcdef 0123')}`,
				rng.bool() ? MANAGED_BLOCK_START : '',
				rng.bool() ? MANAGED_BLOCK_END : '',
				bodyHasUnclosedFence ? '```ts\nconst truncated = true;' : 'normal line',
			].join('\n');
			return { existing, body, eol };
		},
		property: ({ existing, body }) => {
			const r1 = applyManagedBlock(existing, '# Header', body);
			assert.equal(r1.ok, true, '1st applyManagedBlock failed');
			const p1 = parseManagedBlock(r1.content);
			assert.equal(
				p1.state,
				'valid',
				`parseManagedBlock returned "${p1.state}" after applyManagedBlock`,
			);

			const r2 = applyManagedBlock(r1.content, '# Header', body);
			assert.equal(r2.ok, true, '2nd applyManagedBlock failed');
			assert.equal(r2.status, 'unchanged', '2nd applyManagedBlock was not idempotent');
			assert.equal(r2.content, r1.content, '2nd applyManagedBlock mutated content');
			return true;
		},
	});
});

// --- 5. Relational & ASAP-Optimality Oracle: DAG Planner (dag.ts) ---

test('Invariant [Relational & Cycle Detection]: validateAndPlanDag satisfies topological soundness, ASAP wave optimality, and cycle rejection (1,000 cases)', () => {
	forAll({
		name: 'dag-topological-and-cycle-oracle',
		cases: 1000,
		seed: 0x99aabbcc,
		gen: (rng) => {
			const n = rng.int(1, 10);
			const makeCycle = rng.bool() && n >= 2;
			const nodes: DagNodeSpec[] = [];
			for (let i = 0; i < n; i++) {
				const deps: string[] = [];
				for (let j = 0; j < i; j++) {
					if (rng.int(0, 2) === 0) deps.push(`n${j}`);
				}
				nodes.push({
					id: `n${i}`,
					title: `Node ${i}`,
					role: 'scout',
					prompt: `Inspect component ${i}`,
					dependsOn: deps,
				});
			}
			if (makeCycle) {
				const from = rng.int(0, n - 2);
				const to = rng.int(from + 1, n - 1);
				nodes[from]!.dependsOn.push(`n${to}`);
				nodes[to]!.dependsOn.push(`n${from}`);
			}
			return { nodes, makeCycle };
		},
		property: ({ nodes, makeCycle }) => {
			if (makeCycle) {
				assert.throws(() => validateAndPlanDag(nodes), /cycle/i);
				return true;
			}
			const plan = validateAndPlanDag(nodes);
			const waveOf = new Map<string, number>();
			for (let waveIndex = 0; waveIndex < plan.waves.length; waveIndex++) {
				for (const nodeId of plan.waves[waveIndex]!) {
					assert.ok(!waveOf.has(nodeId), `Duplicate node ${nodeId} in waves`);
					waveOf.set(nodeId, waveIndex);
				}
			}
			assert.equal(waveOf.size, nodes.length);
			for (const node of nodes) {
				const myWave = waveOf.get(node.id)!;
				if (node.dependsOn.length === 0) {
					assert.equal(myWave, 0, `Root node ${node.id} not in wave 0`);
				} else {
					const maxDepWave = Math.max(...node.dependsOn.map((d) => waveOf.get(d)!));
					assert.equal(myWave, maxDepWave + 1, `Node ${node.id} not placed at ASAP wave`);
				}
			}
			return true;
		},
	});
});

// --- 6. State-Machine & Unrepresentable-State Oracles (BreakerCheck, EscalationPayload, ScheduledJobRecord, WorkerRunRecord) ---

test('Invariant [State-Machine]: EscalationPayload never pairs input-required with non-interactive reasons or failed with patch_approval (1,000 cases)', () => {
	const states: TaskState[] = [
		'submitted',
		'working',
		'input-required',
		'completed',
		'failed',
		'canceled',
	];
	const reasons: EscalationReason[] = [
		'patch_approval',
		'high_risk_gate',
		'no_valid_model_available',
		'read_only_invariance_violation',
		'unresolved_disagreement',
		'lane_ownership_violation',
		'verifier_required',
		'eval_sandbox_unavailable',
		'nesting_denied',
	];
	forAll({
		name: 'escalation-payload-state-reason-consistency',
		cases: 1000,
		seed: 0x99aabbcc,
		gen: (rng) => ({
			state: rng.pick(states),
			reason: rng.pick(reasons),
			taskId: `task_${rng.string(6, 'abcdef012345')}`,
		}),
		property: ({ state, reason, taskId }) => {
			const baseTask = {
				id: taskId,
				contextId: 'ctx-prop',
				role: 'implementer',
				sourceHarness: 'mcp' as const,
				handledBy: 'opencode-go',
				outputText: 'done',
				diffText: '',
				statusText: 'done',
				history: [],
				updatedAt: '2026-12-09T00:00:00.000Z',
			};
			const task: TaskRecord =
				state === 'input-required'
					? {
							...baseTask,
							state: 'input-required',
							pending: {
								workDir: '/tmp/ws-prop',
								repoDir: '/tmp/repo-prop',
								mode: 'virtual',
								isGit: false,
								diff: '',
								changedFiles: [],
								req: { prompt: 'prop', contextId: 'ctx-prop' },
							},
						}
					: { ...baseTask, state, pending: null };
			const payload = buildEscalationPayload({ task, reason });
			if (payload.status === 'input-required') {
				assert.ok(
					payload.reason === 'patch_approval' || payload.reason === 'high_risk_gate',
					`input-required paired with invalid reason ${payload.reason}`,
				);
			} else {
				assert.equal(payload.status, 'failed');
				assert.notEqual(
					payload.reason,
					'patch_approval',
					'failed escalation must never carry patch_approval',
				);
			}
			return true;
		},
	});
});

test('Invariant [State-Machine]: BreakerCheck, ScheduledJobRecord, completeWorkerRun one-shot guard, and OpenCode free-first ordering', () => {
	const memStore = new HubStore(':memory:');
	try {
		const closed = memStore.checkBreaker('opencode-go');
		assert.equal(closed.status, 'closed');
		assert.equal(closed.allowed, true);
		memStore.recordFailure('opencode-go', '429 rate limit', {
			immediateTrip: true,
			failureThreshold: 1,
			baseCooldownMs: 60_000,
			maxCooldownMs: 300_000,
		});
		const open = memStore.checkBreaker('opencode-go');
		assert.equal(open.status, 'open');
		assert.equal(open.allowed, false);
		assert.ok(open.remainingSec >= 1);
		assert.equal(open.lastError, '429 rate limit');
		memStore.recordSuccess('opencode-go');
		assert.equal(memStore.checkBreaker('opencode-go').status, 'closed');

		// Recovery after a trip is audited, not silent.
		const recoveredEvents = memStore.queryEvents({ search: 'breaker.recovered', limit: 10 });
		assert.ok(
			recoveredEvents.some((e) => e.eventType === 'breaker.recovered'),
			'recordSuccess after a trip must emit a breaker.recovered event',
		);

		// Persisted error text is sanitized centrally: ANSI stripped, key-id URLs
		// redacted, long stack dumps capped with an explicit marker.
		memStore.appendEvent({
			harness: 'ui',
			agentId: 'openrouter-free',
			eventType: 'task.failed',
			severity: 'error',
			message:
				'\u001b[91mError:\u001b[0m 403 Key limit exceeded https://openrouter.ai/workspaces/default/keys/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef '
				+ 'stack line\n'.repeat(400),
		});
		const sanitized = memStore.queryEvents({ search: 'Key limit exceeded', limit: 5 });
		assert.equal(sanitized.length, 1);
		assert.ok(!sanitized[0]!.message.includes('\u001b'), 'ANSI escapes must be stripped');
		assert.ok(sanitized[0]!.message.includes('[REDACTED:KEY_ID]'), 'key-id URL must be redacted');
		assert.ok(!sanitized[0]!.message.includes('0123456789abcdef0123'), 'raw key id leak');
		assert.ok(sanitized[0]!.message.includes('[truncated'), 'oversized messages are capped');
		assert.ok((sanitized[0]!.dlpRedactions ?? 0) >= 1, 'redaction must be accounted');

		memStore.recordFailure(
			'antigravity',
			'\u001b[91mError:\u001b[0m open /Users/x/.gemini/cli.log: operation not permitted',
			{ immediateTrip: true, failureThreshold: 1, baseCooldownMs: 60_000, maxCooldownMs: 300_000 },
		);
		const agyBreaker = memStore.checkBreaker('antigravity');
		assert.equal(agyBreaker.status, 'open');
		assert.ok(!agyBreaker.lastError?.includes('\u001b'), 'breaker last_error must be sanitized');

		const cronJob = memStore.upsertScheduledJob({
			name: 'nightly-audit',
			triggerType: 'cron',
			cronExpr: '0 2 * * *',
			role: 'scout',
			prompt: 'audit',
			enabled: true,
		});
		assert.equal(cronJob.triggerType, 'cron');
		assert.equal(cronJob.gitHook, null);
		assert.ok(cronJob.cronExpr.length > 0);
		const hookJob = memStore.upsertScheduledJob({
			name: 'pre-push-check',
			triggerType: 'git-hook',
			gitHook: 'pre-push',
			role: 'verifier',
			prompt: 'verify',
			enabled: true,
		});
		assert.equal(hookJob.triggerType, 'git-hook');
		assert.equal(hookJob.cronExpr, null);
		assert.equal(hookJob.nextRunAt, null);

		const revBefore = memStore.getOverviewRevision();
		const run = memStore.startWorkerRun({
			taskId: 'task-oneshot',
			contextId: 'ctx-oneshot',
			role: 'scout',
			agentId: 'opencode-go',
			prompt: 'audit',
		});
		memStore.completeWorkerRun(run.id, {
			status: 'completed',
			stdout: 'ok',
			stderr: '',
			exitCode: 0,
			durationMs: 42,
		});
		memStore.completeWorkerRun(run.id, {
			status: 'failed',
			stdout: 'corrupted overwrite',
			stderr: 'err',
			exitCode: 1,
			durationMs: 999,
		});
		const persisted = memStore.listWorkerRuns({ taskId: 'task-oneshot' });
		assert.equal(persisted[0]?.status, 'completed');
		assert.equal(persisted[0]?.exitCode, 0);
		assert.notEqual(memStore.getOverviewRevision(), revBefore);

		const opencodeCheap = resolveFallbackChain(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfileId: 'scout',
			preferredRuntime: 'opencode',
			liveCatalogs: {
				opencode: [
					'opencode-go/muse-ember-1.1-free',
					'opencode-go/deepseek-v4.1-flash',
					'opencode-go/muse-spark-1.3-contributor',
				],
				'claude-code': [],
				antigravity: [],
			},
		});
		assert.equal(opencodeCheap.ok, true);
		if (opencodeCheap.ok) {
			assert.equal(opencodeCheap.selected.modelId, 'muse-ember-1.1-free');
		}
		const opencodeFallback2 = resolveFallbackChain(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfileId: 'scout',
			preferredRuntime: 'opencode',
			liveCatalogs: {
				opencode: ['opencode-go/deepseek-v4.1-flash', 'opencode-go/muse-spark-1.3-contributor'],
				'claude-code': [],
				antigravity: [],
			},
		});
		assert.equal(opencodeFallback2.ok, true);
		if (opencodeFallback2.ok) {
			assert.equal(opencodeFallback2.selected.modelId, 'deepseek-v4.1-flash');
		}
		const opencodeFallback3 = resolveFallbackChain(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfileId: 'scout',
			preferredRuntime: 'opencode',
			liveCatalogs: {
				opencode: ['opencode-go/deepseek-v4.1-flash'],
				'claude-code': [],
				antigravity: [],
			},
		});
		assert.equal(opencodeFallback3.ok, true);
		if (opencodeFallback3.ok) {
			assert.equal(opencodeFallback3.selected.modelId, 'deepseek-v4.1-flash');
		}
	} finally {
		memStore.close();
	}
});

// --- 7. Stateful Oracles: TaskRecord transitionTask (1,000 cases) & HarnessQueueManager FIFO + Abort ---

test('Invariant [State-Machine]: transitionTask enforces pending iff input-required and terminal immutability (1,000 cases)', () => {
	const samplePatch: PendingPatch = {
		workDir: '/tmp/ws-sm',
		repoDir: '/tmp/repo-sm',
		mode: 'virtual',
		isGit: false,
		diff: 'diff --git a/a.ts b/a.ts',
		changedFiles: ['a.ts'],
		req: { prompt: 'edit', contextId: 'ctx-sm' },
	};
	forAll({
		name: 'task-record-state-machine',
		cases: 1000,
		seed: 0xaabbccdd,
		gen: (rng) => {
			const len = rng.int(1, 8);
			const events: TaskTransitionEvent[] = [];
			for (let i = 0; i < len; i++) {
				const pick = rng.int(0, 4);
				if (pick === 0) events.push({ type: 'start', statusText: 'running' });
				else if (pick === 1)
					events.push({
						type: 'stage_patch',
						pending: samplePatch,
						outputText: 'staged',
						diffText: samplePatch.diff,
						statusText: 'awaiting approval',
					});
				else if (pick === 2)
					events.push({ type: 'complete', outputText: 'done', statusText: 'completed' });
				else if (pick === 3)
					events.push({ type: 'fail', outputText: 'boom', statusText: 'failed' });
				else events.push({ type: 'cancel', statusText: 'canceled' });
			}
			return events;
		},
		property: (events) => {
			let cur: TaskRecord = {
				id: 'task-sm',
				contextId: 'ctx-sm',
				role: 'implementer',
				state: 'submitted',
				sourceHarness: 'mcp',
				handledBy: null,
				outputText: '',
				diffText: '',
				statusText: 'submitted',
				pending: null,
				history: [],
				updatedAt: '2026-12-09T00:00:00.000Z',
			};
			let enteredTerminal = false;
			let terminalSnapshot: TaskRecord | null = null;
			for (const ev of events) {
				cur = transitionTask(cur, ev, '2026-12-09T00:00:01.000Z');
				if (cur.state === 'input-required') {
					assert.ok(cur.pending !== null, 'input-required must have non-null pending');
				} else {
					assert.equal(cur.pending, null, `state ${cur.state} must have pending === null`);
				}
				if (enteredTerminal) {
					assert.deepEqual(cur, terminalSnapshot, 'terminal task state must be immutable');
				} else if (
					cur.state === 'completed'
					|| cur.state === 'failed'
					|| cur.state === 'canceled'
				) {
					enteredTerminal = true;
					terminalSnapshot = cur;
				}
			}
			return true;
		},
	});
});

test('Invariant [Concurrency]: HarnessQueueManager preserves strict per-vendor FIFO order and leaks zero slots under aborts', async () => {
	const queue = new HarnessQueueManager();
	const order: number[] = [];
	const abort2 = new AbortController();
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((r) => {
		releaseFirst = r;
	});

	const l1 = await queue.acquire({
		harness: 'opencode',
		agentId: 'opencode-go',
		contextId: 'ctx-q1',
		origin: 'interactive',
		minIntervalMs: 0,
		maxConcurrent: 1,
	});
	assert.equal(l1.acquired, true);
	if (!l1.acquired) return;
	order.push(1);

	const p2 = queue.acquire({
		harness: 'opencode',
		agentId: 'opencode-go',
		contextId: 'ctx-q2',
		origin: 'interactive',
		minIntervalMs: 0,
		maxConcurrent: 1,
		signal: abort2.signal,
	});
	const p3 = queue.acquire({
		harness: 'opencode',
		agentId: 'opencode-go',
		contextId: 'ctx-q3',
		origin: 'interactive',
		minIntervalMs: 0,
		maxConcurrent: 1,
	});

	// Abort queued waiter #2 before #1 releases; #3 must cleanly inherit the slot without deadlock
	abort2.abort();
	const r2 = await p2;
	assert.equal(r2.acquired, false);
	if (!r2.acquired) {
		assert.equal(r2.reason, 'aborted');
	}

	const runner1 = (async () => {
		await firstGate;
		l1.release(false);
	})();
	releaseFirst();
	await runner1;

	const l3 = await p3;
	assert.equal(l3.acquired, true);
	if (l3.acquired) {
		order.push(3);
		l3.release(false);
	}

	assert.deepEqual(order, [1, 3]);
	const snap = queue.getSnapshot().find((s) => s.harness === 'opencode');
	assert.equal(snap?.activeCount ?? 0, 0);
	assert.equal(snap?.queuedCount ?? 0, 0);
});

// --- 8. Properties mined from real past sessions (agy + OpenCode history) ---
// Each property pins a class of bug that actually shipped and was fixed: the event
// sanitizer's cap/redaction, quota-vs-ToS classification, the invalid Seatbelt
// loopback rule, preview/live sandbox drift, harness-origin relabeling, and silent
// breaker recovery. Fixed seeds keep failures reproducible; shrinkers cut them.

const HEX_ALPHABET = '0123456789abcdef';
const ANSI_FRAGMENTS = [
	'\u001b[31m',
	'\u001b[0m',
	'\u001b]0;title\u0007',
	'\u001b[?25l',
	'\u001b[1;38;5;196m',
];
const CONTROL_FRAGMENTS = [
	'\u0000',
	'\u0007',
	'\u000b',
	'\u000c',
	'\u001b',
	'\u007f',
	'\u009f',
	'\r',
];

function randomHex(rng: Rng, len: number): string {
	let out = '';
	for (let i = 0; i < len; i++) out += HEX_ALPHABET[rng.int(0, HEX_ALPHABET.length - 1)]!;
	return out;
}

test('Invariant [DLP]: sanitizeEventText hard-caps length, strips ANSI/control bytes, redacts ids, and stays idempotent (1,000 cases)', () => {
	forAll({
		name: 'event-text-sanitizer',
		cases: 1000,
		seed: 0x5a17e5,
		gen: (rng) => {
			const parts: string[] = [];
			const n = rng.int(1, 14);
			for (let i = 0; i < n; i++) {
				const kind = rng.int(0, 5);
				if (kind === 0) parts.push(ANSI_FRAGMENTS[rng.int(0, ANSI_FRAGMENTS.length - 1)]!);
				else if (kind === 1)
					parts.push(CONTROL_FRAGMENTS[rng.int(0, CONTROL_FRAGMENTS.length - 1)]!);
				else if (kind === 2) parts.push(` id-${randomHex(rng, rng.int(48, 64))} `);
				else if (kind === 3)
					parts.push(`https://openrouter.ai/workspaces/ws/keys/${randomHex(rng, rng.int(8, 40))} `);
				else if (kind === 4) parts.push(rng.string(24, 'abc XYZ 123\n\t.-:/é'));
				else parts.push('\n\n\n\n');
			}
			return { input: parts.join(''), maxLen: rng.int(8, 400) };
		},
		property: ({ input, maxLen }) => {
			const out = sanitizeEventText(input, maxLen);
			assert.ok(
				out.text.length <= maxLen,
				`output must respect the hard cap (${out.text.length} > ${maxLen})`,
			);
			assert.ok(!out.text.includes('\u001b'), 'ESC must never survive');
			for (const ch of out.text) {
				const code = ch.codePointAt(0)!;
				const isControl =
					code <= 8
					|| code === 11
					|| code === 12
					|| (code >= 14 && code <= 31)
					|| (code >= 127 && code <= 159);
				assert.ok(!isControl, `control char U+${code.toString(16)} must be stripped`);
			}
			assert.doesNotMatch(out.text, /\n{3,}/, 'blank-line runs must collapse');
			assert.equal(
				out.redactedCount > 0 || !out.text.includes('[REDACTED:'),
				true,
				'emitted placeholders must be backed by a redaction count',
			);
			const untruncated = sanitizeEventText(input, 1_000_000);
			assert.equal(
				untruncated.redactedCount > 0,
				untruncated.text.includes('[REDACTED:'),
				'redaction count must agree with emitted placeholders',
			);
			assert.equal(
				sanitizeEventText(untruncated.text, 1_000_000).text,
				untruncated.text,
				'without truncation the sanitizer must be idempotent',
			);
			return true;
		},
	});
});

test('Invariant [Boundary]: parseQuotaResetMs reads reset hints, clamps to [60s, 7d], and is unit-invariant (1,000 cases)', () => {
	forAll({
		name: 'quota-reset-parser',
		cases: 1000,
		seed: 0x9a0e7,
		gen: (rng) => ({ d: rng.int(0, 8), h: rng.int(0, 25), m: rng.int(0, 61) }),
		property: ({ d, h, m }) => {
			const totalMs = (d * 86_400 + h * 3_600 + m * 60) * 1000;
			const expected = Math.min(Math.max(totalMs, 60_000), 7 * 86_400_000);
			assert.equal(parseQuotaResetMs(`resets in ${d}d ${h}h ${m}m`), expected);
			assert.equal(
				parseQuotaResetMs(`resets in ${d * 24 + h}h ${m}m`),
				expected,
				'days+hours and hours must parse to the same horizon',
			);
			assert.equal(
				parseQuotaResetMs(`resets in ${(d * 24 + h) * 60 + m}m`),
				expected,
				'minutes must parse to the same horizon',
			);
			const hour12 = (h % 12) + 1;
			const abs = parseQuotaResetMs(
				`failed. resets ${hour12}${rngAbsMinute(m)}${h % 2 === 0 ? 'am' : 'pm'}`,
			);
			assert.ok(
				abs === null || (abs >= 60_000 && abs <= 7 * 86_400_000),
				'absolute reset hints must stay clamped',
			);
			return true;
		},
	});
});

function rngAbsMinute(m: number): string {
	return m % 60 === 0 ? '' : `:${String(m % 60).padStart(2, '0')}`;
}

test('Invariant [Precedence]: classifyProviderError is phrasing-invariant, puts key/infra classes before ToS, and bounds cooldowns (1,000 cases)', () => {
	forAll({
		name: 'provider-error-classification',
		cases: 1000,
		seed: 0xc1a55,
		gen: (rng) => {
			const kind = rng.int(0, 3);
			const h = rng.int(1, 12);
			const status = rng.pick([null, 200, 401, 402, 403, 429, 500, 503] as const);
			if (kind === 0)
				return { kind, status, text: 'Key limit exceeded: $0.00 of $0.00. does not reset' };
			if (kind === 1)
				return {
					kind,
					status,
					text: `You've hit your weekly limit · resets ${h}${rng.bool() ? 'am' : 'pm'}`,
				};
			if (kind === 2)
				return {
					kind,
					status,
					text: rng.pick([
						'EPERM: operation not permitted, open /x/.gemini/cli.log',
						'PermissionDenied: FileSystem.open(/x/opencode.log)',
						'requires a password; set OPENCODE_PASSWORD',
						'Could not reach server at http://127.0.0.1:4096',
					]),
				};
			return { kind, status, text: '403 forbidden: account suspended' };
		},
		property: ({ kind, status, text }) => {
			const res = classifyProviderError('opencode', status, text);
			assert.ok(
				res.recommendedCooldownMs >= 0 && res.recommendedCooldownMs <= 7 * 86_400_000,
				'cooldown must stay bounded',
			);
			if (kind === 0) {
				assert.equal(res.category, 'gateway_quota_exhausted');
				assert.equal(
					res.recommendedCooldownMs,
					86_400_000,
					'permanent key limits must not retry on a short timer',
				);
				assert.equal(res.abortRemainingChain, true);
			} else if (kind === 1) {
				assert.equal(res.category, 'gateway_quota_exhausted');
				assert.equal(res.immediateTrip, true);
				assert.ok(
					res.recommendedCooldownMs >= 60_000,
					'subscription quotas must back off to their reset horizon',
				);
			} else if (kind === 2) {
				assert.equal(
					res.category,
					'transient',
					'local FS/daemon failures are not account ToS lockouts',
				);
				assert.equal(res.abortRemainingChain, false);
			} else {
				assert.equal(res.category, 'tos_or_auth_lockout');
			}
			return true;
		},
	});
});

test('Invariant [Sandbox]: Seatbelt network rules never emit an IP:port literal, stay balanced, and keep localhost-only bidirectional (1,000 cases)', () => {
	forAll({
		name: 'seatbelt-network-rules',
		cases: 1000,
		seed: 0x5ea7be17,
		gen: (rng) => {
			const mode = rng.pick(['allowlist', 'deny-all', 'localhost-only', 'unrestricted'] as const);
			const hosts: string[] = [];
			const n = rng.int(0, 6);
			for (let i = 0; i < n; i++)
				hosts.push(
					rng.pick([
						'localhost',
						'127.0.0.1',
						'Example.COM',
						'api.github.com',
						'*.googleapis.com',
						'evil"host',
						'',
						' spaces ',
						'a.b.c',
					]),
				);
			return { mode, hosts };
		},
		property: ({ mode, hosts }) => {
			const rules = buildSeatbeltNetworkRules({ mode, allowedHosts: hosts });
			assert.equal(new Set(rules).size, rules.length, 'rules must not duplicate');
			for (const rule of rules) {
				assert.equal(
					(rule.match(/\(/g) ?? []).length,
					(rule.match(/\)/g) ?? []).length,
					`unbalanced SBPL: ${rule}`,
				);
				for (const addr of rule.matchAll(/(?:remote|local) ip "([^"]+)"/g)) {
					assert.ok(
						addr[1] === '*' || addr[1] === 'localhost:*' || addr[1] === '*:*',
						`SBPL address must be */localhost, got "${addr[1]}"`,
					);
				}
				const marker = rule.match(/allowlist-policy: (.+)$/);
				if (marker) {
					assert.match(marker[1]!, /^[a-z0-9.-]+$/, 'host marker must be sanitized');
				}
			}
			if (mode === 'unrestricted') assert.deepEqual(rules, []);
			if (mode === 'deny-all') assert.deepEqual(rules, ['(deny network*)']);
			if (mode === 'localhost-only') {
				assert.ok(rules.includes('(allow network* (local ip "localhost:*"))'));
				assert.ok(rules.includes('(allow network* (remote ip "localhost:*"))'));
			}
			if (mode === 'allowlist') {
				const expected = [
					...new Set(
						hosts.map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9.-]+$/.test(h)),
					),
				].filter((h) => h !== 'localhost' && h !== '127.0.0.1');
				const markers = rules.flatMap((r) => {
					const m = r.match(/allowlist-policy: (.+)$/);
					return m ? [m[1]!] : [];
				});
				assert.deepEqual(markers, expected);
			}
			return true;
		},
	});
});

test('Invariant [Parity]: sandbox preview carries every per-backend write dir, domain, and local-binding flag into the srt artifact', () => {
	const workDir = mkdtempSync(join(tmpdir(), 'hub-preview-prop-'));
	try {
		forAll({
			name: 'sandbox-preview-parity',
			cases: 25,
			seed: 0xb0a7d,
			gen: (rng) => ({
				dirs: Array.from({ length: rng.int(0, 4) }, (_, i) => `${workDir}/w${i}`),
				domains: Array.from({ length: rng.int(0, 3) }, () =>
					rng.pick(['api.example.com', '*.googleapis.com', 'openrouter.ai']),
				),
				binding: rng.bool(),
				localOnly: rng.bool(),
				weaker: rng.bool(),
				inference: rng.pick([true, false, undefined] as const),
			}),
			property: ({ dirs, domains, binding, localOnly, weaker, inference }) => {
				const networkPolicy: SandboxNetworkPolicy = localOnly
					? { mode: 'localhost-only', allowInferenceEgress: inference }
					: {
							mode: 'allowlist',
							allowedHosts: ['registry.npmjs.org'],
							allowInferenceEgress: inference,
						};
				const preview = previewSandboxInvocation({
					mode: 'srt',
					workDir,
					networkPolicy,
					sandboxConfig: DEFAULT_SANDBOX_CONFIG,
					allowWriteDirs: dirs,
					extraAllowedDomains: domains,
					allowLocalBinding: binding,
					enableWeakerNetworkIsolation: weaker,
				});
				assert.equal(preview.effectiveBackend, 'srt');
				const artifact = JSON.parse(preview.configArtifactContent ?? '{}');
				const live = buildSrtSettings(workDir, dirs, networkPolicy, DEFAULT_SANDBOX_CONFIG.srt, {
					extraAllowedDomains: domains,
					allowLocalBinding: binding,
					enableWeakerNetworkIsolation: weaker,
				});
				assert.deepEqual(artifact, live, 'preview must be the exact live policy');
				for (const d of dirs) {
					assert.ok(live.filesystem.allowWrite.includes(d), `preview lost write dir ${d}`);
				}
				for (const d of domains) {
					assert.equal(
						live.network.allowedDomains.includes(d),
						inference !== false,
						inference === false
							? `strict inference egress must drop ${d}`
							: `preview lost domain ${d}`,
					);
				}
				if (binding || localOnly) assert.equal(live.network.allowLocalBinding, true);
				assert.equal(
					live.enableWeakerNetworkIsolation === true,
					weaker,
					'weaker network isolation must round-trip exactly',
				);
				return true;
			},
		});
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});

test('Invariant [Origin]: backend runtime resolution never relabels a non-simulator harness as hub-simulator (1,000 cases)', () => {
	forAll({
		name: 'harness-origin-resolution',
		cases: 1000,
		seed: 0x0f1,
		gen: (rng) =>
			rng.pick([...HARNESS_IDS, 'hub-simulator', 'bogus', 'mcp', 'acp', 'ui'] as HarnessId[]),
		property: (harness) => {
			const isRuntime = (RUNTIME_IDS as readonly string[]).includes(harness);
			if (isRuntime) {
				assert.equal(resolveBackendRuntime({ harness }), harness);
			} else {
				assert.throws(
					() => resolveBackendRuntime({ harness }),
					(err: unknown) =>
						err instanceof DispatchInvariantError && err.code === 'invalid_backend_harness',
					`non-runtime harness "${harness}" must fail loudly, never be relabeled`,
				);
			}
			return true;
		},
	});
});

test('Invariant [Audit]: recordSuccess audits recovery exactly when a tripped breaker existed and always closes it (100 cases)', () => {
	forAll({
		name: 'breaker-recovery-audit',
		cases: 100,
		seed: 0xb4ea,
		gen: (rng) => rng.int(0, 4),
		property: (trips) => {
			const store = new HubStore(':memory:');
			try {
				const key = `agent-${trips}`;
				for (let i = 0; i < trips; i++) {
					store.recordFailure(key, `\u001b[31mfailure ${i}\u001b[0m`, {
						immediateTrip: true,
						failureThreshold: 1,
						baseCooldownMs: 1_000,
						maxCooldownMs: 5_000,
					});
				}
				store.recordSuccess(key);
				assert.equal(store.checkBreaker(key).status, 'closed');
				const row = store.listBreakers().find((b) => b.key === key);
				if (trips === 0) {
					assert.equal(row, undefined, 'a success without a breaker row must not create one');
				} else {
					assert.ok(row, 'a success must decay the breaker row, not delete it');
					assert.equal(row.failures, 0);
					assert.equal(row.trips, 0);
					assert.equal(row.open_until, 0);
					assert.ok(row.last_error.length > 0, 'last_error stays for observability');
				}
				const recovered = store.queryEvents({ search: 'breaker.recovered', limit: 100 });
				assert.equal(
					recovered.length > 0,
					trips > 0,
					'recovery must be audited iff a trip existed',
				);
				for (const ev of recovered) {
					assert.ok(!ev.message.includes('\u001b'), 'recovery events must be sanitized');
				}
			} finally {
				store.close();
			}
			return true;
		},
	});
});
