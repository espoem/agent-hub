import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import picomatch from 'picomatch';
import { agentGitEnv } from './agentGit';
import type { HubStore } from './store';
import type {
	DagNodeSpec,
	HubConfig,
	LaneAuditResult,
	LanePlanResult,
	LaneTaskType,
	LaneWriteCheckResult,
	RoleProfileConfig,
	StopCheckResult,
} from './types';

export const LANE_TASK_TYPES = [
	'feature',
	'refactor',
	'bugfix',
	'sequential_plan',
] as const satisfies readonly LaneTaskType[];

export const SHARED_MANIFEST_NAMES = [
	'package.json',
	'package-lock.json',
	'pnpm-lock.yaml',
	'bun.lock',
	'bun.lockb',
	'yarn.lock',
	'Cargo.lock',
	'Cargo.toml',
	'go.sum',
	'go.mod',
	'pyproject.toml',
	'poetry.lock',
	'uv.lock',
	'Gemfile.lock',
	'composer.lock',
] as const;

export interface WaveLaneInput {
	id: string;
	owns: string[];
	dependsOn?: string[];
}

type SegToken =
	| { kind: 'star' }
	| { kind: 'any1' }
	| { kind: 'lit'; ch: string }
	| { kind: 'class'; match: (ch: string) => boolean };

const BASE_ALPHABET: string[] = (() => {
	const chars: string[] = [];
	for (let code = 32; code <= 126; code++) {
		if (code !== 47) chars.push(String.fromCharCode(code));
	}
	chars.push('\u00ff');
	return chars;
})();

export function normalizeGlob(raw: string): string {
	let pat = raw.trim().replaceAll('\\', '/').replace(/\/+/g, '/');
	while (pat.startsWith('./')) pat = pat.slice(2);
	pat = pat.replace(/^\/+/, '');
	if (pat === '' || pat === '.') return '**';
	if (pat.endsWith('/')) pat = `${pat.slice(0, -1)}/**`;
	return pat;
}

export function normalizeRelPath(raw: string): string {
	let out = raw.trim().replaceAll('\\', '/').replace(/\/+/g, '/');
	while (out.startsWith('./')) out = out.slice(2);
	return out.replace(/^\/+/, '');
}

/**
 * Validates that an ownership glob pattern does not use negations, path traversal (`..`),
 * null bytes, or absolute filesystem roots.
 */
export function validateOwnsGlob(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return 'ownership glob must not be empty';
	if (trimmed.includes('\0')) return `ownership glob "${raw}" contains null byte`;
	if (trimmed.startsWith('!')) return `ownership glob "${raw}" must not use "!" negation`;
	const normalized = trimmed.replaceAll('\\', '/');
	if (normalized.startsWith('/'))
		return `ownership glob "${raw}" must be repository-relative, not absolute`;
	const segments = normalized.split('/');
	if (segments.some((s) => s === '..')) {
		return `ownership glob "${raw}" must not traverse parent directories ("..")`;
	}
	return null;
}

function findInnermostBrace(text: string): [number, number, string] | null {
	let openIdx = -1;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === '\\') {
			i++;
			continue;
		}
		if (text[i] === '{') openIdx = i;
		else if (text[i] === '}' && openIdx !== -1) {
			const body = text.slice(openIdx + 1, i);
			if (body.includes(',')) return [openIdx, i, body];
			openIdx = -1;
		}
	}
	return null;
}

function rewriteExtglobsForOverlap(pattern: string): string {
	// Convert exact alternation extglobs `@(a|b)` into `{a,b}` for brace expansion,
	// and fail-closed over-approximate `!(...)`, `?(...)`, `*(...)`, `+(...)` to `*`
	// so `globsOverlap` never produces a false negative against picomatch.
	let out = '';
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i]!;
		if (ch === '\\' && i + 1 < pattern.length) {
			out += ch + pattern[++i]!;
			continue;
		}
		if (
			(ch === '@' || ch === '!' || ch === '?' || ch === '*' || ch === '+')
			&& pattern[i + 1] === '('
		) {
			let depth = 1;
			let j = i + 2;
			while (j < pattern.length && depth > 0) {
				if (pattern[j] === '\\') {
					j += 2;
					continue;
				}
				if (pattern[j] === '(') depth++;
				else if (pattern[j] === ')') depth--;
				j++;
			}
			if (depth === 0) {
				const inner = pattern.slice(i + 2, j - 1);
				if (ch === '@' && !inner.includes('(') && !inner.includes(',')) {
					out += `{${inner.replaceAll('|', ',')}}`;
				} else {
					out += '*';
				}
				i = j - 1;
				continue;
			}
		}
		out += ch;
	}
	return out;
}

