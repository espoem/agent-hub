/** Finishes the tasks of a hub that died. Their runs go on by themselves, only nobody waits for the results. */
import { randomUUID } from 'node:crypto';
import { toErrorMessage } from './errors';
import { bring } from './execution/snapshot';
import { follow } from './execution/submit';
import { cleanupWorkspace, collectWorkspaceDiff, prepareWorkspace } from './sandbox';
import type { HubStore } from './store';
import type { ActiveTaskStateRecord, HubConfig, TaskRecord } from './types';
import { resultOf, savedCommit } from './vmAgent';

const POLL_MS = 1000;

/** The state of the task after its last run. Changes always wait for the user, whatever was asked before. */
async function finish(
	store: HubStore,
	cfg: HubConfig,
	task: ActiveTaskStateRecord,
	runId: string,
): Promise<TaskRecord> {
	const run = await follow(store.db, runId, {
		pollMs: POLL_MS,
		onStatus: (status) =>
			store.saveTask({
				...task,
				statusText: `Run ${runId}: ${status.text}`,
				updatedAt: new Date().toISOString(),
			}),
	});
	const { ok, text } = resultOf(run);
	const done = {
		...task,
		outputText: text,
		statusText: ok ? 'Completed after a restart of the hub.' : text.slice(0, 180),
		history: [...task.history, { messageId: randomUUID(), role: 'agent' as const, text }],
		updatedAt: new Date().toISOString(),
	};
	const role = task.role ? cfg.roleProfiles[task.role] : undefined;
	if (!ok) return { ...done, state: 'failed', pending: null };
	const commit = savedCommit(store, run);
	if (role?.readOnly || commit === run.baseCommit)
		return { ...done, state: 'completed', pending: null };

	const workspace = {
		workDir: prepareWorkspace(run.repo, 'worktree').workDir,
		repoDir: run.repo,
		mode: 'worktree' as const,
		isGit: true,
		baseCommit: run.baseCommit,
	};
	try {
		await bring(workspace.workDir, run.baseCommit, commit);
		const { diff, changedFiles } = collectWorkspaceDiff(workspace);
		const req = {
			prompt: run.prompt,
			contextId: task.contextId,
			isolate: true,
			...(role ? { role: task.role ?? undefined } : { agent: task.role ?? undefined }),
		};
		return {
			...done,
			state: 'input-required',
			diffText: diff,
			statusText: `Finished after a restart of the hub. ${changedFiles.length} changed files wait for approval.`,
			pending: { ...workspace, diff, changedFiles, req },
		};
	} catch (error) {
		cleanupWorkspace(workspace);
		throw error;
	}
}

/** For the start of the hub, before it takes new work. */
export function recoverTasks(store: HubStore, cfg: HubConfig): Promise<unknown> {
	const left = store
		.listTasksByStates(['submitted', 'working'], 1000)
		.filter((task): task is ActiveTaskStateRecord => task.pending === null);
	return Promise.all(
		left.map(async (task) => {
			const failed = (why: string): TaskRecord => ({
				...task,
				state: 'failed',
				pending: null,
				statusText: why,
				updatedAt: new Date().toISOString(),
			});
			const run = store.db
				.prepare(
					'SELECT id FROM runs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
				)
				.get(task.id);
			if (!run) {
				store.saveTask(failed('The hub stopped during this task.'));
				return;
			}
			const id = String(run.id);
			const end = await finish(store, cfg, task, id).catch((error: unknown) =>
				failed(`The work is in refs/agent-hub/runs/${id}: ${toErrorMessage(error)}`),
			);
			store.saveTask(end);
		}),
	);
}
