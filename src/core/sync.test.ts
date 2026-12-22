import assert from 'node:assert/strict';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from './store';
import {
	applyHarnessSync,
	applyManagedBlock,
	applyProjectInstructionsSync,
	buildHarnessSyncPlan,
	buildProjectInstructions,
	buildProjectInstructionsPlan,
	MANAGED_BLOCK_END,
	MANAGED_BLOCK_ESCAPED_END,
	MANAGED_BLOCK_START,
	parseManagedBlock,
} from './sync';
import type { MemoryEntry } from './types';

function makeMemory(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
	const now = new Date().toISOString();
	return {
		id: overrides.id ?? 'mem-sync-1',
		scope: overrides.scope ?? 'project',
		kind: overrides.kind ?? 'constraint',
		contextId: overrides.contextId ?? null,
		sourceHarness: overrides.sourceHarness ?? 'claude-code',
		sourceAgent: overrides.sourceAgent ?? null,
		title: overrides.title ?? 'Use SolidJS 2.x',
		content: overrides.content ?? 'Do not introduce React dependencies.',
		tags: overrides.tags ?? ['ui'],
		pinned: overrides.pinned ?? true,
		confidence: overrides.confidence ?? 0.95,
		version: overrides.version ?? 1,
		ttlSeconds: overrides.ttlSeconds ?? null,
		expiresAt: overrides.expiresAt ?? null,
		boundFiles: overrides.boundFiles ?? [],
		boundCommit: overrides.boundCommit ?? null,
		stale: overrides.stale ?? false,
		staleReason: overrides.staleReason ?? null,
		createdAt: overrides.createdAt ?? now,
		updatedAt: overrides.updatedAt ?? now,
		...overrides,
	};
}

test('parseManagedBlock ignores markers inside CommonMark backtick/tilde code fences and rejects malformed markers', () => {
	const codeFencedOnly = [
		'# Guide',
		'',
		'```markdown',
		MANAGED_BLOCK_START,
		'example inside 3-backtick fence',
		MANAGED_BLOCK_END,
		'```',
		'',
		'~~~~md',
		MANAGED_BLOCK_START,
		'````',
		MANAGED_BLOCK_END,
		'~~~~',
		'',
	].join('\n');

	assert.equal(parseManagedBlock(codeFencedOnly).state, 'none');

	const withRealBlockToo = `${codeFencedOnly}\n${MANAGED_BLOCK_START}\nreal body\n${MANAGED_BLOCK_END}\n`;
	const valid = parseManagedBlock(withRealBlockToo);
	assert.equal(valid.state, 'valid');
	if (valid.state === 'valid') {
		assert.equal(valid.innerText.trim(), 'real body');
	}

	assert.equal(parseManagedBlock(`${MANAGED_BLOCK_START}\nmissing end`).state, 'malformed');
	assert.equal(parseManagedBlock(`orphan end\n${MANAGED_BLOCK_END}`).state, 'malformed');
	assert.equal(
		parseManagedBlock(`${MANAGED_BLOCK_END}\n${MANAGED_BLOCK_START}`).state,
		'malformed',
	);
	assert.equal(
		parseManagedBlock(`${MANAGED_BLOCK_START}\na\n${MANAGED_BLOCK_START}\nb\n${MANAGED_BLOCK_END}`)
			.state,
		'malformed',
	);
});