function widenRemainingBraces(pattern: string): string {
	let cur = pattern;
	let match = findInnermostBrace(cur);
	while (match) {
		cur = `${cur.slice(0, match[0])}*${cur.slice(match[1] + 1)}`;
		match = findInnermostBrace(cur);
	}
	return cur;
}

function expandBraces(pattern: string, maxVariants = 64): string[] {
	const results: string[] = [rewriteExtglobsForOverlap(pattern)];
	const expanded: string[] = [];
	let overflowed = false;
	while (results.length > 0) {
		const cur = results.shift()!;
		const match = findInnermostBrace(cur);
		if (!match) {
			expanded.push(cur);
			continue;
		}
		const [start, end, body] = match;
		const prefix = cur.slice(0, start);
		const suffix = cur.slice(end + 1);
		const alts = body.split(',');
		if (results.length + expanded.length + alts.length > maxVariants) {
			overflowed = true;
			expanded.push(widenRemainingBraces(cur));
			continue;
		}
		for (const alt of alts) {
			results.push(`${prefix}${alt}${suffix}`);
		}
	}
	if (overflowed) {
		return [...new Set(expanded)];
	}
	return expanded.length > 0 ? expanded : [pattern];
}

function parseCharClass(seg: string, start: number): [SegToken, number] {
	let idx = start + 1;
	let negated = false;
	if (idx < seg.length && (seg[idx] === '!' || seg[idx] === '^')) {
		negated = true;
		idx++;
	}
	const literals = new Set<string>();
	const ranges: Array<[number, number]> = [];
	let first = true;
	while (idx < seg.length && (seg[idx] !== ']' || first)) {
		first = false;
		const ch = seg[idx] === '\\' && idx + 1 < seg.length ? seg[++idx]! : seg[idx]!;
		if (idx + 2 < seg.length && seg[idx + 1] === '-' && seg[idx + 2] !== ']') {
			const endCh = seg[idx + 2] === '\\' && idx + 3 < seg.length ? seg[idx + 3]! : seg[idx + 2]!;
			ranges.push([ch.charCodeAt(0), endCh.charCodeAt(0)]);
			idx += seg[idx + 2] === '\\' ? 4 : 3;
		} else {
			literals.add(ch);
			idx++;
		}
	}
	const match = (c: string): boolean => {
		const code = c.charCodeAt(0);
		const hit = literals.has(c) || ranges.some(([lo, hi]) => code >= lo && code <= hi);
		return negated ? !hit : hit;
	};
	return [{ kind: 'class', match }, idx < seg.length ? idx + 1 : idx];
}

function tokenizeSegment(seg: string): SegToken[] {
	const tokens: SegToken[] = [];
	for (let i = 0; i < seg.length;) {
		const ch = seg[i]!;
		if (ch === '*') {
			if (tokens[tokens.length - 1]?.kind !== 'star') tokens.push({ kind: 'star' });
			i++;
		} else if (ch === '?') {
			tokens.push({ kind: 'any1' });
			i++;
		} else if (ch === '[') {
			const [tok, nextIdx] = parseCharClass(seg, i);
			tokens.push(tok);
			i = nextIdx;
		} else if (ch === '\\' && i + 1 < seg.length) {
			tokens.push({ kind: 'lit', ch: seg[i + 1]! });
			i += 2;
		} else {
			tokens.push({ kind: 'lit', ch });
			i++;
		}
	}
	return tokens;
}

function tokenMatchesChar(tok: SegToken, ch: string): boolean {
	if (tok.kind === 'star' || tok.kind === 'any1') return true;
	if (tok.kind === 'lit') return tok.ch === ch;
	return tok.match(ch);
}

function canTokensShareChar(a: SegToken, b: SegToken, alphabet: string[]): boolean {
	if (a.kind === 'lit' && b.kind === 'lit') return a.ch === b.ch;
	if (a.kind === 'lit') return tokenMatchesChar(b, a.ch);
	if (b.kind === 'lit') return tokenMatchesChar(a, b.ch);
	return alphabet.some((ch) => tokenMatchesChar(a, ch) && tokenMatchesChar(b, ch));
}

