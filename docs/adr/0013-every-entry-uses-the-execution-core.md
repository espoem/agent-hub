# Every entry point hands its work to the execution core

MCP, A2A, ACP, the web UI, DAGs, and best-of-n runs all start CLIs in one place, `executeAgent` in `src/core/runner.ts`. Until now that place started them on the user's computer. A request could be refused because the harness was busy, and the work was lost when the hub died. That place now submits a run to the core from [ADR-0011](0011-execution-core.md), which works in virtual machines ([ADR-0012](0012-unattended-runs-in-devvm.md)).

## Decisions

- **Each backend says where it works**: `place` names `vm` or `host`, separately for reading and writing. A CLI backend without it is refused when the configuration loads. Cron jobs and git hooks always use a virtual machine when the backend has one.
- **Work waits, it is not refused**: one queue holds all runs. `defaults.unattended.memoryBudgetGiB` limits the virtual machines, by default to two of 1 GiB. A run that waits says why, and for what the user has to do it names the command.
- **One hub works on a database**: the queue holds a lock, `<database>.driver`. A second process on the same database submits runs and waits for them. It takes the queue over when the first one ends.
- **Consent once per CLI**: a CLI works unattended only after `--allow-unattended <cli>`. Only the command line can give it, so an agent cannot give it to itself over MCP. The same holds for answers about blocked addresses.
- **Consent replaces the ToS guard in virtual machines**: also for cron jobs and git hooks, which the guard refused on a subscription. The command says that a provider may close the account for this. In the mode `strict-api-only` the guard still decides first.
- **Keys stay with devvm**: `--save-key <backend>` lets devvm ask for the key. It does not pass through the hub, and the agent sees a placeholder.
- **Another CLI first, waiting second**: a role with several backends asks each of them once. If one is not allowed or lacks its key, the next one works. If all are blocked, the first one waits.
- **Long work does not hold the call**: an MCP tool answers with the status `working` when the run needs the user, or after `replyAfterSeconds`. The work goes on, and `task_inspect` has the result.
- **Work survives the hub**: after a restart the hub follows the runs of unfinished tasks. Their changes wait for approval, whatever was asked before.
- **The folder of the user is a source, not a workplace**: a run starts from a snapshot with uncommitted and new files, without ignored ones. Its changes come back into the worktree of the task.
- **Best-of-n uses its winner**: without approval the winning patch is applied. One that does not apply waits for approval.
- **A DAG leaves no folders**: the changes of its nodes are kept in `refs/agent-hub/dag/<run>/<node>` and their worktrees are removed.

Antigravity on a subscription only reads, and works on the user's computer when the user starts it. For writing and unattended work it needs a Gemini API key.

## Consequences

- Before the first use the user allows each CLI and saves its key. Until then its work waits and says so.
- Every folder has to be in a git repository. The hub says so when it is not.
- A CLI does not continue its own conversation from an earlier request. The earlier requests and answers are put into the prompt. Later attempts of the same run do continue the session.
- The effort `minimal` does not exist in a virtual machine and is refused.
- After a crash of the hub, a run that fails is not given to another backend.
- Two approaches in one race would hold all memory, so `race` tries its backends one after another when they work in virtual machines.
- The database goes to `user_version = 6`, which adds the table `consents`.
- `scripts/queue-golden.ts` sends eight tasks at once through a real hub, then tests missing consent and a killed hub. Like the other golden script it is not part of CI.

## Rollback

Set `place` of a backend to `host` to start it on the computer as before. That code stays until a later step removes it. To undo everything, revert the change; an older build still opens the database.
