/** Lets the CLIs of the hub work in virtual machines: from a request of a role to its answer and changes. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { resolveHubPaths } from './daemon';
import { answerOf } from './execution/answer';
import { type Check, type CheckResult, checkScript, readChecks } from './execution/check';
import { isAllowed } from './execution/consent';
import { type Driver, startDriver } from './execution/driver';
import { explain } from './execution/explain';
import { buildImage, openDevvmHome } from './execution/image';
import { AGENT_CLIS, EFFORTS, MEMORY_SIZES, type Run } from './execution/run';
import { finalCommit, openObstacle } from './execution/schema';
import { bring, snapshot } from './execution/snapshot';
import { cancelRun, follow, type RunStatus } from './execution/submit';
import { createRun } from './execution/unattended';
import type {
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	ExecutorBackendConfig,
	HubConfig,
} from './types';
import type { HubStore } from './store';

/** Where a CLI works. `host` is this computer, with nothing but the flags of the CLI to keep it from writing. */
const PlaceSchema = z.enum(['vm', 'host']);

/** What a CLI needs in a VM. Everything is stated, so neither devvm nor the CLI decides. */
const VmBackendSchema = z.strictObject({
	/** Put before the model id, for a CLI that wants `provider/model`. */
	modelPrefix: z.string(),
	/** The key the user saves once with `--save-key`. The VM gets a placeholder.
	 * Null for a model that needs none. */
	key: z
		.strictObject({
			name: z.string().min(1),
			/** Null for a key that devvm knows by itself. */
			define: z
				.strictObject({
					hosts: z.array(z.string().min(1)).min(1),
					env: z.string().min(1),
					header: z.string().min(1),
					prefix: z.string().min(1),
				})
				.nullable(),
		})
		.nullable(),
	/** Addresses besides those of the key. */
	hosts: z.array(z.string().min(1)),
	/** Bash commands that write the settings of the CLI. */
	setup: z.string().min(1),
	/** Runs of this CLI at one time. */
	maxOpen: z.int().min(1),
});
export type VmBackendConfig = z.infer<typeof VmBackendSchema>;

const UnattendedSchema = z.strictObject({
	/** Memory for all VMs together. */
	memoryBudgetGiB: z.number().positive(),
	/** Memory of one VM. A run that needs more gets the next size. */
	memoryGiB: z.literal(MEMORY_SIZES),
	cpus: z.int().min(1),
	maxAttempts: z.int().min(1),
	timeoutSeconds: z.int().min(1),
	checkpointSeconds: z.int().min(1),
	/** An MCP call answers after this time that the work goes on, because its client stops waiting. */
	replyAfterSeconds: z.int().min(1),
	/** The checks of the work, together with installing what the project needs. */
	checkSeconds: z.int().min(1),
	/** Addresses that every run may reach, such as package registries. */
	hosts: z.array(z.string().min(1)),
});
export type UnattendedConfig = z.infer<typeof UnattendedSchema>;

const PlacesSchema = z.strictObject({ read: PlaceSchema, write: z.literal('vm') });
export type BackendPlaces = z.infer<typeof PlacesSchema>;

function check(schema: z.ZodType, value: unknown, name: string): void {
	const { error } = schema.safeParse(value);
	if (error) throw new Error(`${name}: ${z.prettifyError(error)}`);
}

/** Fails when a CLI does not say where it works, or says VM without saying how. */
export function checkPlaces({ backends, defaults }: HubConfig): void {
	for (const [id, cfg] of Object.entries(backends)) {
		if (cfg.type !== 'cli') continue;
		check(PlacesSchema, cfg.place, `backends.${id}.place`);
		check(z.enum(AGENT_CLIS), cfg.cmd, `backends.${id}.cmd`);
		check(VmBackendSchema, cfg.vm, `backends.${id}.vm`);
		check(UnattendedSchema, defaults.unattended, 'defaults.unattended');
	}
}

/** Nobody sits at the computer when these start, so nothing of them runs outside a VM. */
const ALONE = new Set(['cron', 'git-hook']);

export function worksInVm(
	cfg: ExecutorBackendConfig,
	{ readOnly, origin }: { readOnly: boolean; origin: string },
): boolean {
	if (cfg.type !== 'cli') return false;
	if (!cfg.place)
		throw new Error(`The backend "${cfg.cmd}" does not say where it works ("place").`);
	if (ALONE.has(origin) && cfg.vm) return true;
	return !readOnly || cfg.place.read === 'vm';
}

const drivers = new WeakMap<HubStore, Driver>();
const POLL_MS = 1000;
const RETRY_MS = 60_000;

