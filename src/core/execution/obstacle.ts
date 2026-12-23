/**
 * Tells an agent that failed at its task from one that never got to work: no money on the account, no quota,
 * no login, no such model.
 * Those runs are repeated later instead of failed. Only the last lines of a failed CLI count: the same words
 * higher up can come from the repository or its tests.
 */
export const OBSTACLES = ['credit', 'quota', 'login', 'model'] as const;
export type Obstacle = (typeof OBSTACLES)[number];

const SIGNS: Record<Obstacle, RegExp> = {
	// Before quota: Google sends the same status for both, but only a person can add money.
	credit: /credits are depleted|credit balance is too low/i,
	quota: /usage limit reached|hit your [\w-]+ limit|GoUsageLimitError|RESOURCE_EXHAUSTED/i,
	login: /authentication required|not logged in|token found but could not be validated/i,
	model: /model \\?"?[\w.:/-]+\\?"? is not (available|recognized)|model access is disabled/i,
};

export function findObstacle(output: string): Obstacle | null {
	const end = output
		.split('\n')
		// `tail` puts a heading above each stream, which would count as the end of an empty one.
		.filter((line) => line.trim() !== '' && !/^==> .* <==$/.test(line))
		.slice(-3)
		.join('\n')
		.slice(-3000);
	return OBSTACLES.find((kind) => SIGNS[kind].test(end)) ?? null;
}

const RETRY_MS = 30 * 60_000;

const LONGEST_MS = 24 * 3_600_000;

/**
 * When to try again: at the time the provider names, otherwise after half an hour, then twice as long each
 * time up to a day. So a misread message cannot stop a harness for good, nor spend money in a tight loop.
 */
export function obstacleUntil(output: string, tries: number, now: number): number {
	const [, days = 0, hours = 0, minutes = 0] =
		/resets in (?:(\d+)d ?)?(?:(\d+)h ?)?(?:(\d+)m)?/i.exec(output) ?? [];
	const named = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60_000;
	return now + (named || Math.min(RETRY_MS * 2 ** tries, LONGEST_MS));
}
