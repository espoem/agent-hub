import assert from 'node:assert/strict';
import test from 'node:test';
import { answerOf } from './answer';

const log = (out: string, err = '') => `==> out <==\n${out}\n==> err <==\n${err}`;

const said = (content: string) =>
	JSON.stringify({ type: 'assistant.message', data: { content, toolRequests: [] } });

test('the answer is what the agent said last, without what its CLI adds', () => {
	for (const cli of ['claude', 'opencode', 'pi'] as const)
		assert.equal(answerOf(cli, log('Two\nlines.\n', 'a warning')), 'Two\nlines.');
	const copilot = [said('First.'), said('Done.'), said(''), '{"type":"result","exitCode":0}'];
	assert.equal(answerOf('copilot', log(copilot.join('\n'))), 'Done.');
	const agy = [
		'cut off"}',
		'{"event":"step"}',
		'{"event":"result","result":{"response":"Fixed.","status":"SUCCESS"}}',
	];
	assert.equal(answerOf('agy', log(agy.join('\n'))), 'Fixed.');
});

test('no answer is an empty one', () => {
	for (const cli of ['claude', 'opencode', 'pi', 'copilot', 'agy'] as const)
		for (const text of ['', log('')]) assert.equal(answerOf(cli, text), '');
});
