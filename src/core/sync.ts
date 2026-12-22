import { randomUUID } from 'node:crypto';
import {
	type Dirent,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createDefu } from 'defu';
import which from 'which';
import YAML from 'yaml';
import { toErrorMessage } from './errors';
import { listHarnessConfigs } from './harnesses';
import { validateRepoOrchestrationOverride } from './orchestrationConfig';
import { confinePath } from './sandbox';
import { assertSafeLocalLlmUrl, redactSecrets } from './security';
import type { HubConfig, MemoryEntry, RoleProfileConfig } from './types';

// Keep incoming arrays as-is (do not concatenate CLI args arrays on repeated syncs)
const mergeConfigJson = createDefu((obj, key, value) => {
	if (Array.isArray(obj[key]) && Array.isArray(value)) {
		return true;
	}
});

// --- Path Containment & Atomic Write Helpers ---

function normalizeRepoRoot(repoRoot: string): string {
	const abs = resolve(repoRoot);
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

function isRealPathInside(candidateReal: string, realRoot: string): boolean {
	const rel = relative(realRoot, candidateReal);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

type ConfineReadResult =
	| { ok: true; realPath: string }
	| { ok: false; reason: 'missing' | 'symlink_escape'; error?: string };

function confineReadFile(absPath: string, realRoot: string): ConfineReadResult {
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(absPath);
	} catch {
		return { ok: false, reason: 'missing' };
	}
	try {
		const realPath = realpathSync(absPath);
		if (!isRealPathInside(realPath, realRoot)) {
			return {
				ok: false,
				reason: 'symlink_escape',
				error: `Skipped symlink outside repository root: ${absPath}`,
			};
		}
		if (!st.isFile() && !st.isSymbolicLink()) {
			return { ok: false, reason: 'missing' };
		}
		return { ok: true, realPath };
	} catch {
		if (st.isSymbolicLink()) {
			return {
				ok: false,
				reason: 'symlink_escape',
				error: `Skipped broken or escaping symlink: ${absPath}`,
			};
		}
		return { ok: false, reason: 'missing' };
	}
}

// A root at or above the home directory would turn project-scoped files such as
// .mcp.json or AGENTS.md into the user's global harness configuration.
function homeRootError(realRoot: string): string | null {
	const realHome = normalizeRepoRoot(homedir());
	if (!isRealPathInside(realHome, realRoot)) return null;
	return `Refusing to sync into ${realRoot}: it is the home directory or one of its parents, so these files would become global harness configuration. Run the sync from a project folder (for the UI and HTTP API, start the hub from one), and manage global configs outside agent-hub (for example from ~/.agents/model/mcp.yaml).`;
}

function confineWriteTarget(
	relTarget: string,
	repoRoot: string,
	realRoot: string,
): { ok: true; absPath: string } | { ok: false; error: string } {
	const homeError = homeRootError(realRoot);
	if (homeError) return { ok: false, error: homeError };

	let absTarget: string;
	try {
		absTarget = confinePath(join(resolve(repoRoot), relTarget), resolve(repoRoot));
	} catch (err) {
		return { ok: false, error: toErrorMessage(err) };
	}

	try {
		const st = lstatSync(absTarget);
		if (st.isSymbolicLink()) {
			return {
				ok: false,
				error: `Refusing to write through symlink target: ${relTarget}`,
			};
		}
	} catch {
		// Target does not exist yet — validate ancestor chain below.
	}

	let cursor = dirname(absTarget);
	while (!existsSync(cursor)) {
		const parent = dirname(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}

	try {
		const realAncestor = realpathSync(cursor);
		if (!isRealPathInside(realAncestor, realRoot)) {
			return {
				ok: false,
				error: `Refusing to write outside repository root: ${relTarget}`,
			};
		}
	} catch (err) {
		return { ok: false, error: toErrorMessage(err) };
	}

	return { ok: true, absPath: absTarget };
}

function writeFileAtomic(absTarget: string, content: string): void {
	const dir = dirname(absTarget);
	mkdirSync(dir, { recursive: true });
	const tmpPath = join(dir, `.agent-hub-sync-${process.pid}-${randomUUID().slice(0, 8)}.tmp`);
	try {
		writeFileSync(tmpPath, content, 'utf8');
		renameSync(tmpPath, absTarget);
	} catch (err) {
		try {
			rmSync(tmpPath, { force: true });
		} catch {
			// Best-effort cleanup of temp file
		}
		throw err;
	}
}

// --- Automated Config Sync for 6+ Harnesses ---

export interface HarnessSyncPlanItem {
	harnessId: string;
	name: string;
	targetFile: string;
	status: 'create' | 'update' | 'unchanged' | 'error';
	content: string;
	error?: string;
}

const HARNESS_TARGET_FILES: Record<string, string> = {
	'claude-code': '.mcp.json',
	antigravity: '.agents/mcp_config.json',
	opencode: 'opencode.json',
	pi: '.pi/mcp.json',
	copilot: '.vscode/mcp.json',
	amp: '.amp/settings.json',
	codex: '.codex/mcp.json',
	acp: '.zed/agent-hub-acp.json',
};

const LEGACY_STDIO_KEYS = new Set(['agent-hub-stdio', 'agent-hub-local', 'agent-hub']);

function pruneLegacyStdioEntries(obj: Record<string, unknown>): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...obj };
	for (const containerKey of ['mcpServers', 'mcp', 'servers']) {
		const section = copy[containerKey];
		if (section && typeof section === 'object' && !Array.isArray(section)) {
			const cleaned: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(section as Record<string, unknown>)) {
				if (LEGACY_STDIO_KEYS.has(k)) continue;
				cleaned[k] = v;
			}
			copy[containerKey] = cleaned;
		}
	}
	return copy;
}

