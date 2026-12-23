/** The exact unattended command of each CLI. Every flag here was tried on the real CLI. */
import type { Run } from './run';

/** Makes an empty agy conversation without calling a model and prints its id. */
export const AGY_RESERVE = [
	'agy',
	'--no-server',
	'--input-format',
	'stream-json',
	'--output-format',
	'stream-json',
	'--print=',
];

/**
 * What the agent is told. After the first attempt it has to look before it repeats anything, also when the old
 * conversation is lost: the work folder can hold what that attempt did. `command` is what ran when it ended.
 * Nobody can say whether the command finished.
 */
export function attemptPrompt(
	{ prompt, attempt }: Pick<Run, 'prompt' | 'attempt'>,
	command: string | null,
): string {
	if (attempt === 1) return prompt;
	const about =
		command === null
			? 'Some of its steps may be done already. Check their results before you repeat any of them.'
			: `This command was running at that moment and may have finished, in part or completely:\n\n${command}\n\nCheck its result first. Run it again only if its work is missing.`;
	return `Your previous attempt at this task was interrupted. ${about}\n\nThen go on with the task:\n\n${prompt}`;
}

/**
 * Unattended command. Whatever changes the result is stated here, so that neither a default of the CLI nor
 * the user's settings decide: model, effort, permissions, session, output format, what the project may add.
 */
export function agentCommand(
	run: Pick<Run, 'cli' | 'prompt' | 'model' | 'effort'> & { sessionId: string },
	resume: boolean,
): string[] {
	const { cli, prompt, sessionId, model, effort } = run;
	const withEffort = (flag: string) => (effort === null ? [] : [flag, effort]);
	switch (cli) {
		case 'claude':
			return [
				'claude',
				'--print',
				resume ? '--resume' : '--session-id',
				sessionId,
				'--model',
				model,
				...withEffort('--effort'),
				'--permission-mode',
				'dontAsk',
				'--allowedTools',
				'Bash,Edit,Write',
				'--setting-sources',
				'user,project',
				'--strict-mcp-config',
				'--mcp-config',
				'{"mcpServers":{}}',
				'--output-format',
				'text',
				'--',
				prompt,
			];
		case 'opencode':
			return [
				'opencode',
				'run',
				// Without it the CLI hands the work to a shared service outside the sandbox.
				'--standalone',
				'--session',
				sessionId,
				'--model',
				effort === null ? model : `${model}#${effort}`,
				'--agent',
				'build',
				'--auto',
				'--format',
				'default',
				'--',
				prompt,
			];
		case 'pi': {
			const slash = model.indexOf('/');
			return [
				'pi',
				'--print',
				'--session-id',
				sessionId,
				'--provider',
				model.slice(0, slash),
				'--model',
				model.slice(slash + 1),
				...withEffort('--thinking'),
				'--tools',
				'read,bash,edit,write',
				'--no-extensions',
				'--no-mcp',
				'--approve',
				'--mode',
				'text',
				'--',
				prompt,
			];
		}
		case 'copilot':
			return [
				'copilot',
				'--no-ask-user',
				'--no-auto-update',
				// Copilot removes BASH_ENV otherwise, and note.sh would never see a command.
				'--bash-env=on',
				// Tools, paths and addresses: the VM is the limit. With tools alone, Copilot refuses files outside the
				// work folder and still ends with 0.
				'--allow-all',
				'--model',
				model,
				...withEffort('--reasoning-effort'),
				'--output-format',
				'json',
				// One flag starts and resumes; `--resume` would refuse a session that does not exist yet.
				'--session-id',
				sessionId,
				`--prompt=${prompt}`,
			];
		case 'agy':
			return [
				'agy',
				'--no-server',
				'--model',
				model,
				...withEffort('--effort'),
				'--mode',
				'accept-edits',
				'--dangerously-skip-permissions',
				'--print-timeout',
				'0s',
				'--output-format',
				'stream-json',
				// agy answers an empty id with a silent new conversation, so the type forbids a missing one.
				'--conversation',
				sessionId,
				`--print=${prompt}`,
			];
	}
}
