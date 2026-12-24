/** Checks the work of an agent in the VM of its run: installs what the project needs, then runs commands. */
import { z } from 'zod';

export type Check = {
	name: string;
	/** Bash command, run in a clean checkout of the work. */
	command: string;
	/** Script of `package.json` that has to exist, or null for a command that needs none. */
	script: string | null;
};

/** `not_run` says nothing about the work, so nobody should repair it. */
const OUTCOMES = ['passed', 'failed', 'not_run'] as const;
export type CheckResult = {
	name: string;
	outcome: (typeof OUTCOMES)[number];
	durationMs: number;
	/** The end of what the command printed, or why it did not run. */
	output: string;
};

/** What `npm run` offers in most projects. */
export const GATE: readonly Check[] = ['lint', 'test'].map((script) => ({
	name: script,
	command: `npm run ${script}`,
	script,
}));

export const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const OUTPUT_BYTES = 20_000;
const HEADING = 'agent-hub-check';

/**
 * One lock file says which package manager to use. With none or several the hub would have to guess, so the
 * checks do not run. Of the tools of the project only node and the package manager are installed. It returns 2
 * when the project cannot be installed at all, and 1 when it should have worked.
 */
const INSTALL = `install() {
	[ -f package.json ] || return 0
	local found=() pm tool
	{ [ -f bun.lock ] || [ -f bun.lockb ]; } && found+=(bun)
	[ -f pnpm-lock.yaml ] && found+=(pnpm)
	[ -f yarn.lock ] && found+=(yarn)
	{ [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; } && found+=(npm)
	if [ \${#found[@]} -ne 1 ]; then echo "The project needs exactly one lock file, it has \${#found[@]}."; return 2; fi
	pm=\${found[0]}
	export MISE_EXEC_AUTO_INSTALL=false
	for tool in node "$pm"; do
		if [ -n "$(mise ls --current --no-header "$tool" 2>/dev/null)" ]; then mise install "$tool" || return 1; fi
	done
	case $pm in
		npm) mise exec -- npm ci ;;
		yarn) mise exec -- yarn install --immutable ;;
		*) mise exec -- "$pm" install --frozen-lockfile ;;
	esac || return 1
}`;

/**
 * Bash for the `verify` setting of a run. It ends with 1 if a check failed or the install did, because then the
 * hub asks about blocked hosts. A project without the script or the lock file is no reason to ask. The report is
 * encoded, so nothing that the project prints can look like a line of it.
 */
export function checkScript(checks: readonly Check[], baseCommit: string): string {
	return [
		// Nothing changed, so there is nothing to judge.
		`if [ "$(git rev-parse HEAD)" = ${baseCommit} ]; then exit 0; fi`,
		`report() { echo "${HEADING} $1 $2 $3 $(tail -c ${OUTPUT_BYTES} ~/check.out | base64 -w0)"; }`,
		// The clock of the VM can jump back when it is set, the time since its start cannot.
		`now() { awk '{ print int($1 * 1000) }' /proc/uptime; }`,
		INSTALL,
		'install >~/check.out 2>&1 </dev/null; ready=$?; bad=$((ready == 1))',
		...checks.map(({ name, command, script }) => {
			const run = [
				'start=$(now)',
				`mise exec -- bash -c ${quote(command)} >~/check.out 2>&1 </dev/null; code=$?`,
				'took=$(($(now) - start))',
				`if [ $code = 0 ]; then report ${name} passed $took; else echo "Exit code $code." >>~/check.out; report ${name} failed $took; bad=1; fi`,
			].join('; ');
			const missing =
				script === null
					? 'false'
					: `! mise exec -- node -e 'process.exit(require("./package.json").scripts?.[process.argv[1]] ? 0 : 1)' ${script} 2>/dev/null`;
			return [
				`if [ $ready != 0 ]; then report ${name} not_run 0`,
				`elif ${missing}; then echo 'package.json has no script "${script}".' >~/check.out; report ${name} not_run 0`,
				`else ${run}; fi`,
			].join('; ');
		}),
		'exit $bad',
	].join('\n');
}

const LineSchema = z.tuple([
	z.literal(HEADING),
	z.string(),
	z.enum(OUTCOMES),
	z.coerce.number().int().nonnegative(),
	z.string().optional(),
]);

/** A check without a line did not come to its end, for example because the time was over. */
export function readChecks(checks: readonly Check[], log: string): CheckResult[] {
	const done = new Map<string, CheckResult>();
	for (const line of log.split('\n')) {
		const { data } = LineSchema.safeParse(line.trim().split(' '));
		if (!data) continue;
		const [, name, outcome, durationMs, output = ''] = data;
		done.set(name, {
			name,
			outcome,
			durationMs,
			output: Buffer.from(output, 'base64').toString('utf8').trim(),
		});
	}
	return checks.map(
		({ name }) =>
			done.get(name) ?? {
				name,
				outcome: 'not_run',
				durationMs: 0,
				output: 'The checks were ended before this one was done.',
			},
	);
}
