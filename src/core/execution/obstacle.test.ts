import assert from 'node:assert/strict';
import test from 'node:test';
import { findObstacle, obstacleUntil } from './obstacle';

// Messages that the real CLIs printed in the hub's history.
const REAL: [string, ReturnType<typeof findObstacle>][] = [
	[
		'Error 402, Message: Your prepayment credits are depleted. , Status: RESOURCE_EXHAUSTED',
		'credit',
	],
	['OpenCode Go monthly usage limit reached. Switch to a free model', 'quota'],
	['429: {"type":"GoUsageLimitError","message":"resets in 5d 16h"}', 'quota'],
	["You've hit your weekly limit · resets 1am (Europe/Prague)", 'quota'],
	["You've hit your 5-hour limit · resets 8:50pm", 'quota'],
	['Authentication required. Please visit the URL to log in:', 'login'],
	['Error: Authentication token found but could not be validated.', 'login'],
	['Execution failed: Model "gpt-6.1-sol" is not available.', 'model'],
	['model gemini-4-hydrogen is not recognized as a known model', 'model'],
	['"message":"Execution failed: Model \\"gpt-6-luna\\" is not available."}', 'model'],
	['"Model access is disabled for kimi-k3.1-pro in this workspace.', 'model'],
	['TypeError: x is not a function', null],
];

test('real messages are recognized', () => {
	for (const [text, kind] of REAL) assert.equal(findObstacle(text), kind, text);
});

test('the same words higher up in the output are not an obstacle', () => {
	assert.equal(findObstacle('expect: not logged in\na\nb\nc\n'), null);
});

test('the provider names the time, otherwise the pause doubles up to a day', () => {
	assert.equal(obstacleUntil('resets in 5d 16h', 3, 0), (5 * 24 + 16) * 3_600_000);
	assert.equal(obstacleUntil('limit reached', 0, 0), 1_800_000);
	assert.equal(obstacleUntil('not logged in', 20, 0), 86_400_000);
});

test('the heading of an empty error stream does not hide the message', () => {
	const events = [
		'{"type":"session.error","data":{"message":"Execution failed: Model \\"m-1\\" is not available."}}',
		'{"type":"assistant.idle"}',
		'{"type":"result","exitCode":1}',
	];
	assert.equal(findObstacle(`==> out <==\n${events.join('\n')}\n\n==> err <==\n\n`), 'model');
});