export function buildHarnessSyncPlan(
	publicUrl: string,
	cliEntryPath: string,
	repoRoot: string = process.cwd(),
): HarnessSyncPlanItem[] {
	const configs = listHarnessConfigs(publicUrl, cliEntryPath);
	const realRoot = normalizeRepoRoot(repoRoot);
	return configs.map((h) => {
		const relTarget = HARNESS_TARGET_FILES[h.id] || `.agent-hub/${h.id}.json`;
		const writeCheck = confineWriteTarget(relTarget, repoRoot, realRoot);
		let finalContent = h.snippet.trim();
		if (!writeCheck.ok) {
			return {
				harnessId: h.id,
				name: h.name,
				targetFile: relTarget,
				status: 'error',
				content: '',
				error: writeCheck.error,
			};
		}

		const absTarget = writeCheck.absPath;
		let status: HarnessSyncPlanItem['status'] = 'create';

		if (existsSync(absTarget)) {
			const currentRaw = readFileSync(absTarget, 'utf8').trim();
			let existingParsed: unknown;
			try {
				existingParsed = JSON.parse(currentRaw);
			} catch (err) {
				return {
					harnessId: h.id,
					name: h.name,
					targetFile: relTarget,
					status: 'error',
					content: currentRaw,
					error: `Invalid JSON in existing "${relTarget}" (${toErrorMessage(err)}). Fix it manually so non-hub MCP servers are not overwritten.`,
				};
			}

			if (!existingParsed || typeof existingParsed !== 'object' || Array.isArray(existingParsed)) {
				return {
					harnessId: h.id,
					name: h.name,
					targetFile: relTarget,
					status: 'error',
					content: currentRaw,
					error: `Existing "${relTarget}" must contain a JSON object; refusing to overwrite.`,
				};
			}

			const incomingParsed = JSON.parse(finalContent) as Record<string, unknown>;
			// Prune legacy duplicate agent-hub-stdio/agent-hub-local entries while preserving user MCP servers
			const prunedExisting = pruneLegacyStdioEntries(existingParsed as Record<string, unknown>);
			// defu gives priority to incoming keys while recursively preserving existing keys & blocking prototype pollution
			const merged = mergeConfigJson(incomingParsed, prunedExisting);
			finalContent = JSON.stringify(merged, null, 2);
			const normalizedExisting = JSON.stringify(existingParsed, null, 2);
			status = normalizedExisting === finalContent ? 'unchanged' : 'update';
		}

		return {
			harnessId: h.id,
			name: h.name,
			targetFile: relTarget,
			status,
			content: finalContent,
		};
	});
}

export function applyHarnessSync(
	publicUrl: string,
	cliEntryPath: string,
	repoRoot: string = process.cwd(),
	selectedHarnessIds?: string[],
): { written: string[]; unchanged: string[]; plan: HarnessSyncPlanItem[] } {
	const plan = buildHarnessSyncPlan(publicUrl, cliEntryPath, repoRoot).filter(
		(item) => !selectedHarnessIds?.length || selectedHarnessIds.includes(item.harnessId),
	);

	const errors = plan.filter((item) => item.status === 'error');
	if (errors.length > 0) {
		throw new Error(
			[
				...new Set(
					errors.map((item) => item.error ?? `Failed harness sync for ${item.targetFile}`),
				),
			].join(' | '),
		);
	}

	const realRoot = normalizeRepoRoot(repoRoot);
	const resolvedTargets = new Map<string, string>();
	for (const item of plan) {
		if (item.status === 'unchanged') continue;
		const writeCheck = confineWriteTarget(item.targetFile, repoRoot, realRoot);
		if (!writeCheck.ok) {
			throw new Error(writeCheck.error);
		}
		resolvedTargets.set(item.targetFile, writeCheck.absPath);
	}

	const written: string[] = [];
	const unchanged: string[] = [];

	for (const item of plan) {
		if (item.status === 'unchanged') {
			unchanged.push(item.targetFile);
			continue;
		}
		const absTarget = resolvedTargets.get(item.targetFile);
		if (!absTarget) continue;
		writeFileAtomic(absTarget, `${item.content.trim()}\n`);
		written.push(item.targetFile);
	}
	return { written, unchanged, plan };
}

// --- Canonical Project Instructions Sync (AGENTS.md + .agents/ -> Copilot / OpenCode) ---

export const MANAGED_BLOCK_START = '<!-- agent-hub:managed:start -->';
export const MANAGED_BLOCK_END = '<!-- agent-hub:managed:end -->';
export const MANAGED_BLOCK_ESCAPED_START = '<!-- agent-hub:managed-escaped:start -->';
export const MANAGED_BLOCK_ESCAPED_END = '<!-- agent-hub:managed-escaped:end -->';

const MAX_AGENTS_MD_BYTES = 64 * 1024;
const MAX_README_BYTES = 8 * 1024;
const MAX_RULE_FILE_BYTES = 4 * 1024;
const MAX_RULES_TOTAL_BYTES = 24 * 1024;
const MAX_RULES_DEPTH = 4;

export type InstructionTargetId = 'agents-md' | 'copilot-md' | 'opencode-md';

export const VALID_INSTRUCTION_TARGET_IDS: readonly InstructionTargetId[] = [
	'agents-md',
	'copilot-md',
	'opencode-md',
];

export interface InstructionTarget {
	id: InstructionTargetId;
	label: string;
	targetFile: string;
	harness: string;
	content: string;
	status: 'create' | 'update' | 'unchanged' | 'error';
	error?: string;
}

export interface InstructionSourceSummary {
	agentsMdPresent: boolean;
	agentsDirFiles: string[];
	skillCount: number;
	ruleCount: number;
	orchestrationOverride: string | null;
	memoryCount: number;
	skippedSymlinks: string[];
	dlpRedactions: number;
	warnings: string[];
}

export interface InstructionSyncPlan {
	targets: InstructionTarget[];
	sources: InstructionSourceSummary;
}

export type ManagedBlockParseResult =
	| { state: 'none' }
	| {
			state: 'valid';
			startLine: number;
			endLine: number;
			blockStartOffset: number;
			blockEndOffset: number;
			beforeText: string;
			innerText: string;
			afterText: string;
	  }
	| { state: 'malformed'; error: string };

interface LineSpan {
	text: string;
	startOffset: number;
	endOffset: number;
}

function splitLinesWithOffsets(content: string): LineSpan[] {
	const lines: LineSpan[] = [];
	let pos = 0;
	while (pos < content.length) {
		const lfIdx = content.indexOf('\n', pos);
		if (lfIdx === -1) {
			lines.push({ text: content.slice(pos), startOffset: pos, endOffset: content.length });
			break;
		}
		const lineEndWithoutEol = lfIdx > pos && content[lfIdx - 1] === '\r' ? lfIdx - 1 : lfIdx;
		lines.push({
			text: content.slice(pos, lineEndWithoutEol),
			startOffset: pos,
			endOffset: lineEndWithoutEol,
		});
		pos = lfIdx + 1;
	}
	return lines;
}

/**
 * CommonMark fenced-code-aware parser for Agent Hub managed blocks.
 * Ignores markers nested inside backtick/tilde code fences and fails closed
 * on unclosed, reversed, or duplicate markers.
 */