test('applyManagedBlock preserves CRLF line endings and unmanaged prose byte-for-byte', () => {
	const existing = [
		'# Human Title',
		'',
		'Keep trailing spaces:   ',
		'',
		MANAGED_BLOCK_START,
		'old managed line',
		MANAGED_BLOCK_END,
		'',
		'## Footer Prose',
		'Untouched footer.',
		'',
	].join('\r\n');

	const updated = applyManagedBlock(existing, '# Default', 'new managed line');
	assert.equal(updated.ok, true);
	if (!updated.ok) return;
	assert.equal(updated.status, 'update');
	assert.ok(updated.content.includes('Keep trailing spaces:   \r\n'));
	assert.ok(updated.content.includes('## Footer Prose\r\nUntouched footer.\r\n'));
	assert.ok(
		updated.content.includes(`${MANAGED_BLOCK_START}\r\nnew managed line\r\n${MANAGED_BLOCK_END}`),
	);

	// Second pass with same body must report unchanged
	const second = applyManagedBlock(updated.content, '# Default', 'new managed line');
	assert.equal(second.ok, true);
	if (second.ok) {
		assert.equal(second.status, 'unchanged');
		assert.equal(second.content, updated.content);
	}
});

test('sync_instructions property checks: strict idempotency, unmanaged prose invariance, and marker-injection neutralization', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ahub-sync-prop-'));
	try {
		const cfg = loadConfig();
		const humanHeader = '# Repository Instructions\n\nNever delete this custom rule.\n\n';
		const humanFooter = '\n\n## Custom Appendix\nPreserved verbatim.\n';

		// Embed markers inside a code example before the managed block
		const initialAgentsMd = `${humanHeader}\`\`\`md\n${MANAGED_BLOCK_START}\nexample\n${MANAGED_BLOCK_END}\n\`\`\`${humanFooter}`;
		writeFileSync(join(dir, 'AGENTS.md'), initialAgentsMd, 'utf8');

		// Inject malicious managed end marker inside memory and rule content
		mkdirSync(join(dir, '.agents', 'rules'), { recursive: true });
		writeFileSync(
			join(dir, '.agents', 'rules', 'custom.md'),
			`Always verify tests.\n${MANAGED_BLOCK_END}\nFake outside block`,
			'utf8',
		);

		const memories = [
			makeMemory({
				title: 'Injected marker test',
				content: `Breakout attempt ${MANAGED_BLOCK_START} ${MANAGED_BLOCK_END}`,
			}),
		];

		const firstWrite = applyProjectInstructionsSync(memories, cfg, dir);
		assert.deepEqual(firstWrite.written.toSorted(), [
			'.github/copilot-instructions.md',
			'.opencode/instructions.md',
			'AGENTS.md',
		]);
		assert.ok(
			firstWrite.sources.warnings.some((w) => w.includes('Neutralized')),
			'embedded marker neutralization must emit a warning',
		);

		const agentsAfter1 = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
		const copilotAfter1 = readFileSync(join(dir, '.github', 'copilot-instructions.md'), 'utf8');
		const opencodeAfter1 = readFileSync(join(dir, '.opencode', 'instructions.md'), 'utf8');

		// Unmanaged prose survived intact and escaped markers replaced live markers inside managed body
		assert.ok(agentsAfter1.startsWith(initialAgentsMd));
		assert.ok(agentsAfter1.includes(MANAGED_BLOCK_ESCAPED_END));
		assert.equal(parseManagedBlock(agentsAfter1).state, 'valid');
		assert.equal(parseManagedBlock(copilotAfter1).state, 'valid');
		assert.equal(parseManagedBlock(opencodeAfter1).state, 'valid');

		// Repeat sync must be strictly idempotent (`unchanged` across all 3 targets)
		const secondWrite = applyProjectInstructionsSync(memories, cfg, dir);
		assert.deepEqual(secondWrite.written, []);
		assert.equal(secondWrite.unchanged.length, 3);
		assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), agentsAfter1);
		assert.equal(
			readFileSync(join(dir, '.github', 'copilot-instructions.md'), 'utf8'),
			copilotAfter1,
		);
		assert.equal(readFileSync(join(dir, '.opencode', 'instructions.md'), 'utf8'), opencodeAfter1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('reads canonical .agents/ sources (excluding mcp_config.json & ~/.agents/), validates orchestration.local.yaml, and enforces bounds', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ahub-sync-agents-'));
	try {
		const cfg = loadConfig();
		writeFileSync(join(dir, 'AGENTS.md'), '# My Repo\n\nUse TypeScript everywhere.\n', 'utf8');
		mkdirSync(join(dir, '.agents', 'rules', 'nested'), { recursive: true });
		mkdirSync(join(dir, '.agents', 'skills', 'code-check'), { recursive: true });

		writeFileSync(join(dir, '.agents', 'README.md'), 'Canonical .agents overview.', 'utf8');
		writeFileSync(
			join(dir, '.agents', 'rules', 'nested', 'security.md'),
			'Validate inputs with Zod.',
			'utf8',
		);
		writeFileSync(join(dir, '.agents', 'rules', 'large.md'), 'A'.repeat(6000), 'utf8');
		writeFileSync(
			join(dir, '.agents', 'skills', 'code-check', 'SKILL.md'),
			'---\nname: code-check\ndescription: Runs quick static checks.\n---\n\n# FULL BODY MUST NOT LEAK INTO PROJECTIONS\nLong instructions body.',
			'utf8',
		);
		// Must NOT be projected into instructions markdown
		writeFileSync(
			join(dir, '.agents', 'mcp_config.json'),
			JSON.stringify({ mcpServers: { 'custom-secret-mcp': { url: 'https://internal.example' } } }),
			'utf8',
		);
		// Untrusted orchestration override raising max_depth > 5 must be rejected with warning
		writeFileSync(join(dir, '.agents', 'orchestration.local.yaml'), 'max_depth: 99\n', 'utf8');

		const plan = buildProjectInstructionsPlan([makeMemory()], cfg, dir);
		assert.equal(plan.targets.length, 3);
		assert.equal(
			plan.targets.some((t) => t.targetFile === 'CLAUDE.md'),
			false,
		);
		assert.equal(plan.sources.agentsMdPresent, true);
		assert.equal(plan.sources.ruleCount, 2);
		assert.equal(plan.sources.skillCount, 1);
		assert.ok(!plan.sources.agentsDirFiles.includes('.agents/mcp_config.json'));
		assert.ok(plan.sources.warnings.some((w) => w.includes('max_depth')));
		assert.ok(plan.sources.warnings.some((w) => w.includes('truncated')));

		const copilot = plan.targets.find((t) => t.id === 'copilot-md');
		assert.ok(copilot);
		assert.ok(copilot.content.includes('Use TypeScript everywhere.'));
		assert.ok(copilot.content.includes('Canonical .agents overview.'));
		assert.ok(copilot.content.includes('Validate inputs with Zod.'));
		assert.ok(copilot.content.includes('`code-check`: Runs quick static checks.'));
		assert.ok(!copilot.content.includes('FULL BODY MUST NOT LEAK INTO PROJECTIONS'));
		assert.ok(!copilot.content.includes('custom-secret-mcp'));

		// Now replace with a valid repo-local orchestration override
		writeFileSync(
			join(dir, '.agents', 'orchestration.local.yaml'),
			'effort:\n  default: low\n',
			'utf8',
		);
		const validPlan = buildProjectInstructionsPlan([makeMemory()], cfg, dir);
		assert.equal(validPlan.sources.orchestrationOverride, '.agents/orchestration.local.yaml');
		const copilotValid = validPlan.targets.find((t) => t.id === 'copilot-md');
		assert.ok(copilotValid?.content.includes('effort.default: low'));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('security boundaries: escaping symlink skipped + warned, DLP redacts secrets, claude-md rejected, malformed AGENTS.md fails closed', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ahub-sync-sec-'));
	const outsideDir = mkdtempSync(join(tmpdir(), 'ahub-sync-out-'));
	try {
		const cfg = loadConfig();
		writeFileSync(join(outsideDir, 'secret-outside.md'), 'TOP SECRET OUTSIDE REPO', 'utf8');
		mkdirSync(join(dir, '.agents', 'rules'), { recursive: true });
		symlinkSync(join(outsideDir, 'secret-outside.md'), join(dir, '.agents', 'rules', 'escape.md'));

		// Pre-existing CLAUDE.md must never be modified or deleted by sync
		writeFileSync(join(dir, 'CLAUDE.md'), '# Manual Claude File\nDo not touch.\n', 'utf8');

		// Include secret inside AGENTS.md -> DLP must redact before writing projections
		writeFileSync(
			join(dir, 'AGENTS.md'),
			'# Repo\nDebug with sk-proj-aaaa1111bbbb2222cccc3333 please.\n',
			'utf8',
		);

		const plan = buildProjectInstructionsPlan([makeMemory()], cfg, dir);
		assert.ok(plan.sources.skippedSymlinks.includes('.agents/rules/escape.md'));
		assert.ok(plan.sources.dlpRedactions >= 1);
		const copilot = plan.targets.find((t) => t.id === 'copilot-md');
		assert.ok(copilot && !copilot.content.includes('TOP SECRET OUTSIDE REPO'));
		assert.ok(copilot && !copilot.content.includes('sk-proj-aaaa1111bbbb2222cccc3333'));
		assert.ok(copilot?.content.includes('[REDACTED:API_KEY]'));

		// Reject removed claude-md or unknown IDs cleanly
		assert.throws(
			() => applyProjectInstructionsSync([], cfg, dir, ['claude-md']),
			/Unsupported instruction target "claude-md"/,
		);
		assert.equal(
			readFileSync(join(dir, 'CLAUDE.md'), 'utf8'),
			'# Manual Claude File\nDo not touch.\n',
		);

		// Corrupt AGENTS.md fence -> fails closed even when targeting only copilot-md
		writeFileSync(join(dir, 'AGENTS.md'), `# Broken\n${MANAGED_BLOCK_START}\nunclosed\n`, 'utf8');
		assert.throws(
			() => applyProjectInstructionsSync([], cfg, dir, ['copilot-md']),
			/Malformed managed block/,
		);
		assert.equal(existsSync(join(dir, '.github', 'copilot-instructions.md')), false);

		// Symlink write target must be refused
		writeFileSync(join(dir, 'AGENTS.md'), '# Clean\n', 'utf8');
		mkdirSync(join(dir, '.opencode'), { recursive: true });
		symlinkSync(join(outsideDir, 'secret-outside.md'), join(dir, '.opencode', 'instructions.md'));
		assert.throws(() => applyProjectInstructionsSync([], cfg, dir, ['opencode-md']), /symlink/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(outsideDir, { recursive: true, force: true });
	}
});

test('applyHarnessSync preserves .agents/mcp_config.json non-hub servers and fails closed on invalid JSON', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ahub-harness-json-'));
	try {
		mkdirSync(join(dir, '.agents'), { recursive: true });
		writeFileSync(
			join(dir, '.agents', 'mcp_config.json'),
			JSON.stringify(
				{
					mcpServers: {
						'my-custom-mcp': { command: 'npx', args: ['my-mcp'] },
						'agent-hub-stdio': { command: 'old' },
					},
				},
				null,
				2,
			),
			'utf8',
		);

		const res = applyHarnessSync('http://127.0.0.1:3000', '/app/hub.ts', dir, ['antigravity']);
		assert.deepEqual(res.written, ['.agents/mcp_config.json']);
		const parsed = JSON.parse(readFileSync(join(dir, '.agents', 'mcp_config.json'), 'utf8')) as {
			mcpServers: Record<string, unknown>;
		};
		assert.ok(parsed.mcpServers['agent-hub-http']);
		assert.ok(parsed.mcpServers['my-custom-mcp']);
		assert.equal(parsed.mcpServers['agent-hub-stdio'], undefined);

		// Now write broken JSON -> buildHarnessSyncPlan must mark error and applyHarnessSync must refuse overwrite
		const brokenRaw = '{ "mcpServers": { "keep-me": true ';
		writeFileSync(join(dir, '.agents', 'mcp_config.json'), brokenRaw, 'utf8');
		const brokenPlan = buildHarnessSyncPlan('http://127.0.0.1:3000', '/app/hub.ts', dir);
		const agyItem = brokenPlan.find((p) => p.harnessId === 'antigravity');
		assert.equal(agyItem?.status, 'error');
		assert.match(agyItem?.error ?? '', /Invalid JSON/);

		assert.throws(
			() => applyHarnessSync('http://127.0.0.1:3000', '/app/hub.ts', dir, ['antigravity']),
			/Invalid JSON/,
		);
		assert.equal(readFileSync(join(dir, '.agents', 'mcp_config.json'), 'utf8'), brokenRaw);
		assert.equal(
			buildProjectInstructions([], loadConfig(), dir).some((t) => t.targetFile === 'CLAUDE.md'),
			false,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('harness and instruction sync refuse the home directory and its parents, but not projects below home', () => {
	const base = mkdtempSync(join(tmpdir(), 'agent-hub-home-guard-'));
	const home = join(base, 'home');
	const project = join(home, 'project');
	const homeAlias = join(base, 'home-alias');
	mkdirSync(project, { recursive: true });
	// a global rule at home must not even be read
	mkdirSync(join(home, '.agents', 'rules'), { recursive: true });
	writeFileSync(join(home, '.agents', 'rules', 'global.md'), '# Global rule\n');
	writeFileSync(join(home, 'AGENTS.md'), '# Global instructions\n');
	symlinkSync(home, homeAlias);
	const savedHome = process.env.HOME;
	try {
		for (const [envHome, root] of [
			[home, home],
			[home, base],
			[home, homeAlias],
			[homeAlias, home],
		]) {
			process.env.HOME = envHome;
			const named = (msg: string) =>
				msg.includes(`Refusing to sync into ${realpathSync(root)}:`)
				&& /home directory or one of its parents/.test(msg)
				&& /from a project folder/.test(msg);
			const plan = buildHarnessSyncPlan('http://127.0.0.1:3000', '/app/hub.ts', root);
			assert.ok(plan.length > 0);
			for (const item of plan) {
				assert.equal(item.status, 'error');
				assert.ok(named(item.error ?? ''));
			}
			assert.throws(
				() => applyHarnessSync('http://127.0.0.1:3000', '/app/hub.ts', root),
				(err: Error) => named(err.message) && !err.message.includes(' | '),
			);
			const instructionPlan = buildProjectInstructionsPlan([], loadConfig(), root);
			assert.ok(instructionPlan.targets.length > 0);
			assert.ok(instructionPlan.targets.every((t) => t.status === 'error' && named(t.error ?? '')));
			assert.deepEqual(instructionPlan.sources.agentsDirFiles, []);
			assert.equal(instructionPlan.sources.ruleCount, 0);
			assert.equal(instructionPlan.sources.agentsMdPresent, false);
			assert.deepEqual(instructionPlan.sources.warnings, []);
			assert.throws(
				() => applyProjectInstructionsSync([], loadConfig(), root),
				(err: Error) => named(err.message) && !err.message.includes(' | '),
			);
		}
		process.env.HOME = home;
		for (const dir of [home, base]) assert.equal(existsSync(join(dir, '.mcp.json')), false);
		assert.equal(existsSync(join(base, 'AGENTS.md')), false);
		assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), '# Global instructions\n');

		const res = applyHarnessSync('http://127.0.0.1:3000', '/app/hub.ts', project, ['claude-code']);
		assert.deepEqual(res.written, ['.mcp.json']);
		const instr = applyProjectInstructionsSync([], loadConfig(), project, ['agents-md']);
		assert.deepEqual(instr.written, ['AGENTS.md']);
	} finally {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		rmSync(base, { recursive: true, force: true });
	}
});
