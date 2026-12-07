import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	previewSandboxInvocation,
	probeSandboxBackends,
	wrapWithSandbox,
} from '../src/core/sandbox';
import type { SandboxBackendId } from '../src/core/types';

function runWrappedSandboxEcho(workDir: string, backend: SandboxBackendId): void {
	const allowedPath = join(workDir, `allowed-${backend}.txt`);
	const forbiddenPath = join(homedir(), `.ahub-sandbox-denied-${backend}-${randomUUID()}`);
	const probeScript = [
		'const fs = require("node:fs");',
		'const [allowed, forbidden] = process.argv.slice(1);',
		'fs.writeFileSync(allowed, "ok", "utf8");',
		'let blocked = false;',
		'try {',
		'  fs.writeFileSync(forbidden, "escape", "utf8");',
		'} catch (err) {',
		'  if (["EPERM", "EROFS", "EACCES"].includes(err?.code)) blocked = true;',
		'  else throw err;',
		'}',
		'if (!blocked) throw new Error("Expected write outside workDir to be blocked");',
		'process.stdout.write("sandbox-ok");',
	].join(' ');

	const wrapped = wrapWithSandbox(
		process.execPath,
		['-e', probeScript, allowedPath, forbiddenPath],
		{
			workDir,
			sandbox: backend,
			networkPolicy: { mode: 'deny-all' },
		},
	);
	try {
		assert.equal(wrapped.sandboxUsed, backend, `Expected wrapWithSandbox to select ${backend}`);
		const output = execFileSync(wrapped.cmd, wrapped.args, {
			cwd: workDir,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		assert.equal(output.trim(), 'sandbox-ok');
		assert.equal(existsSync(allowedPath), true, `Expected ${allowedPath} inside workDir`);
		assert.equal(
			existsSync(forbiddenPath),
			false,
			`Unexpected write outside workDir for ${backend}`,
		);
	} finally {
		wrapped.cleanup?.();
		rmSync(forbiddenPath, { force: true });
	}
}

const requireCiBackends = process.argv.includes('--require-ci-backends');
const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'ahub-sandbox-smoke-')));

try {
	const probes = probeSandboxBackends();
	const probeMap = new Map(probes.map((probe) => [probe.id, probe]));

	const srtPreview = previewSandboxInvocation({ mode: 'srt', workDir });
	assert.equal(srtPreview.effectiveBackend, 'srt');
	assert.ok(srtPreview.configArtifactContent && srtPreview.configArtifactContent.length > 0);
	JSON.parse(srtPreview.configArtifactContent);

	const msbPreview = previewSandboxInvocation({ mode: 'microsandbox', workDir });
	assert.equal(msbPreview.effectiveBackend, 'microsandbox');
	assert.ok(
		msbPreview.configArtifactContent && msbPreview.configArtifactContent.includes('image:'),
	);

	const nativeBackend: SandboxBackendId | null =
		process.platform === 'linux' ? 'bwrap' : process.platform === 'darwin' ? 'seatbelt' : null;

	if (requireCiBackends) {
		assert.equal(probeMap.get('srt')?.available, true, 'Expected srt binary in PATH');
		assert.equal(probeMap.get('microsandbox')?.available, true, 'Expected msb binary in PATH');
		if (nativeBackend) {
			assert.equal(
				probeMap.get(nativeBackend)?.available,
				true,
				`Expected native sandbox ${nativeBackend} on ${process.platform}`,
			);
		}

		const msbVersion = execFileSync('msb', ['--version'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		}).trim();
		assert.ok(msbVersion.length > 0, 'msb --version returned empty output');
	}

	let srtRunnable = false;
	if (probeMap.get('srt')?.available) {
		try {
			execFileSync('srt', ['--version'], {
				cwd: workDir,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
			});
			srtRunnable = true;
		} catch (err) {
			if (requireCiBackends) {
				throw err;
			}
		}
	}

	const executedBackends: SandboxBackendId[] = [];
	if (srtRunnable) {
		runWrappedSandboxEcho(workDir, 'srt');
		executedBackends.push('srt');
	}
	if (nativeBackend && probeMap.get(nativeBackend)?.available) {
		runWrappedSandboxEcho(workDir, nativeBackend);
		executedBackends.push(nativeBackend);
	}

	let kvmAccessible: boolean | null = null;
	if (process.platform === 'linux') {
		try {
			accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
			kvmAccessible = true;
		} catch {
			kvmAccessible = false;
		}
	}

	process.stdout.write(
		`${JSON.stringify({
			ok: true,
			platform: process.platform,
			requireCiBackends,
			executedBackends,
			verifiedWriteBoundary: executedBackends.length > 0,
			kvmAccessible,
			availableBackends: probes.filter((p) => p.available).map((p) => p.id),
		})}\n`,
	);
} finally {
	rmSync(workDir, { recursive: true, force: true });
}