function segmentsOverlap(segA: string, segB: string): boolean {
	if (segA === segB || segA === '*' || segB === '*') return true;
	const tokA = tokenizeSegment(segA);
	const tokB = tokenizeSegment(segB);
	const alphabet = new Set(BASE_ALPHABET);
	for (const tok of [...tokA, ...tokB]) {
		if (tok.kind === 'lit') alphabet.add(tok.ch);
	}
	const alphaList = [...alphabet];
	const m = tokA.length;
	const n = tokB.length;
	const visited = new Uint8Array((m + 1) * (n + 1));
	const queue: number[] = [0, 0];
	visited[0] = 1;

	const enqueue = (ni: number, nj: number) => {
		const key = ni * (n + 1) + nj;
		if (!visited[key]) {
			visited[key] = 1;
			queue.push(ni, nj);
		}
	};

	for (let head = 0; head < queue.length; head += 2) {
		const i = queue[head]!;
		const j = queue[head + 1]!;
		if (i === m && j === n) return true;
		const a = i < m ? tokA[i]! : null;
		const b = j < n ? tokB[j]! : null;
		if (a?.kind === 'star') {
			enqueue(i + 1, j);
			if (b && canTokensShareChar(a, b, alphaList)) enqueue(i, j + 1);
		}
		if (b?.kind === 'star') {
			enqueue(i, j + 1);
			if (a && canTokensShareChar(a, b, alphaList)) enqueue(i + 1, j);
		}
		if (a && b && a.kind !== 'star' && b.kind !== 'star' && canTokensShareChar(a, b, alphaList)) {
			enqueue(i + 1, j + 1);
		}
	}
	return false;
}

function segArraysOverlap(segsA: string[], segsB: string[]): boolean {
	const m = segsA.length;
	const n = segsB.length;
	const visited = new Uint8Array((m + 1) * (n + 1));
	const queue: number[] = [0, 0];
	visited[0] = 1;

	const enqueue = (ni: number, nj: number) => {
		const key = ni * (n + 1) + nj;
		if (!visited[key]) {
			visited[key] = 1;
			queue.push(ni, nj);
		}
	};

	for (let head = 0; head < queue.length; head += 2) {
		const i = queue[head]!;
		const j = queue[head + 1]!;
		if (i === m && j === n) return true;
		const sa = i < m ? segsA[i]! : null;
		const sb = j < n ? segsB[j]! : null;
		if (sa === '**') {
			enqueue(i + 1, j);
			if (j < n) enqueue(i, j + 1);
		}
		if (sb === '**') {
			enqueue(i, j + 1);
			if (i < m) enqueue(i + 1, j);
		}
		if (sa && sb && sa !== '**' && sb !== '**' && segmentsOverlap(sa, sb)) {
			enqueue(i + 1, j + 1);
		}
	}
	return false;
}

function expandForOverlap(rawPattern: string): string[][] {
	const norm = normalizeGlob(rawPattern);
	const variants = expandBraces(norm);
	const out: string[][] = [];
	for (const variant of variants) {
		const segs = variant.split('/').filter(Boolean);
		if (segs.length === 0) {
			out.push(['**']);
			continue;
		}
		out.push(segs);
		if (!/[*?[\]{}]/.test(variant)) {
			out.push([...segs, '**']);
		}
	}
	return out;
}

/** Deterministic brace-expansion + NFA glob intersection check. */
export function globsOverlap(patA: string, patB: string): boolean {
	const variantsA = expandForOverlap(patA);
	const variantsB = expandForOverlap(patB);
	for (const segsA of variantsA) {
		for (const segsB of variantsB) {
			if (segArraysOverlap(segsA, segsB)) return true;
		}
	}
	return false;
}

function compileMatcher(patterns: string[]): (filePath: string) => boolean {
	const normalized = patterns.map((p) => normalizeGlob(p));
	const matchers = normalized.map((pat) => picomatch(pat, { dot: true }));
	return (filePath: string) => {
		const normPath = normalizeRelPath(filePath);
		return matchers.some((m) => m(normPath));
	};
}

/** A role that is neither read-only nor limited to reviewing changes files. */
export function isWritingRole(
	roleCfg: Pick<RoleProfileConfig, 'readOnly' | 'routing'> | null | undefined,
): boolean {
	return Boolean(
		roleCfg && roleCfg.readOnly !== true && roleCfg.routing?.ownership !== 'review_only',
	);
}

