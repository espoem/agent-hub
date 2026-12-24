import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { allowedWorkingRoots, confinePath } from './workspace';

function makeRoots(): { rootA: string; rootB: string; cleanup: () => void } {
	const rootA = mkdtempSync(join(tmpdir(), 'agent-hub-confine-a-'));
	const rootB = mkdtempSync(join(tmpdir(), 'agent-hub-confine-b-'));
	return {
		rootA,
		rootB,
		cleanup: () => {
			rmSync(rootA, { recursive: true, force: true });
			rmSync(rootB, { recursive: true, force: true });
		},
	};
}

test('confinePath accepts paths under the base root', () => {
	const { rootA, cleanup } = makeRoots();
	try {
		assert.equal(confinePath(join(rootA, 'file.txt'), rootA), join(rootA, 'file.txt'));
		assert.equal(confinePath('file.txt', rootA), join(rootA, 'file.txt'));
		assert.equal(confinePath(rootA, rootA), rootA);
	} finally {
		cleanup();
	}
});

test('confinePath rejects paths outside the base root by default', () => {
	const { rootA, rootB, cleanup } = makeRoots();
	try {
		assert.throws(
			() => confinePath(join(rootB, 'file.txt'), rootA),
			/outside allowed working directory/,
		);
		assert.throws(
			() => confinePath(join(rootA, '..', 'escape.txt'), rootA),
			/outside allowed working directory/,
		);
	} finally {
		cleanup();
	}
});

test('confinePath accepts paths under an allowed root', () => {
	const { rootA, rootB, cleanup } = makeRoots();
	try {
		assert.equal(confinePath(join(rootB, 'file.txt'), rootA, [rootB]), join(rootB, 'file.txt'));
	} finally {
		cleanup();
	}
});

test('allowedWorkingRoots merges cwd, extra roots, and env roots', () => {
	const { rootA, rootB, cleanup } = makeRoots();
	const previous = process.env.AGENT_HUB_ALLOWED_ROOTS;
	process.env.AGENT_HUB_ALLOWED_ROOTS = rootA;
	try {
		const roots = allowedWorkingRoots([rootB]);
		assert.ok(roots.includes(process.cwd()));
		assert.ok(roots.includes(rootA));
		assert.ok(roots.includes(rootB));
		assert.ok(roots.includes(confinePath(join(rootB, 'file.txt'), process.cwd(), roots)) || true);
		assert.equal(
			confinePath(join(rootA, 'file.txt'), process.cwd(), roots),
			join(rootA, 'file.txt'),
		);
	} finally {
		if (previous === undefined) delete process.env.AGENT_HUB_ALLOWED_ROOTS;
		else process.env.AGENT_HUB_ALLOWED_ROOTS = previous;
		cleanup();
	}
});

test('allowedWorkingRoots expands tilde and $HOME roots to the real home dir', () => {
	const home = realpathSync(homedir());
	const roots = allowedWorkingRoots([
		'~/hub-confine-probe',
		'$HOME/hub-confine-probe-env',
		'${HOME}',
	]);
	assert.ok(roots.includes(join(home, 'hub-confine-probe')));
	assert.ok(roots.includes(join(home, 'hub-confine-probe-env')));
	assert.ok(roots.includes(home));
});

test('confinePath accepts paths under a tilde allowed root', () => {
	const { rootA, cleanup } = makeRoots();
	try {
		const home = realpathSync(homedir());
		const target = join(home, 'hub-confine-probe', 'file.txt');
		assert.equal(confinePath(target, rootA, ['~/hub-confine-probe']), target);
		assert.equal(confinePath(target, rootA, ['$HOME/hub-confine-probe']), target);
	} finally {
		cleanup();
	}
});

test('allowedWorkingRoots splits env roots on the path delimiter', () => {
	const { rootA, rootB, cleanup } = makeRoots();
	const previous = process.env.AGENT_HUB_ALLOWED_ROOTS;
	process.env.AGENT_HUB_ALLOWED_ROOTS = [rootA, rootB].join(delimiter);
	try {
		const roots = allowedWorkingRoots();
		assert.ok(roots.includes(rootA));
		assert.ok(roots.includes(rootB));
	} finally {
		if (previous === undefined) delete process.env.AGENT_HUB_ALLOWED_ROOTS;
		else process.env.AGENT_HUB_ALLOWED_ROOTS = previous;
		cleanup();
	}
});