export function parseManagedBlock(content: string): ManagedBlockParseResult {
	const lines = splitLinesWithOffsets(content);
	let activeFence: { char: '`' | '~'; length: number } | null = null;
	const startHits: number[] = [];
	const endHits: number[] = [];

	for (let i = 0; i < lines.length; i++) {
		const lineText = lines[i].text;
		if (!activeFence) {
			const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lineText);
			if (openMatch) {
				const marker = openMatch[1];
				const rest = openMatch[2];
				if (!(marker[0] === '`' && rest.includes('`'))) {
					activeFence = { char: marker[0] as '`' | '~', length: marker.length };
					continue;
				}
			}
		} else {
			const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lineText);
			if (
				closeMatch
				&& closeMatch[1][0] === activeFence.char
				&& closeMatch[1].length >= activeFence.length
			) {
				activeFence = null;
			}
			continue;
		}

		const trimmed = lineText.trim();
		if (trimmed === MANAGED_BLOCK_START) {
			startHits.push(i);
		} else if (trimmed === MANAGED_BLOCK_END) {
			endHits.push(i);
		}
	}

	if (startHits.length === 0 && endHits.length === 0) {
		return { state: 'none' };
	}
	if (startHits.length > 1) {
		return {
			state: 'malformed',
			error: `Found ${startHits.length} "${MANAGED_BLOCK_START}" markers; expected at most 1.`,
		};
	}
	if (endHits.length > 1) {
		return {
			state: 'malformed',
			error: `Found ${endHits.length} "${MANAGED_BLOCK_END}" markers; expected at most 1.`,
		};
	}
	if (startHits.length === 1 && endHits.length === 0) {
		return {
			state: 'malformed',
			error: `Unclosed "${MANAGED_BLOCK_START}" marker at line ${startHits[0] + 1} without matching "${MANAGED_BLOCK_END}".`,
		};
	}
	if (startHits.length === 0 && endHits.length === 1) {
		return {
			state: 'malformed',
			error: `Orphan "${MANAGED_BLOCK_END}" marker at line ${endHits[0] + 1} without matching "${MANAGED_BLOCK_START}".`,
		};
	}

	const startLine = startHits[0];
	const endLine = endHits[0];
	if (endLine <= startLine) {
		return {
			state: 'malformed',
			error: `Reversed managed block markers ("${MANAGED_BLOCK_END}" at line ${endLine + 1} before "${MANAGED_BLOCK_START}" at line ${startLine + 1}).`,
		};
	}

	const blockStartOffset = lines[startLine].startOffset;
	const blockEndOffset = lines[endLine].endOffset;
	const beforeText = content.slice(0, blockStartOffset);
	const afterText = content.slice(blockEndOffset);
	const innerStart =
		startLine + 1 <= endLine ? lines[startLine + 1].startOffset : lines[endLine].startOffset;
	const innerEnd = lines[endLine].startOffset;
	const innerText = content.slice(innerStart, innerEnd);

	return {
		state: 'valid',
		startLine,
		endLine,
		blockStartOffset,
		blockEndOffset,
		beforeText,
		innerText,
		afterText,
	};
}

export function neutralizeManagedMarkers(text: string): {
	sanitized: string;
	replacedCount: number;
} {
	let replacedCount = 0;
	const sanitized = text
		.replaceAll(MANAGED_BLOCK_START, () => {
			replacedCount += 1;
			return MANAGED_BLOCK_ESCAPED_START;
		})
		.replaceAll(MANAGED_BLOCK_END, () => {
			replacedCount += 1;
			return MANAGED_BLOCK_ESCAPED_END;
		});
	return { sanitized, replacedCount };
}

function findTrailingOpenFence(text: string): { char: '`' | '~'; length: number } | null {
	let activeFence: { char: '`' | '~'; length: number } | null = null;
	for (const lineText of text.split(/\r?\n/)) {
		if (!activeFence) {
			const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lineText);
			if (openMatch) {
				const marker = openMatch[1];
				const rest = openMatch[2];
				if (!(marker[0] === '`' && rest.includes('`'))) {
					activeFence = { char: marker[0] as '`' | '~', length: marker.length };
				}
			}
		} else {
			const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lineText);
			if (
				closeMatch
				&& closeMatch[1][0] === activeFence.char
				&& closeMatch[1].length >= activeFence.length
			) {
				activeFence = null;
			}
		}
	}
	return activeFence;
}

export function applyManagedBlock(
	existingContent: string | null,
	defaultHeader: string,
	managedBody: string,
):
	| { ok: true; content: string; status: 'create' | 'update' | 'unchanged'; escapedMarkers: number }
	| { ok: false; content: string; status: 'error'; error: string } {
	const eol = existingContent !== null && existingContent.includes('\r\n') ? '\r\n' : '\n';
	const { sanitized, replacedCount } = neutralizeManagedMarkers(managedBody);
	let normalizedBody = sanitized.replace(/\r?\n/g, eol).trimEnd();
	const bodyOpenFence = findTrailingOpenFence(normalizedBody);
	if (bodyOpenFence) {
		normalizedBody = `${normalizedBody}${eol}${bodyOpenFence.char.repeat(bodyOpenFence.length)}`;
	}
	const fencedBlock = `${MANAGED_BLOCK_START}${eol}${normalizedBody}${eol}${MANAGED_BLOCK_END}`;

	if (existingContent === null) {
		const headerNorm = defaultHeader.trimEnd().replace(/\r?\n/g, '\n');
		return {
			ok: true,
			content: `${headerNorm}\n\n${fencedBlock}\n`,
			status: 'create',
			escapedMarkers: replacedCount,
		};
	}

	const parsed = parseManagedBlock(existingContent);
	if (parsed.state === 'malformed') {
		return {
			ok: false,
			content: existingContent,
			status: 'error',
			error: parsed.error,
		};
	}

	if (parsed.state === 'valid') {
		const nextContent =
			existingContent.slice(0, parsed.blockStartOffset)
			+ fencedBlock
			+ existingContent.slice(parsed.blockEndOffset);
		return {
			ok: true,
			content: nextContent,
			status: nextContent === existingContent ? 'unchanged' : 'update',
			escapedMarkers: replacedCount,
		};
	}

	const existingOpenFence = findTrailingOpenFence(existingContent);
	const closedExisting = existingOpenFence
		? `${existingContent.endsWith('\n') ? existingContent : `${existingContent}${eol}`}${existingOpenFence.char.repeat(existingOpenFence.length)}${eol}`
		: existingContent;

	let nextContent: string;
	if (!closedExisting) {
		nextContent = `${fencedBlock}${eol}`;
	} else if (closedExisting.endsWith(`${eol}${eol}`) || closedExisting.endsWith('\n\n')) {
		nextContent = `${closedExisting}${fencedBlock}${eol}`;
	} else if (closedExisting.endsWith('\n')) {
		nextContent = `${closedExisting}${eol}${fencedBlock}${eol}`;
	} else {
		nextContent = `${closedExisting}${eol}${eol}${fencedBlock}${eol}`;
	}

	return {
		ok: true,
		content: nextContent,
		status: 'update',
		escapedMarkers: replacedCount,
	};
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const buf = Buffer.from(text, 'utf8');
	if (buf.byteLength <= maxBytes) {
		return { text, truncated: false };
	}
	let sliced = buf.subarray(0, maxBytes).toString('utf8');
	if (sliced.endsWith('\uFFFD')) {
		sliced = sliced.slice(0, -1);
	}
	return { text: `${sliced.trimEnd()}\n\n... [truncated at ${maxBytes} bytes]`, truncated: true };
}