/**
 * Classifies whether a DAG node may perform writes.
 * Nodes explicitly requesting `isolate: true` OR non-`readOnly` roles whose ownership is not `review_only`
 * are treated as write nodes; non-isolated `architect`/`planner`/`designer` (`review_only`) run read-only.
 */
export function isWriteDagNode(
	node: Pick<DagNodeSpec, 'isolate' | 'role'>,
	roleCfg?: Pick<RoleProfileConfig, 'readOnly' | 'routing'> | null,
): boolean {
	if (node.isolate === true) return true;
	return !roleCfg || isWritingRole(roleCfg);
}

function matchesRootManifest(patterns: string[], manifestName: string): boolean {
	const match = compileMatcher(patterns);
	return match(manifestName);
}

function checkWavePair(laneA: WaveLaneInput, laneB: WaveLaneInput): string[] {
	const errors: string[] = [];

	const sharedManifestHits: string[] = [];
	for (const name of SHARED_MANIFEST_NAMES) {
		const rootShared =
			matchesRootManifest(laneA.owns, name) && matchesRootManifest(laneB.owns, name);
		const nestedShared =
			!rootShared
			&& laneA.owns.some((patA) =>
				laneB.owns.some(
					(patB) =>
						globsOverlap(patA, patB)
						&& globsOverlap(patA, `**/${name}`)
						&& globsOverlap(patB, `**/${name}`),
				),
			);
		if (rootShared || nestedShared) {
			sharedManifestHits.push(name);
			errors.push(
				`lanes "${laneA.id}" and "${laneB.id}" both match shared manifest/lockfile "${name}"`,
			);
		}
	}

	for (const patA of laneA.owns) {
		for (const patB of laneB.owns) {
			const normA = normalizeGlob(patA);
			const normB = normalizeGlob(patB);
			if (
				sharedManifestHits.some((m) => normA === m || normA.endsWith(`/${m}`))
				&& normA === normB
			) {
				continue;
			}
			if (globsOverlap(patA, patB)) {
				errors.push(
					`lanes "${laneA.id}" ("${patA}") and "${laneB.id}" ("${patB}") have overlapping ownership`,
				);
			}
		}
	}
	return errors;
}

/** Validates a single concurrent wave of write lanes for anti-parallelism and disjointness. */
export function planWaveLanes(input: {
	taskType: LaneTaskType;
	lanes: WaveLaneInput[];
}): LanePlanResult {
	const errors: string[] = [];

	if (
		(input.taskType === 'bugfix' || input.taskType === 'sequential_plan')
		&& input.lanes.length > 1
	) {
		errors.push(
			`taskType "${input.taskType}" forbids parallel lane splitting (${input.lanes.length} concurrent write lanes)`,
		);
	}

	const laneIds = new Set(input.lanes.map((l) => l.id));
	for (const lane of input.lanes) {
		if (!Array.isArray(lane.owns) || lane.owns.length === 0) {
			errors.push(`lane "${lane.id}" must declare a non-empty owns array`);
			continue;
		}
		for (const glob of lane.owns) {
			const globErr = validateOwnsGlob(glob);
			if (globErr) errors.push(`lane "${lane.id}": ${globErr}`);
		}
		for (const dep of lane.dependsOn ?? []) {
			if (dep === lane.id) errors.push(`lane "${lane.id}" cannot depend on itself`);
			else if (laneIds.has(dep)) {
				errors.push(`lane "${lane.id}" depends on "${dep}" within the same parallel wave`);
			}
		}
	}

	if (errors.length === 0) {
		for (let i = 0; i < input.lanes.length; i++) {
			for (let j = i + 1; j < input.lanes.length; j++) {
				errors.push(...checkWavePair(input.lanes[i]!, input.lanes[j]!));
			}
		}
	}

	return { ok: errors.length === 0, errors, lanes: input.lanes.length };
}

/**
 * Validates whole-DAG lane ownership per concurrent wave plus global root lockfile single-writer cap.
 */