/** Makes sure that somebody works on the queue. Also picks up runs that a dead hub left. */
export function ensureDriver(
	store: HubStore,
	readConfig: () => HubConfig,
	start: typeof startDriver = startDriver,
): void {
	if (drivers.has(store)) return;
	const { vmHome } = resolveHubPaths({ env: process.env });
	const driver = start(store.db, {
		openHome: async () => {
			const home = openDevvmHome(vmHome);
			await buildImage(home, vmHome);
			return home;
		},
		limits: () => {
			const { backends, defaults } = readConfig();
			const maxOpen = Object.fromEntries(AGENT_CLIS.map((cli) => [cli, 1])) as Record<
				Run['cli'],
				number
			>;
			for (const { cmd, vm } of Object.values(backends))
				if (vm) maxOpen[cmd as Run['cli']] = Math.max(maxOpen[cmd as Run['cli']], vm.maxOpen);
			return { memoryBudgetGiB: unattended(defaults).memoryBudgetGiB, maxOpen };
		},
		pollMs: POLL_MS,
		retryMs: RETRY_MS,
	});
	drivers.set(store, driver);
}

export function stopDriver(store: HubStore): void {
	drivers.get(store)?.stop();
	drivers.delete(store);
}

function unattended(defaults: HubConfig['defaults']): UnattendedConfig {
	if (!defaults.unattended) throw new Error('defaults.unattended is missing in the configuration.');
	return defaults.unattended;
}

/** What only a person or time can remove. Another harness may do the work meanwhile. */
const BLOCKS = new Set<RunStatus['waitsFor']>(['consent', 'login', 'credit', 'quota', 'model']);

const HISTORY_TURNS = 8;
const HISTORY_CHARS = 12_000;

/** Every run has a session of its own, so what was said before travels in the prompt. */
function promptFor(store: HubStore, req: ExecutionRequest, readOnly: boolean, inside: string) {
	const independent =
		req.contextMode === 'blind_eval'
		|| req.contextMode === 'independent_review'
		|| req.strategy === 'council-member'
		// The nodes of a DAG share a context, and each prompt already holds what its node needs.
		|| req.dagRunId !== undefined;
	const turns = independent ? [] : store.getUnifiedContextHistory(req.contextId);
	// The newest turn is this request.
	const before = turns
		.slice(-HISTORY_TURNS - 1, -1)
		.map((t) => `${t.role === 'user' ? 'Request' : 'Answer'}: ${t.content}`)
		.join('\n\n')
		.slice(-HISTORY_CHARS);
	return [
		before && `Earlier in this conversation:\n\n${before}\n\nNow:`,
		inside && `Work in the folder ${inside} of the repository.`,
		readOnly && 'Only your written answer counts. Changes to files are thrown away.',
		req.prompt,
	]
		.filter(Boolean)
		.join('\n\n');
}

const readLog = (id: string, attempt: number, kind = ''): string => {
	const { vmHome } = resolveHubPaths({ env: process.env });
	try {
		return readFileSync(join(vmHome, 'saves', `${id}.${attempt}${kind}.log`), 'utf8');
	} catch {
		return '';
	}
};

export type VmAgentInput = {
	agentId: string;
	cfg: ExecutorBackendConfig;
	req: ExecutionRequest & { taskId: string };
	candidate: { model: string; runtimeEffort: string };
	cfgDoc: HubConfig;
	readOnly: boolean;
};

/**
 * Submits one run and waits for it. It never refuses work: what is missing makes the run wait. Only a caller
 * that has another candidate gets `blocked` back.
 */
