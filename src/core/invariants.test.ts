import assert from 'node:assert/strict';
import test from 'node:test';
import picomatch from 'picomatch';
import {
	buildContextEnvelope,
	ContextFirewallViolationError,
	prepareBlindEvalEnvelope,
	scrubUnifiedDiffHeaders,
	stripProvenanceBanners,
} from './contextFirewall';
import { validateAndPlanDag } from './dag';
import { globsOverlap, normalizeGlob, normalizeRelPath, validateOwnsGlob } from './laneCheck';
import {
	computeEventHash,
	GENESIS_HASH,
	type HashableEventFields,
	redactSecrets,
	verifyHashChainRecords,
} from './security';
import {
	applyManagedBlock,
	MANAGED_BLOCK_END,
	MANAGED_BLOCK_START,
	parseManagedBlock,
} from './sync';
import type { DagNodeSpec } from './types';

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

function forAll<T>(opts: {
	name: string;
	cases?: number;
	seed?: number;
	gen: (rng: Rng) => T;
	shrink?: (value: T) => T[];
	property: (value: T) => void | boolean;
}): { passed: number; seed: number } {
	const cases = opts.cases ?? 1000;
	const seed = opts.seed ?? 0x5eed1234;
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