export function planDagLanes(input: {
	taskType?: LaneTaskType;
	nodes: DagNodeSpec[];
	waves: string[][];
	cfg: Pick<HubConfig, 'defaults' | 'roleProfiles'>;
}): LanePlanResult {
	const taskType: LaneTaskType = input.taskType ?? 'feature';
	const errors: string[] = [];
	const nodeById = new Map(input.nodes.map((n) => [n.id, n]));

	// Validate explicit owns globs on every node upfront
	for (const node of input.nodes) {
		if (node.owns?.length) {
			for (const glob of node.owns) {
				const globErr = validateOwnsGlob(glob);
				if (globErr) errors.push(`node "${node.id}": ${globErr}`);
			}
		}
	}

	for (let wIdx = 0; wIdx < input.waves.length; wIdx++) {
		const waveIds = input.waves[wIdx]!;
		const writeNodes = waveIds
			.map((id) => nodeById.get(id)!)
			.filter((node) => {
				const roleName = input.cfg.roleProfiles[node.role]
					? node.role
					: input.cfg.defaults.defaultRole;
				const roleCfg = input.cfg.roleProfiles[roleName];
				return isWriteDagNode(node, roleCfg);
			});

		if (writeNodes.length <= 1) continue;

		if (taskType === 'bugfix' || taskType === 'sequential_plan') {
			errors.push(
				`wave #${wIdx + 1}: taskType "${taskType}" forbids parallel write splitting (${writeNodes.length} write nodes)`,
			);
		}

		for (const wn of writeNodes) {
			if (wn.isolate !== true) {
				errors.push(
					`shared_cwd_parallel_writes: wave #${wIdx + 1} write node "${wn.id}" must set isolate: true when running in parallel`,
				);
			}
		}

		const waveCheck = planWaveLanes({
			taskType,
			lanes: writeNodes.map((n) => ({
				id: n.id,
				owns: n.owns ?? [],
				dependsOn: n.dependsOn,
			})),
		});
		errors.push(...waveCheck.errors);
	}

	// Whole-DAG invariant: root lockfiles/manifests may be claimed by at most one write node across all waves
	for (const manifestName of SHARED_MANIFEST_NAMES) {
		const owners: string[] = [];
		for (const node of input.nodes) {
			if (!node.owns?.length) continue;
			const roleName = input.cfg.roleProfiles[node.role]
				? node.role
				: input.cfg.defaults.defaultRole;
			if (!isWriteDagNode(node, input.cfg.roleProfiles[roleName])) continue;
			if (matchesRootManifest(node.owns, manifestName)) {
				owners.push(node.id);
			}
		}
		if (owners.length > 1) {
			errors.push(
				`root manifest/lockfile "${manifestName}" may only be owned by 1 write node across the DAG (claimed by: ${owners.join(', ')})`,
			);
		}
	}

	return { ok: errors.length === 0, errors, lanes: input.nodes.length };
}

/**
 * Top-level heavy dirs the hub symlinks into isolated worktrees (`prepareWorkspace`).
 * Diff collection and lane audits must treat these hub-created symlinks as infrastructure,
 * not worker edits, or every isolated write fails lane ownership on `node_modules`.
 */
export function hubCreatedHeavySymlinks(workDir: string): string[] {
	return ['node_modules', '.venv'].filter((name) => {
		try {
			return lstatSync(join(workDir, name)).isSymbolicLink();
		} catch {
			return false;
		}
	});
}

function resolveCanonical(targetPath: string): string {
	const abs = resolve(targetPath);
	const tail: string[] = [];
	let cur = abs;
	while (!existsSync(cur)) {
		const parent = dirname(cur);
		if (parent === cur) break;
		tail.unshift(basename(cur));
		cur = parent;
	}
	const realBase = existsSync(cur) ? realpathSync(cur) : cur;
	return tail.length > 0 ? join(realBase, ...tail) : realBase;
}

/**
 * Checks whether writing `targetFile` under `repoRoot` stays strictly within canonical worktree boundaries
 * (preventing symlink escapes) and matches at least one `owns` glob.
 */
export function checkLaneFileWrite(input: {
	owns: string[];
	targetFile: string;
	repoRoot: string;
}): LaneWriteCheckResult {
	for (const glob of input.owns) {
		const err = validateOwnsGlob(glob);
		if (err) {
			return { ok: false, relativePath: null, message: `lane-check: ${err}` };
		}
	}
	const realRoot = resolveCanonical(input.repoRoot);
	const resolvedTarget = isAbsolute(input.targetFile)
		? input.targetFile
		: resolve(realRoot, input.targetFile);
	const realTarget = resolveCanonical(resolvedTarget);
	const rel = normalizeRelPath(relative(realRoot, realTarget));

	if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
		return {
			ok: false,
			relativePath: null,
			message: `lane-check: blocked write to "${input.targetFile}" escaping root "${input.repoRoot}"`,
		};
	}

	const match = compileMatcher(input.owns);
	if (!match(rel)) {
		return {
			ok: false,
			relativePath: rel,
			message: `lane-check: blocked write to "${rel}" outside owns [${input.owns.join(', ')}]`,
		};
	}

	return { ok: true, relativePath: rel };
}