function extractUnmanagedProse(content: string, parsed: ManagedBlockParseResult): string {
	if (parsed.state === 'valid') {
		const combined = [parsed.beforeText.trimEnd(), parsed.afterText.trimStart()]
			.filter(Boolean)
			.join('\n\n');
		return combined.trim();
	}
	return content.trim();
}

function parseSkillFrontmatter(
	raw: string,
	folderName: string,
): { name: string; description: string; warning?: string } {
	const normalized = raw.replace(/^\uFEFF/, '');
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(normalized);
	if (!match) {
		return {
			name: folderName,
			description: 'No YAML frontmatter description provided.',
			warning: `Skill "${folderName}" missing YAML frontmatter; used folder name fallback.`,
		};
	}

	try {
		const parsed: unknown = YAML.parse(match[1]);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return {
				name: folderName,
				description: 'Invalid YAML frontmatter.',
				warning: `Skill "${folderName}" frontmatter is not an object; used folder name fallback.`,
			};
		}
		const rec = parsed as Record<string, unknown>;
		const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : folderName;
		const rawDesc = typeof rec.description === 'string' ? rec.description : '';
		const description = rawDesc.replace(/\s+/g, ' ').trim() || 'No description provided.';
		return { name, description };
	} catch (err) {
		return {
			name: folderName,
			description: 'Invalid YAML frontmatter.',
			warning: `Skill "${folderName}" frontmatter YAML parse error (${toErrorMessage(err)}); used folder name fallback.`,
		};
	}
}

function collectRuleMarkdownFiles(
	dirAbs: string,
	relPrefix: string,
	depth: number,
	realRoot: string,
	skippedSymlinks: string[],
): string[] {
	if (depth > MAX_RULES_DEPTH) return [];
	let entries: Dirent[];
	try {
		entries = readdirSync(dirAbs, { withFileTypes: true });
	} catch {
		return [];
	}

	const sortedNames = entries.map((e) => e.name).toSorted();
	const out: string[] = [];

	for (const name of sortedNames) {
		if (name.startsWith('.') || name === 'node_modules') continue;
		const childAbs = join(dirAbs, name);
		const childRel = `${relPrefix}/${name}`;
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(childAbs);
		} catch {
			continue;
		}
		try {
			const childReal = realpathSync(childAbs);
			if (!isRealPathInside(childReal, realRoot)) {
				skippedSymlinks.push(childRel);
				continue;
			}
			if (st.isDirectory() || (st.isSymbolicLink() && lstatSync(childReal).isDirectory())) {
				out.push(
					...collectRuleMarkdownFiles(childReal, childRel, depth + 1, realRoot, skippedSymlinks),
				);
			} else if (name.endsWith('.md')) {
				out.push(childRel);
			}
		} catch {
			if (st.isSymbolicLink()) {
				skippedSymlinks.push(childRel);
			}
		}
	}

	return out;
}

interface CanonicalSourcesData {
	agentsMdExists: boolean;
	agentsMdContent: string | null;
	agentsMdUnmanaged: string;
	agentsMdFenceError: string | null;
	agentsReadme: string | null;
	rules: Array<{ relPath: string; content: string }>;
	skills: Array<{ folder: string; name: string; description: string }>;
	orchestrationLine: string | null;
	summary: InstructionSourceSummary;
}

// A refused root is never read: at home its AGENTS.md and .agents/ are the user's global files.
function noCanonicalSources(memoryCount: number): CanonicalSourcesData {
	return {
		agentsMdExists: false,
		agentsMdContent: null,
		agentsMdUnmanaged: '',
		agentsMdFenceError: null,
		agentsReadme: null,
		rules: [],
		skills: [],
		orchestrationLine: null,
		summary: {
			agentsMdPresent: false,
			agentsDirFiles: [],
			skillCount: 0,
			ruleCount: 0,
			orchestrationOverride: null,
			memoryCount,
			skippedSymlinks: [],
			dlpRedactions: 0,
			warnings: [],
		},
	};
}