export async function runInVm(
	store: HubStore,
	{ agentId, cfg, req, candidate, cfgDoc, readOnly }: VmAgentInput,
	hooks: ExecutionHooks,
): Promise<ExecutionResult> {
	const startedAt = Date.now();
	const { db } = store;
	const { vm } = cfg;
	const cli = z.enum(AGENT_CLIS).parse(cfg.cmd);
	if (!vm) throw new Error(`The backend "${agentId}" does not say what it needs in a VM ("vm").`);
	const { memoryGiB, maxAttempts, cpus, timeoutSeconds, checkpointSeconds, checkSeconds, hosts } =
		unattended(cfgDoc.defaults);
	const checks = readOnly ? [] : (req.checks ?? []);
	const blocked = (why: string): ExecutionResult => ({
		ok: false,
		skipped: true,
		blocked: true,
		text: `${agentId}: ${why}`,
	});
	if (req.skipIfBlocked) {
		if (!isAllowed(db, cli)) return blocked(`${cli} is not allowed to work unattended yet.`);
		const obstacle = openObstacle(db, cli);
		if (obstacle !== null) return blocked(`${cli} waits for ${obstacle}.`);
	}

	const folder = req.cwd ?? process.cwd();
	const from = await snapshot(folder);
	const { vmHome } = resolveHubPaths({ env: process.env });
	const id = createRun(
		db,
		{ saves: join(vmHome, 'saves') },
		{
			taskId: req.taskId,
			repo: from.repo,
			cli,
			prompt: promptFor(store, req, readOnly, from.inside),
			model: candidate.model.startsWith(vm.modelPrefix)
				? candidate.model
				: vm.modelPrefix + candidate.model,
			effort:
				candidate.runtimeEffort === 'none' ? null : z.enum(EFFORTS).parse(candidate.runtimeEffort),
			baseCommit: from.commit,
			maxAttempts,
			memoryGiB,
			settings: {
				cpus,
				timeoutSeconds,
				checkpointSeconds,
				setup: vm.setup,
				verify: checks.length > 0 ? checkScript(checks, from.commit) : 'true',
				verifySeconds: checkSeconds,
				secret: vm.key?.name ?? null,
				hosts: [...vm.hosts, ...hosts],
			},
		},
	);
	ensureDriver(store, () => cfgDoc);
	store.appendEvent({
		traceId: req.traceId,
		taskId: req.taskId,
		contextId: req.contextId,
		harness: cfg.harness,
		agentId,
		eventType: 'run.submitted',
		severity: 'info',
		message: `Agent "${agentId}" gets run ${id} in a virtual machine.`,
		metadata: { runId: id, workerRunId: req.workerRunId ?? null, model: candidate.model, readOnly },
	});

	let given = '';
	const run = await follow(db, id, {
		signal: hooks.signal,
		pollMs: POLL_MS,
		onStatus: (status) => {
			if (req.skipIfBlocked && BLOCKS.has(status.waitsFor)) {
				given = status.text;
				cancelRun(db, id);
				return;
			}
			hooks.onRun?.({ ...status, taskId: req.taskId, dagRunId: req.dagRunId ?? null });
			hooks.onProgress?.({
				phase: status.waitsFor === null ? 'run_step' : 'run_wait',
				agent: agentId,
				reason: status.waitsFor ?? undefined,
				message: `${agentId} (run ${id}): ${status.text}`,
			});
		},
	});
	if (given && run.state === 'canceled') return blocked(given);

	const durationMs = Date.now() - startedAt;
	const { ok, text } = resultOf(run);
	const checked = checksOf(run, checks);
	const canceled = run.state === 'canceled';
	store.recordTelemetry({
		taskId: req.taskId,
		role: req.role ?? null,
		strategy: req.strategy ?? null,
		agentId,
		status: ok ? 'ok' : canceled ? 'canceled' : run.failure === 'timeout' ? 'timeout' : 'error',
		durationMs,
		...(ok ? {} : { error: text.slice(0, 500) }),
	});
	// What the agent managed before it failed is part of the result too.
	if (!readOnly && run.savedAttempt > 0) await bring(folder, from.commit, savedCommit(store, run));
	if (canceled) return { ok: false, canceled: true, text: 'Task canceled.', durationMs };
	const ended = {
		text,
		durationMs,
		...(checked.length > 0 ? { checks: checked } : {}),
		...(run.exitCode === null ? {} : { exitCode: run.exitCode }),
	};
	return ok ? { ...ended, ok, handledBy: agentId, handledHarness: cfg.harness } : { ...ended, ok };
}

export const savedCommit = (store: HubStore, run: Run) =>
	finalCommit(store.db, { ...run, attempt: run.savedAttempt });

/** Nothing for a run that changed nothing, or that ended before its checks. */
function checksOf(run: Run, checks: readonly Check[]): CheckResult[] {
	if (checks.length === 0 || run.verifiedAttempt === 0) return [];
	const log = readLog(run.id, run.verifiedAttempt, '.verify');
	return run.verifyPassed && log === '' ? [] : readChecks(checks, log);
}

/** The answer of the agent, or why there is none. Work that failed its checks has an answer too. */
export function resultOf(run: Run): { ok: boolean; text: string } {
	const log = readLog(run.id, run.savedAttempt);
	const answer = answerOf(run.cli, log);
	const worked = run.state === 'completed' || run.failure === 'verify_failed';
	if (worked && answer) return { ok: true, text: answer };
	const why = worked ? 'The agent ended without an answer.' : explain(run, null).now;
	const said = log.trim().slice(-500);
	return { ok: false, text: `Run ${run.id}: ${why}${said && ` It said last: ${said}`}` };
}
