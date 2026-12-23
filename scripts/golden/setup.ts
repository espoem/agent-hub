import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Run } from '../../src/core/execution/run';

export const MODELS: Record<Run['cli'], string> = {
	claude: 'mock-1',
	opencode: 'mock/mock',
	pi: 'mock/mock',
	copilot: 'mock-1',
	// agy refuses a model that it does not know, even in front of the stand-in.
	agy: 'gemini-4-hydrogen',
};

const file = (name: string) => readFileSync(join(import.meta.dirname, name)).toString('base64');

const service = (env: string, command: string) =>
	`[Service]\\nEnvironment=${env}\\nExecStart=/bin/bash -lc "exec ${command}"\\nRestart=always\\n[Install]\\nWantedBy=default.target\\n`;

/** The stand-ins for the models and the settings that point every CLI at them. */
export function setupScript(delayMs: number): string {
	const url = 'http://127.0.0.1:4555';
	const opencode = JSON.stringify({
		provider: {
			mock: {
				npm: '@ai-sdk/openai-compatible',
				name: 'mock',
				options: { baseURL: `${url}/v1`, apiKey: 'mock' },
				models: { mock: { name: 'mock' } },
			},
		},
		permission: 'allow',
	});
	const pi = JSON.stringify({
		providers: {
			mock: {
				baseUrl: `${url}/v1`,
				api: 'openai-completions',
				apiKey: 'mock',
				models: [{ id: 'mock' }],
			},
		},
	});
	const claude = JSON.stringify({
		env: {
			ANTHROPIC_BASE_URL: url,
			ANTHROPIC_API_KEY: 'mock',
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
		},
	});
	const units = '~/.config/systemd/user';
	return [
		`mkdir -p ~/.config/opencode ~/.pi/agent ~/.claude ~/.gemini/antigravity-cli ${units}`,
		`echo ${file('model.mjs')} | base64 -d > ~/model.mjs; echo ${file('gemini.mjs')} | base64 -d > ~/gemini.mjs`,
		`echo '${opencode}' > ~/.config/opencode/opencode.json; echo '${pi}' > ~/.pi/agent/models.json`,
		`echo '${claude}' > ~/.claude/settings.json`,
		`echo '{"modelProvider":"gemini"}' > ~/.gemini/antigravity-cli/settings.json`,
		`printf '${service(`MOCK_DELAY=${delayMs}`, 'node %%h/model.mjs 4555')}' > ${units}/mock.service`,
		`printf '${service('CWD=%%h/work', 'node %%h/gemini.mjs 4600')}' > ${units}/gemini.service`,
		`echo 'const c=require("crypto"),a=[];for(let i=0;i<44;i++){const b=Buffer.alloc(52428800);for(let o=0;o<b.length;o+=4096)c.randomFillSync(b,o,1400);a.push(b)}' > ~/hungry.js`,
		`printf 'export GEMINI_API_KEY=mock GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:4600 COPILOT_OFFLINE=true COPILOT_PROVIDER_BASE_URL=${url}/v1 COPILOT_PROVIDER_API_KEY=mock\\n' >> ~/.profile`,
		'systemctl --user daemon-reload; systemctl --user enable -q --now mock gemini; sleep 1',
	].join('\n');
}