function readCanonicalSources(
	repoRoot: string,
	realRoot: string,
	memoryCount: number,
): CanonicalSourcesData {
	const warnings: string[] = [];
	const skippedSymlinks: string[] = [];
	const agentsDirFiles: string[] = [];

	const agentsMdAbs = join(resolve(repoRoot), 'AGENTS.md');
	const agentsMdRead = confineReadFile(agentsMdAbs, realRoot);
	let agentsMdExists = false;
	let agentsMdContent: string | null = null;
	let agentsMdUnmanaged = '';
	let agentsMdFenceError: string | null = null;

	if (agentsMdRead.ok) {
		agentsMdExists = true;
		agentsMdContent = readFileSync(agentsMdRead.realPath, 'utf8');
		const parsedAgentsMd = parseManagedBlock(agentsMdContent);
		if (parsedAgentsMd.state === 'malformed') {
			agentsMdFenceError = `Malformed managed block in AGENTS.md: ${parsedAgentsMd.error}`;
			warnings.push(agentsMdFenceError);
		} else {
			const rawUnmanaged = extractUnmanagedProse(agentsMdContent, parsedAgentsMd);
			const bounded = truncateUtf8(rawUnmanaged, MAX_AGENTS_MD_BYTES);
			agentsMdUnmanaged = bounded.text;
			if (bounded.truncated) {
				warnings.push(`AGENTS.md unmanaged prose truncated to ${MAX_AGENTS_MD_BYTES} bytes.`);
			}
		}
	} else if (agentsMdRead.reason === 'symlink_escape') {
		skippedSymlinks.push('AGENTS.md');
		warnings.push(agentsMdRead.error ?? 'Skipped AGENTS.md symlink outside repository root.');
	}

	let agentsReadme: string | null = null;
	const readmeRead = confineReadFile(join(resolve(repoRoot), '.agents', 'README.md'), realRoot);
	if (readmeRead.ok) {
		agentsDirFiles.push('.agents/README.md');
		const bounded = truncateUtf8(
			readFileSync(readmeRead.realPath, 'utf8').trim(),
			MAX_README_BYTES,
		);
		agentsReadme = bounded.text;
		if (bounded.truncated) {
			warnings.push(`.agents/README.md truncated to ${MAX_README_BYTES} bytes.`);
		}
	} else if (readmeRead.reason === 'symlink_escape') {
		skippedSymlinks.push('.agents/README.md');
		warnings.push(readmeRead.error ?? 'Skipped .agents/README.md symlink outside repository root.');
	}

	const rules: Array<{ relPath: string; content: string }> = [];
	const rulesRootAbs = join(resolve(repoRoot), '.agents', 'rules');
	const ruleCandidates = collectRuleMarkdownFiles(
		rulesRootAbs,
		'.agents/rules',
		1,
		realRoot,
		skippedSymlinks,
	);
	let totalRuleBytes = 0;
	for (const relRule of ruleCandidates) {
		const readRes = confineReadFile(join(resolve(repoRoot), relRule), realRoot);
		if (!readRes.ok) {
			if (readRes.reason === 'symlink_escape') {
				skippedSymlinks.push(relRule);
				warnings.push(readRes.error ?? `Skipped escaping symlink ${relRule}.`);
			}
			continue;
		}
		if (totalRuleBytes >= MAX_RULES_TOTAL_BYTES) {
			warnings.push(
				`Skipped "${relRule}" because .agents/rules total budget (${MAX_RULES_TOTAL_BYTES} bytes) was reached.`,
			);
			continue;
		}
		const rawRule = readFileSync(readRes.realPath, 'utf8').trim();
		if (!rawRule) continue;
		const perFileBounded = truncateUtf8(rawRule, MAX_RULE_FILE_BYTES);
		const remaining = MAX_RULES_TOTAL_BYTES - totalRuleBytes;
		const totalBounded = truncateUtf8(perFileBounded.text, remaining);
		if (perFileBounded.truncated || totalBounded.truncated) {
			warnings.push(`Rule "${relRule}" was truncated to stay within rules size budget.`);
		}
		totalRuleBytes += Buffer.byteLength(totalBounded.text, 'utf8');
		agentsDirFiles.push(relRule);
		rules.push({ relPath: relRule, content: totalBounded.text });
	}

	const skills: Array<{ folder: string; name: string; description: string }> = [];
	const skillsDirAbs = join(resolve(repoRoot), '.agents', 'skills');
	if (existsSync(skillsDirAbs)) {
		let dirEntries: Dirent[] = [];
		try {
			dirEntries = readdirSync(skillsDirAbs, { withFileTypes: true });
		} catch {
			dirEntries = [];
		}
		for (const folderName of dirEntries.map((e) => e.name).toSorted()) {
			if (folderName.startsWith('.')) continue;
			const skillRel = `.agents/skills/${folderName}/SKILL.md`;
			const readRes = confineReadFile(join(resolve(repoRoot), skillRel), realRoot);
			if (!readRes.ok) {
				if (readRes.reason === 'symlink_escape') {
					skippedSymlinks.push(skillRel);
					warnings.push(readRes.error ?? `Skipped escaping symlink ${skillRel}.`);
				}
				continue;
			}
			agentsDirFiles.push(skillRel);
			const parsed = parseSkillFrontmatter(readFileSync(readRes.realPath, 'utf8'), folderName);
			if (parsed.warning) warnings.push(parsed.warning);
			skills.push({ folder: folderName, name: parsed.name, description: parsed.description });
		}
	}

	// Read only repo-local orchestration.local.{yaml,json}; never inspect ~/.agents/ or .agents/mcp_config.json.
	let orchestrationOverride: string | null = null;
	let orchestrationLine: string | null = null;
	for (const relOrch of ['.agents/orchestration.local.yaml', '.agents/orchestration.local.json']) {
		const readRes = confineReadFile(join(resolve(repoRoot), relOrch), realRoot);
		if (!readRes.ok) {
			if (readRes.reason === 'symlink_escape') {
				skippedSymlinks.push(relOrch);
				warnings.push(readRes.error ?? `Skipped escaping symlink ${relOrch}.`);
			}
			continue;
		}
		const validation = validateRepoOrchestrationOverride(
			readFileSync(readRes.realPath, 'utf8'),
			relOrch,
		);
		if (!validation.ok) {
			warnings.push(`Ignored untrusted/invalid ${relOrch}: ${validation.error}`);
			continue;
		}
		agentsDirFiles.push(relOrch);
		orchestrationOverride = relOrch;
		const parts: string[] = [];
		if (validation.summary.overriddenRoleProfiles.length > 0) {
			parts.push(`roleProfiles: ${validation.summary.overriddenRoleProfiles.join(', ')}`);
		}
		if (validation.summary.overriddenRuntimes.length > 0) {
			parts.push(`runtimes: ${validation.summary.overriddenRuntimes.join(', ')}`);
		}
		if (validation.summary.maxDepth !== undefined) {
			parts.push(`max_depth: ${validation.summary.maxDepth}`);
		}
		if (validation.summary.defaultEffort) {
			parts.push(`effort.default: ${validation.summary.defaultEffort}`);
		}
		if (validation.summary.highRiskTriggerCount !== undefined) {
			parts.push(`high_risk_triggers: ${validation.summary.highRiskTriggerCount}`);
		}
		orchestrationLine = `Validated \`${relOrch}\` (${parts.join('; ') || 'defaults verified'})`;
		break;
	}

	for (const skipped of skippedSymlinks) {
		if (!warnings.some((w) => w.includes(skipped))) {
			warnings.push(`Skipped escaping symlink: ${skipped}`);
		}
	}

	return {
		agentsMdExists,
		agentsMdContent,
		agentsMdUnmanaged,
		agentsMdFenceError,
		agentsReadme,
		rules,
		skills,
		orchestrationLine,
		summary: {
			agentsMdPresent: agentsMdExists,
			agentsDirFiles: agentsDirFiles.toSorted(),
			skillCount: skills.length,
			ruleCount: rules.length,
			orchestrationOverride,
			memoryCount,
			skippedSymlinks: skippedSymlinks.toSorted(),
			dlpRedactions: 0,
			warnings,
		},
	};
}

function formatMemorySectionList(items: MemoryEntry[]): string {
	return items.map((m) => `- **${m.title}** _(${m.sourceHarness})_: ${m.content}`).join('\n');
}

function summarizeRoleChain(rc: RoleProfileConfig): string {
	if (rc.models && rc.models.length > 0) {
		return rc.models
			.slice(0, 3)
			.map((m) => (typeof m === 'string' ? m : m.model))
			.join(' -> ');
	}
	const chain = rc.backends ?? rc.members ?? [];
	return chain.length > 0 ? chain.slice(0, 3).join(' -> ') : '-';
}

function buildRoleProfileTable(cfg: HubConfig): string {
	const entries = Object.entries(cfg.roleProfiles).toSorted(([a], [b]) => a.localeCompare(b));
	if (entries.length === 0) {
		return '- No role profiles configured.';
	}
	const rows = entries.map(([roleId, rc]) => {
		const roleType = rc.roleType ?? rc.strategy;
		const tierEffort = [rc.modelTier ?? '-', rc.effort ?? '-'].join(' / ');
		const mode = rc.readOnly ? 'read-only' : rc.isolate ? 'isolated worktree' : 'workspace';
		return `| \`${roleId}\` | \`${roleType}\` | ${tierEffort} | ${mode} | ${summarizeRoleChain(rc)} |`;
	});
	return [
		'| Role | Type | Tier / Effort | Mode | Primary Chain |',
		'| --- | --- | --- | --- | --- |',
		...rows,
	].join('\n');
}

