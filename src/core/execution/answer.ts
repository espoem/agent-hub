/** Finds the answer of the agent in what its CLI printed. */
import type { Run } from './run';

type Event = {
	type?: string;
	event?: string;
	data?: { content?: string };
	result?: { response?: string };
};

const events = (text: string): Event[] =>
	text.split('\n').flatMap((line) => {
		// The kept output can begin in the middle of a line.
		if (!line.startsWith('{')) return [];
		try {
			return [JSON.parse(line) as Event];
		} catch {
			return [];
		}
	});

/** `log` holds both streams under the headings that `tail` prints. */
export function answerOf(cli: Run['cli'], log: string): string {
	const out = log.replace(/^==> out <==\n/, '').split(/\n?==> err <==(?:\n|$)/, 1)[0] ?? '';
	switch (cli) {
		case 'claude':
		case 'opencode':
		case 'pi':
			return out.trim();
		case 'copilot':
			return (
				events(out)
					.filter((e) => e.type === 'assistant.message' && e.data?.content?.trim())
					.at(-1)
					?.data?.content?.trim() ?? ''
			);
		case 'agy':
			return (
				events(out)
					.findLast((e) => e.event === 'result')
					?.result?.response?.trim() ?? ''
			);
	}
}
