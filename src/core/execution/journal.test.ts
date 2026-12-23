import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAgentHubMcpServer } from '../../transports/mcpServer';
import { HubStore, store } from '../store';
import { importJournal } from './journal';
import { listRuns } from './overview';
import type { Run } from './run';
import { EXECUTION_DDL, insertRun } from './schema';

const root = mkdtempSync(join(tmpdir(), 'execution-journal-'));
after(() => rmSync(root, { recursive: true, force: true }));

const id = '11111111-2222-4333-8444-555555555555';
// As `safeLaunch.ts` writes it.
const start = {
	v: 1,
	runId: id,
	at: '2026-12-23T13:02:45.328Z',
	event: 'start',
	cli: 'claude',
	sessionId: 'e123d163-a7a0-40d6-9c8d-7af7be20a77d',
	sandbox: 'cplt',
	project: '/repo',
	gitHead: null,
	openings: { allowRead: [], localPorts: [] },
};
const end = {
	v: 1,
	runId: id,
	at: '2026-12-23T13:02:52.991Z',
	event: 'end',
	exitCode: 130,
	changedSettings: ['/repo/.git/hooks/x'],
};
const line = (entry: object) => `${JSON.stringify(entry)}\n`;

describe('journal of supervised runs', () => {
	it('keeps harness and session of a run that never ended, then adds its end once', () => {
		const db = new DatabaseSync(':memory:');
		db.exec(EXECUTION_DDL);
		const path = join(root, 'a.jsonl');
		assert.equal(importJournal(db, path), 0, 'no journal yet');
		writeFileSync(path, line(start) + JSON.stringify(end).slice(0, 40));
		assert.equal(importJournal(db, path), 0, 'a line that is being written is not an error');
		const [open] = listRuns(db, 5).supervised;
		assert.deepEqual(
			[open.harness, open.session, open.exitCode, open.changedSettings],
			['claude', start.sessionId, null, []],
		);
		writeFileSync(path, line(start) + line(end) + line({ ...end, exitCode: 0 }));
		importJournal(db, path);
		importJournal(db, path);
		const runs = listRuns(db, 5).supervised;
		assert.equal(runs.length, 1);
		assert.equal(runs[0].exitCode, 130);
		assert.deepEqual(runs[0].changedSettings, end.changedSettings);
	});

	it('counts broken lines and reads the rest', () => {
		const db = new DatabaseSync(':memory:');
		db.exec(EXECUTION_DDL);
		const path = join(root, 'b.jsonl');
		writeFileSync(path, `{"v":1\n${line({ ...start, cli: 'unknown' })}${line({ ...start, v: 2 })}`);
		appendFileSync(path, line({ ...start, sessionId: null }));
		assert.equal(importJournal(db, path), 3);
		assert.equal(listRuns(db, 5).supervised[0].session, null);
	});
});

const version = (db: DatabaseSync) => db.prepare('PRAGMA user_version').get()?.user_version;

describe('v5 and v6 migration', () => {
	it('backs up a v4 database, keeps its rows, and works when two processes open it', () => {
		const path = join(root, 'hub.sqlite');
		const v4 = new HubStore(path);
		for (const table of ['steps', 'saves', 'approvals', 'slots', 'obstacles', 'consents']) {
			v4.db.exec(`DROP TABLE ${table}`);
		}
		v4.db.exec('DROP TABLE supervised_runs; DROP TABLE runs; PRAGMA user_version = 4');
		v4.appendEvent({ harness: 'ui', eventType: 'fixture', message: 'kept' });
		const events = () => Number(v4.db.prepare('SELECT count(*) AS n FROM events').get()?.n);
		const before = events();

		const first = new HubStore(path);
		assert.equal(version(first.db), 6);
		const second = new HubStore(path);
		assert.equal(version(second.db), 6);
		assert.equal(second.lastMigrationBackupPath, null);
		assert.equal(events(), before);
		assert.equal(first.verifyEventChain().valid, true);

		const backup = first.lastMigrationBackupPath;
		assert.ok(backup !== null && backup.includes('.pre-v5-') && existsSync(backup));
		const old = new DatabaseSync(backup, { readOnly: true });
		assert.equal(version(old), 4);
		assert.equal(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'runs'").get(), undefined);
		for (const db of [old, v4.db, first.db, second.db]) db.close();
	});
});

const run: Run = {
	id,
	taskId: 't',
	repo: '/r',
	cli: 'agy',
	state: 'queued',
	prompt: 'p',
	model: 'p/m',
	effort: null,
	baseCommit: 'a'.repeat(40),
	sessionId: null,
	attempt: 1,
	maxAttempts: 2,
	stop: null,
	savedAttempt: 0,
	exitCode: null,
	outOfMemory: false,
	memoryGiB: 1,
	obstacle: null,
	undecidedBlocks: 0,
	verifiedAttempt: 0,
	verifyPassed: null,
	failure: null,
};

describe('MCP tool run_trace', () => {
	it('lists supervised and unattended runs, traces one, and reports an unknown id', async (t) => {
		const saved = {
			AGENT_HUB_DB: process.env.AGENT_HUB_DB,
			AGENT_HUB_SUPERVISED_DIR: process.env.AGENT_HUB_SUPERVISED_DIR,
		};
		process.env.AGENT_HUB_DB = join(root, 'mcp.sqlite');
		process.env.AGENT_HUB_SUPERVISED_DIR = root;
		store.close();
		writeFileSync(join(root, 'supervised-runs.jsonl'), line(start));
		insertRun(store.db, run);
		const server = createAgentHubMcpServer('http://localhost:3000');
		const client = new Client({ name: 'trace-test', version: '1.0.0' });
		const [near, far] = InMemoryTransport.createLinkedPair();
		await server.connect(far);
		await client.connect(near);
		t.after(async () => {
			await client.close();
			store.close();
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});
		const call = async (args: object) => {
			const { content, isError } = await client.callTool({
				name: 'run_trace',
				arguments: { ...args },
			});
			return { text: (content as { text: string }[])[0].text, isError };
		};

		const list = JSON.parse((await call({})).text);
		assert.equal(list.supervised[0].session, start.sessionId);
		assert.deepEqual([list.unattended[0].id, list.unattended[0].harness], [id, 'agy']);
		const trace = JSON.parse((await call({ run: id })).text);
		assert.deepEqual([trace.harness, trace.facts.state, trace.steps], ['agy', 'queued', []]);
		const unknown = await call({ run: '99999999-2222-4333-8444-555555555555' });
		assert.equal(unknown.isError, true);
		assert.match(unknown.text, /does not exist/);
	});
});