function buildHubManagedSection(
	memories: MemoryEntry[],
	cfg: HubConfig,
): {
	markdown: string;
	canonicalMemoryCount: number;
	dlpRedactions: number;
} {
	const canonicalMemories = memories.filter(
		(m) => m.pinned || m.scope === 'project' || m.scope === 'global',
	);
	const constraints = canonicalMemories.filter((m) => m.kind === 'constraint');
	const decisions = canonicalMemories.filter((m) => m.kind === 'decision');
	const patterns = canonicalMemories.filter((m) => m.kind === 'code_pattern' || m.kind === 'fact');

	const lines: string[] = [
		'<!-- Generated from Agent Hub Unified Memory & Role Profiles -->',
		'',
		'## Project Rules & Memory',
	];

	if (canonicalMemories.length === 0) {
		lines.push('', '- No pinned project or global memories recorded yet.');
	} else {
		if (constraints.length > 0) {
			lines.push('', '### Constraints', formatMemorySectionList(constraints));
		}
		if (decisions.length > 0) {
			lines.push('', '### Decisions', formatMemorySectionList(decisions));
		}
		if (patterns.length > 0) {
			lines.push('', '### Patterns & Facts', formatMemorySectionList(patterns.slice(0, 8)));
		}
	}

	lines.push(
		'',
		'## Role Profiles',
		'',
		buildRoleProfileTable(cfg),
		'',
		'## Handoff, Governance & ToS Rules',
		'- Read-only roles enforce Working-Tree Invariance; concurrent write lanes require disjoint Lane Ownership and an isolated git worktree.',
		'- High-Risk Triggers (security-sensitive paths, migrations, public contracts, architectural changes, broad diffs) require cross-family review and human patch approval (`review_patch`).',
		'- On >= 85% quota or harness switch, call `session_handoff` or `memory_write`; never extract OAuth tokens or route unattended cron jobs onto consumer subscriptions.',
	);

	const raw = lines.join('\n');
	const redacted = redactSecrets(raw);
	return {
		markdown: redacted.redacted,
		canonicalMemoryCount: canonicalMemories.length,
		dlpRedactions: redacted.totalRedacted,
	};
}

function buildSecondaryProjectionBody(
	sources: CanonicalSourcesData,
	hubManagedBody: string,
): { body: string; dlpRedactions: number } {
	const sections: string[] = [];

	if (sources.agentsMdUnmanaged) {
		sections.push(
			'## Canonical Repository Instructions (`AGENTS.md`)',
			'',
			sources.agentsMdUnmanaged,
		);
	} else {
		sections.push(
			'## Canonical Repository Instructions (`AGENTS.md`)',
			'',
			'- Repository `AGENTS.md` had no unmanaged prose at sync time.',
		);
	}

	if (sources.agentsReadme) {
		sections.push('', '## Canonical `.agents/` Overview', '', sources.agentsReadme);
	}

	if (sources.rules.length > 0) {
		sections.push('', '## Repository Rules (`.agents/rules/`)');
		for (const rule of sources.rules) {
			sections.push('', `### \`${rule.relPath}\``, '', rule.content);
		}
	}

	if (sources.skills.length > 0) {
		sections.push('', '## Available Repository Skills (`.agents/skills/`)');
		for (const skill of sources.skills) {
			sections.push(`- \`${skill.name}\`: ${skill.description}`);
		}
	}

	if (sources.orchestrationLine) {
		sections.push('', '## Local Orchestration Summary', '', `- ${sources.orchestrationLine}`);
	}

	sections.push('', hubManagedBody);

	const redacted = redactSecrets(sections.join('\n'));
	return {
		body: redacted.redacted,
		dlpRedactions: redacted.totalRedacted,
	};
}

export function buildProjectInstructionsPlan(
	memories: MemoryEntry[],
	cfg: HubConfig,
	repoRoot: string = process.cwd(),
): InstructionSyncPlan {
	const realRoot = normalizeRepoRoot(repoRoot);
	const hubManaged = buildHubManagedSection(memories, cfg);
	const sources = homeRootError(realRoot)
		? noCanonicalSources(hubManaged.canonicalMemoryCount)
		: readCanonicalSources(repoRoot, realRoot, hubManaged.canonicalMemoryCount);
	const secondaryProjection = buildSecondaryProjectionBody(sources, hubManaged.markdown);

	sources.summary.dlpRedactions = Math.max(
		hubManaged.dlpRedactions,
		secondaryProjection.dlpRedactions,
	);

	const targetSpecs: Array<{
		id: InstructionTargetId;
		label: string;
		targetFile: string;
		harness: string;
		defaultHeader: string;
		body: string;
	}> = [
		{
			id: 'agents-md',
			label: 'AGENTS.md (Canonical Repository Instructions)',
			targetFile: 'AGENTS.md',
			harness: 'canonical / universal',
			defaultHeader: '# AGENTS.md — Canonical Project Instructions',
			body: hubManaged.markdown,
		},
		{
			id: 'copilot-md',
			label: '.github/copilot-instructions.md (GitHub Copilot Projection)',
			targetFile: '.github/copilot-instructions.md',
			harness: 'copilot',
			defaultHeader: '# GitHub Copilot Instructions (Projected from AGENTS.md & .agents/)',
			body: secondaryProjection.body,
		},
		{
			id: 'opencode-md',
			label: '.opencode/instructions.md (OpenCode Projection)',
			targetFile: '.opencode/instructions.md',
			harness: 'opencode',
			defaultHeader: '# OpenCode Project Instructions (Projected from AGENTS.md & .agents/)',
			body: secondaryProjection.body,
		},
	];

	let escapedMarkerCount = 0;

	const targets: InstructionTarget[] = targetSpecs.map((spec) => {
		const writeCheck = confineWriteTarget(spec.targetFile, repoRoot, realRoot);
		if (!writeCheck.ok) {
			return {
				id: spec.id,
				label: spec.label,
				targetFile: spec.targetFile,
				harness: spec.harness,
				content: '',
				status: 'error',
				error: writeCheck.error,
			};
		}

		// Dependent projections must also fail closed when canonical AGENTS.md has a malformed fence.
		if (sources.agentsMdFenceError) {
			return {
				id: spec.id,
				label: spec.label,
				targetFile: spec.targetFile,
				harness: spec.harness,
				content: sources.agentsMdContent ?? '',
				status: 'error',
				error: sources.agentsMdFenceError,
			};
		}

		let existingContent: string | null = null;
		if (spec.id === 'agents-md') {
			existingContent = sources.agentsMdContent;
		} else {
			const readRes = confineReadFile(writeCheck.absPath, realRoot);
			if (readRes.ok) {
				existingContent = readFileSync(readRes.realPath, 'utf8');
			} else if (readRes.reason === 'symlink_escape') {
				return {
					id: spec.id,
					label: spec.label,
					targetFile: spec.targetFile,
					harness: spec.harness,
					content: '',
					status: 'error',
					error: readRes.error,
				};
			}
		}

		const applied = applyManagedBlock(existingContent, spec.defaultHeader, spec.body);
		if (!applied.ok) {
			return {
				id: spec.id,
				label: spec.label,
				targetFile: spec.targetFile,
				harness: spec.harness,
				content: applied.content,
				status: 'error',
				error: applied.error,
			};
		}

		if (applied.escapedMarkers > 0) {
			escapedMarkerCount = Math.max(escapedMarkerCount, applied.escapedMarkers);
		}

		return {
			id: spec.id,
			label: spec.label,
			targetFile: spec.targetFile,
			harness: spec.harness,
			content: applied.content,
			status: applied.status,
		};
	});

	if (escapedMarkerCount > 0) {
		sources.summary.warnings.push(
			`Neutralized ${escapedMarkerCount} embedded managed-block marker(s) inside projected source text.`,
		);
	}

	return { targets, sources: sources.summary };
}