function runGitZ(cwd: string, args: string[]): string[] {
	const raw = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
		cwd,
		env: agentGitEnv(cwd),
		encoding: 'utf8',
		timeout: 5000,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	return raw
		.split('\0')
		.map((s) => normalizeRelPath(s))
		.filter(Boolean);
}

/**
 * Audits a completed lane's worktree or virtual diff against declared `owns` globs.
 * Diffs strictly against immutable `baseCommit` (never mutable `HEAD`), uses `-z` git output,
 * and verifies canonical `realpathSync` containment inside `workDir`.
 */
export function auditLaneWorktree(input: {
	laneId: string;
	owns: string[];
	workDir?: string | null;
	baseCommit?: string | null;
	virtualChangedFiles?: string[];
}): LaneAuditResult {
	for (const glob of input.owns) {
		const globErr = validateOwnsGlob(glob);
		if (globErr) {
			return { ok: false, lane: input.laneId, violations: [globErr], checked: 0 };
		}
	}

	const match = compileMatcher(input.owns);

	if (input.virtualChangedFiles) {
		const cleanPaths = [
			...new Set(
				input.virtualChangedFiles.map((raw) => {
					const stripped = raw.replace(/^[MADRCU?!]{1,2}\s+/, '');
					return normalizeRelPath(stripped);
				}),
			),
		].filter(Boolean);
		const violations = cleanPaths.filter((p) => !match(p));
		return {
			ok: violations.length === 0,
			lane: input.laneId,
			violations,
			checked: cleanPaths.length,
		};
	}

	if (!input.workDir || !existsSync(input.workDir)) {
		return {
			ok: false,
			lane: input.laneId,
			violations: ['missing lane workDir for audit'],
			checked: 0,
		};
	}

	const baseRef = input.baseCommit?.trim() || 'HEAD';
	let touched: string[];
	try {
		const tracked = runGitZ(input.workDir, ['diff', '--no-renames', '--name-only', '-z', baseRef]);
		const untracked = runGitZ(input.workDir, ['ls-files', '--others', '--exclude-standard', '-z']);
		touched = [...new Set([...tracked, ...untracked])].toSorted();
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			lane: input.laneId,
			violations: [`git audit failed: ${msg}`],
			checked: 0,
		};
	}

	const heavySymlinks = hubCreatedHeavySymlinks(input.workDir);
	const audited = heavySymlinks.length
		? touched.filter(
				(filePath) =>
					!heavySymlinks.some((name) => filePath === name || filePath.startsWith(`${name}/`)),
			)
		: touched;

	const violations: string[] = [];
	const realRoot = realpathSync(input.workDir);
	for (const filePath of audited) {
		const fullPath = resolve(realRoot, filePath);
		if (existsSync(fullPath)) {
			const canonical = resolveCanonical(fullPath);
			const rel = normalizeRelPath(relative(realRoot, canonical));
			if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
				violations.push(`${filePath} (symlink escape)`);
				continue;
			}
		}
		if (!match(filePath)) {
			violations.push(filePath);
		}
	}

	return {
		ok: violations.length === 0,
		lane: input.laneId,
		violations,
		checked: audited.length,
	};
}

/**
 * Parses unified diff headers (`diff --git`, `---`, `+++`, `rename`) and detects symlink file modes (`120000`)
 * or path-traversal targets before invoking `git apply`.
 */