export function buildProjectInstructions(
	memories: MemoryEntry[],
	cfg: HubConfig,
	repoRoot: string = process.cwd(),
): InstructionTarget[] {
	return buildProjectInstructionsPlan(memories, cfg, repoRoot).targets;
}

export function applyProjectInstructionsSync(
	memories: MemoryEntry[],
	cfg: HubConfig,
	repoRoot: string = process.cwd(),
	selectedIds?: string[],
): {
	written: string[];
	unchanged: string[];
	targets: InstructionTarget[];
	sources: InstructionSourceSummary;
} {
	if (selectedIds) {
		const validSet = new Set<string>(VALID_INSTRUCTION_TARGET_IDS);
		for (const id of selectedIds) {
			if (!validSet.has(id)) {
				throw new Error(
					`Unsupported instruction target "${id}". Canonical sync targets only: ${VALID_INSTRUCTION_TARGET_IDS.join(', ')} (AGENTS.md is canonical; CLAUDE.md generation was removed).`,
				);
			}
		}
	}

	const plan = buildProjectInstructionsPlan(memories, cfg, repoRoot);
	const targets = plan.targets.filter((t) => !selectedIds?.length || selectedIds.includes(t.id));

	const errors = targets.filter((t) => t.status === 'error');
	if (errors.length > 0) {
		throw new Error(
			[
				...new Set(errors.map((t) => t.error ?? `Instruction sync failed for ${t.targetFile}`)),
			].join(' | '),
		);
	}

	const realRoot = normalizeRepoRoot(repoRoot);
	const resolvedTargets = new Map<string, string>();
	for (const t of targets) {
		if (t.status === 'unchanged') continue;
		const writeCheck = confineWriteTarget(t.targetFile, repoRoot, realRoot);
		if (!writeCheck.ok) {
			throw new Error(writeCheck.error);
		}
		resolvedTargets.set(t.targetFile, writeCheck.absPath);
	}

	const written: string[] = [];
	const unchanged: string[] = [];

	for (const t of targets) {
		if (t.status === 'unchanged') {
			unchanged.push(t.targetFile);
			continue;
		}
		const absTarget = resolvedTargets.get(t.targetFile);
		if (!absTarget) continue;
		writeFileAtomic(absTarget, t.content);
		written.push(t.targetFile);
	}

	return { written, unchanged, targets, sources: plan.sources };
}

// --- Active Health Probe for CLI Binaries, Warm Daemons, Local LLM & HALF-OPEN Breakers ---

export interface HealthProbeItem {
	agentId: string;
	harness: string;
	kind: 'cli' | 'warm-daemon' | 'openrouter' | 'local-llm' | 'simulator';
	status: 'healthy' | 'degraded' | 'unavailable';
	latencyMs: number;
	detail: string;
	breakerRecovered?: boolean;
}

async function pingLocalUrl(
	url: string,
	timeoutMs = 1200,
): Promise<{ ok: boolean; status?: number; error?: string }> {
	try {
		assertSafeLocalLlmUrl(url);
		const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
		return { ok: res.ok, status: res.status };
	} catch (err) {
		return { ok: false, error: toErrorMessage(err) };
	}
}

export async function runActiveHealthProbes(
	cfg: HubConfig,
	breakerStatusOf: (agentId: string) => 'closed' | 'open' | 'half-open',
	onHalfOpenRecovered?: (agentId: string) => void,
	catalogModelsOf?: (harness: string) => string[] | null,
): Promise<{ probedAt: string; results: HealthProbeItem[] }> {
	const results: HealthProbeItem[] = [];

	for (const [agentId, a] of Object.entries(cfg.backends)) {
		const t0 = Date.now();
		const brState = breakerStatusOf(agentId);
		const brNorm = String(brState).toLowerCase();
		const breakerOpen = brNorm.startsWith('open');
		const breakerHalfOpen = brNorm.startsWith('half-open');

		if (a.type === 'simulator') {
			results.push({
				agentId,
				harness: a.harness,
				kind: 'simulator',
				status: 'healthy',
				latencyMs: Math.max(1, Date.now() - t0),
				detail: 'Built-in resilient simulation layer ready in Node.js memory.',
			});
			continue;
		}

		if (a.type === 'openrouter') {
			const hasKey = Boolean(process.env.OPENROUTER_API_KEY?.trim());
			results.push({
				agentId,
				harness: a.harness,
				kind: 'openrouter',
				status: hasKey && !breakerOpen ? 'healthy' : 'degraded',
				latencyMs: Math.max(1, Date.now() - t0),
				detail: hasKey
					? `OPENROUTER_API_KEY configured (${a.models?.length ?? 0} free models in chain).${breakerOpen ? ` Circuit breaker is OPEN (${String(brState)}) — recent inference failures recorded.` : ''}`
					: 'OPENROUTER_API_KEY is not set — automatic fallback will be used during delegation.',
			});
			continue;
		}

		if (a.type === 'local-llm') {
			const base = (
				process.env.LOCAL_LLM_BASE_URL
				|| a.baseUrl
				|| 'http://127.0.0.1:11434/v1'
			).replace(/\/+$/, '');
			const ping = await pingLocalUrl(`${base}/models`, 1200);
			let recovered = false;
			if (ping.ok && breakerHalfOpen) {
				onHalfOpenRecovered?.(agentId);
				recovered = true;
			}
			results.push({
				agentId,
				harness: a.harness,
				kind: 'local-llm',
				status: ping.ok ? 'healthy' : 'unavailable',
				latencyMs: Math.max(1, Date.now() - t0),
				detail: ping.ok
					? `Local OpenAI-compatible server responding at ${base}/models (HTTP ${ping.status}).`
					: `Local LLM (${base}) is not running — start Ollama, LM Studio, or llama.cpp server.`,
				breakerRecovered: recovered,
			});
			continue;
		}

		// CLI agent (+ optional warm daemon probe via cross-platform `which` package)
		const binPath = a.cmd ? await which(a.cmd, { nothrow: true }) : null;
		const binFound = Boolean(binPath);
		let warmNote = '';
		let warmOk = true;
		if (a.warm?.healthUrl) {
			const warmPing = await pingLocalUrl(a.warm.healthUrl, 900);
			warmOk = warmPing.ok;
			warmNote = warmPing.ok
				? ` | Warm daemon running (${a.warm.healthUrl})`
				: ` | Warm daemon inactive (${a.warm.healthUrl})`;
		}
		// A half-open breaker only recovers on a genuinely healthy probe: binary
		// presence alone must not erase exponential backoff while the warm daemon
		// it depends on is still down or demanding credentials.
		let recovered = false;
		if (binFound && warmOk && breakerHalfOpen) {
			onHalfOpenRecovered?.(agentId);
			recovered = true;
		}
		const liveModels = catalogModelsOf ? catalogModelsOf(a.harness) : null;
		const configuredModels = a.models ?? [];
		const modelsMissing =
			liveModels !== null
			&& liveModels.length > 0
			&& configuredModels.length > 0
			&& !configuredModels.some((m) =>
				liveModels.some((live) => live === m || live.endsWith(`/${m}`)),
			);
		const capabilityStatus = !binFound
			? 'unavailable'
			: breakerOpen || modelsMissing
				? 'degraded'
				: 'healthy';
		results.push({
			agentId,
			harness: a.harness,
			kind: a.warm ? 'warm-daemon' : 'cli',
			status: capabilityStatus,
			latencyMs: Math.max(1, Date.now() - t0),
			detail: binFound
				? `Binary "${a.cmd}" found (${binPath})${warmNote}${
						breakerOpen
							? ` | Circuit breaker is OPEN (${String(brState)}) — recent failures recorded.`
							: ''
					}${
						modelsMissing
							? ` | Configured models absent from live catalog for "${a.harness}": ${configuredModels.join(', ')}`
							: ''
					}`
				: `Binary "${a.cmd}" not found in PATH${warmNote} — automatically falling back.`,
			breakerRecovered: recovered,
		});
	}

	return {
		probedAt: new Date().toISOString(),
		results,
	};
}

// --- Reusable Prompt & Workflow Templates Library (MCP Prompts) ---

export interface PromptTemplate {
	id: string;
	title: string;
	category: 'Audit' | 'Migration' | 'Review' | 'Handoff' | 'Refactoring';
	recommendedRole: 'architect' | 'implementer' | 'scout' | 'reviewer';
	description: string;
	arguments: Array<{ name: string; label: string; placeholder: string; required: boolean }>;
	render: (args: Record<string, string>) => string;
}

export const PROMPT_TEMPLATES: PromptTemplate[] = [
	{
		id: 'security-audit',
		title: 'Module Security Audit',
		category: 'Audit',
		recommendedRole: 'reviewer',
		description:
			'Multi-agent security review of inputs, SQL queries, filesystem paths, authentication, and secret handling.',
		arguments: [
			{
				name: 'target_area',
				label: 'Target area / module',
				placeholder: 'src/transports/a2aHttp.ts',
				required: true,
			},
			{
				name: 'threat_focus',
				label: 'Primary threat focus',
				placeholder: 'input validation, SSRF, key leakage',
				required: false,
			},
		],
		render: (args) =>
			[
				`Perform a thorough security audit of: ${args.target_area || 'the entire project'}.`,
				args.threat_focus ? `Focus primarily on: ${args.threat_focus}.` : '',
				'Check: (1) SQL query parameterization, (2) path traversal protection, (3) secret handling and DLP redaction, (4) external URL validation, and (5) authorization on mutating endpoints.',
				'Structure output by severity (Critical / High / Medium) with concrete remediation steps.',
			]
				.filter(Boolean)
				.join('\n'),
	},
	{
		id: 'migration-plan',
		title: 'Architectural Migration Plan',
		category: 'Migration',
		recommendedRole: 'architect',
		description:
			'Phased zero-downtime refactoring or migration plan with defined fallbacks and rollback points.',
		arguments: [
			{
				name: 'from_state',
				label: 'Initial state',
				placeholder: 'single-threaded local storage',
				required: true,
			},
			{
				name: 'to_state',
				label: 'Target state',
				placeholder: 'SQLite WAL + FTS5 + encrypted export',
				required: true,
			},
		],
		render: (args) =>
			[
				`Design a phased migration plan from "${args.from_state || 'current state'}" to "${args.to_state || 'target architecture'}".`,
				'For each phase specify: changed contracts, verification tests (node:test), success criteria, and rollback procedure.',
			].join('\n'),
	},
	{
		id: 'pr-review',
		title: 'Multi-Harness PR & Diff Review',
		category: 'Review',
		recommendedRole: 'reviewer',
		description:
			'Fast diff review focusing on architecture, performance, type safety, and backwards compatibility.',
		arguments: [
			{
				name: 'scope',
				label: 'Change / PR summary',
				placeholder: 'Add FinOps budgets and hash-chain audit',
				required: true,
			},
		],
		render: (args) =>
			[
				`Perform a detailed code review for change: ${args.scope || 'latest patch in repository'}.`,
				'Verify: TypeScript type safety, edge-case bugs, performance impact, and public interface cleanliness.',
				'Split concrete recommendations into Merge Blockers vs. Optional Improvements.',
			].join('\n'),
	},
	{
		id: 'solidjs-refactor',
		title: 'SolidJS 2.x Reactivity Optimization',
		category: 'Refactoring',
		recommendedRole: 'implementer',
		description:
			'Inspect and refactor SolidJS 2.x components (keyed For, Show tracking scope, zero redundant DOM recreation).',
		arguments: [
			{
				name: 'component_path',
				label: 'Component path',
				placeholder: 'src/ui/components/AgentsView.tsx',
				required: true,
			},
		],
		render: (args) =>
			[
				`Review and optimize SolidJS 2.x component "${args.component_path || 'src/ui/App.tsx'}".`,
				'Ensure: proper keyed usage on <For>, no untracked signal reads inside <Show>, accessible native HTML elements, and zero React dependencies.',
			].join('\n'),
	},
	{
		id: 'incident-postmortem',
		title: 'Outage & Fallback Chain Postmortem',
		category: 'Audit',
		recommendedRole: 'scout',
		description:
			'Rapid root-cause investigation of tripped circuit breakers, exhausted quotas, and agents.json tuning recommendations.',
		arguments: [
			{
				name: 'incident_summary',
				label: 'Incident summary',
				placeholder: 'Repeated 429 rate limits on claude-sub during peak load',
				required: true,
			},
		],
		render: (args) =>
			[
				`Analyze the root cause and propose prevention steps for incident: ${args.incident_summary || 'primary quota exhaustion'}.`,
				'Evaluate rolling quota thresholds, 85% pre-handoff threshold, circuit breaker cooldowns, and fallback layer ordering including local LLM.',
			].join('\n'),
	},
];