export function parsePatchTouchedFiles(diffText: string): {
	files: string[];
	hasSymlinkMode: boolean;
	traversalPaths: string[];
} {
	const files = new Set<string>();
	const traversalPaths = new Set<string>();
	let hasSymlinkMode = false;

	const recordCandidate = (raw: string) => {
		const withoutTabMeta = raw.split('\t')[0] ?? raw;
		const unquoted = withoutTabMeta
			.trim()
			.replace(/^"(.*)"$/, '$1')
			.trim();
		if (!unquoted || unquoted === '/dev/null') return;
		const stripped = unquoted.replace(/^(?:a|b)\//, '');
		if (stripped.startsWith('/') || stripped.split('/').includes('..') || stripped.includes('\0')) {
			traversalPaths.add(stripped);
			return;
		}
		files.add(normalizeRelPath(stripped));
	};

	for (const line of diffText.split(/\r?\n/)) {
		if (/^(?:new file |deleted file |old |new )?mode 120000\b/.test(line)) {
			hasSymlinkMode = true;
			continue;
		}
		if (line.startsWith('diff --git ')) {
			const match =
				line.match(/^diff --git "a\/(.+?)" "b\/(.+)"$/)
				?? line.match(/^diff --git a\/(.+?) b\/(.+)$/);
			if (match) {
				recordCandidate(match[1]!);
				recordCandidate(match[2]!);
			}
			continue;
		}
		if (line.startsWith('--- ')) {
			recordCandidate(line.slice(4));
			continue;
		}
		if (line.startsWith('+++ ')) {
			recordCandidate(line.slice(4));
			continue;
		}
		if (line.startsWith('rename from ')) {
			recordCandidate(line.slice(12));
			continue;
		}
		if (line.startsWith('rename to ')) {
			recordCandidate(line.slice(10));
		}
	}

	return {
		files: [...files].toSorted(),
		hasSymlinkMode,
		traversalPaths: [...traversalPaths],
	};
}

export function countUnifiedDiffLines(diffText: string): number {
	if (!diffText) return 0;
	let count = 0;
	for (const line of diffText.split(/\r?\n/)) {
		if (
			(line.startsWith('+') && !line.startsWith('+++'))
			|| (line.startsWith('-') && !line.startsWith('---'))
		) {
			count++;
		}
	}
	return count;
}

/**
 * Authoritative SQLite-backed stop-check replacing ambient `VERIFIER_PASSED=1`.
 * Medium+ write diffs (`> 1` modified file OR `>= minLines` changed lines) require either a passing
 * `gateReport` or a fresh `verifier` worker run completed strictly at or after the latest write run.
 */
export function evaluateStopCheck(input: {
	store: HubStore;
	taskId?: string;
	contextId?: string;
	diffText: string;
	changedFiles: string[];
	roleReadOnly?: boolean;
	gatePassed?: boolean;
	minLines?: number;
}): StopCheckResult {
	const fileCount = input.changedFiles.length;
	const lineCount = countUnifiedDiffLines(input.diffText);
	const minLines = input.minLines ?? 30;

	if (input.roleReadOnly) {
		return { ok: true, required: false, verifierFresh: true, fileCount, lineCount };
	}

	const required = fileCount > 0 && (fileCount > 1 || lineCount >= minLines);
	if (!required) {
		return { ok: true, required: false, verifierFresh: true, fileCount, lineCount };
	}

	if (input.gatePassed === true) {
		return { ok: true, required: true, verifierFresh: true, fileCount, lineCount };
	}

	const runs = input.store.listWorkerRuns({
		...(input.taskId ? { taskId: input.taskId } : {}),
		...(input.contextId && !input.taskId ? { contextId: input.contextId } : {}),
		limit: 100,
	});

	let latestWriteMs = 0;
	let latestVerifierPassMs = -1;

	for (const r of runs) {
		const ts = Date.parse(r.createdAt);
		if (Number.isNaN(ts)) continue;
		if (r.role === 'verifier') {
			if (r.status === 'completed' && (r.exitCode === 0 || r.exitCode === null)) {
				if (ts > latestVerifierPassMs) latestVerifierPassMs = ts;
			}
		} else if (
			r.role !== 'reviewer'
			&& r.role !== 'challenger'
			&& r.role !== 'juror'
			&& r.role !== 'scout'
			&& r.status === 'completed'
		) {
			if (ts > latestWriteMs) latestWriteMs = ts;
		}
	}

	const verifierFresh = latestVerifierPassMs >= 0 && latestVerifierPassMs >= latestWriteMs;
	if (!verifierFresh) {
		return {
			ok: false,
			required: true,
			verifierFresh: false,
			fileCount,
			lineCount,
			reason: `verifier_required: medium+ diff (${fileCount} files, ${lineCount} lines) lacks a fresh passing verifier run after latest write`,
		};
	}

	return { ok: true, required: true, verifierFresh: true, fileCount, lineCount };
}
