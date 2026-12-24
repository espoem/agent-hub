# CLI runs are explicit, contained, and never lose their session

The hub started agent CLIs with parts of the command left to their defaults, and quietly continued without protection when a sandbox or worktree was missing. Both make a run unpredictable: the CLI may pick another model or keep write access in a read-only role, and a writing agent may work directly in the user's checkout. We decided that a run states everything it depends on, and does not start when the hub cannot do that.

## Decisions

- **Explicit command line**: every CLI backend in `config/agents.json` has templates for the prompt, model, effort, read-only and writing permissions, and session. A missing template, a model such as `auto`, or a short alias ends the run with the reason. `src/core/cliCommands.golden.json` holds the exact commands.
- **Isolation is a condition** (replaced by [ADR-0015](0015-one-isolation-decided-by-the-hub.md)): a writing role runs only in its own workspace and in a sandbox. `isolation_unavailable` and `isolation_required` replace the earlier fallback to a virtual workspace or to no sandbox. A routing rule may tighten isolation, approval, and checks of a writing role, never loosen them. Tests and lint of changed code run in the sandbox too.
- **Session**: the hub knows the session id before the agent starts and records it with the harness, model, and folder in the `session.started` event. A CLI that ties a session to a folder would go on writing to the previous worktree, so the session is moved first (OpenCode by `session.move`, Pi by a copy). A CLI that cannot move it starts a new session.
- **Processes**: each agent gets a process group and the variable `AGENT_HUB_RUN_MARK`. When the run or the hub ends, the hub ends the group, every process with that mark, and orphans in the workspace. The group is not enough, because shells of Claude Code, OpenCode, and Pi put background jobs into groups of their own.
- **Git**: the hub runs git on agent folders without hooks, file system monitors, and filters that the repository defines. Filters from the user's own configuration, such as Git LFS, keep working.
- **Work is kept**: a patch that does not apply, or whose revision fails, stays pending with its workspace. Changes of a failed run are part of its result. Only the holder of the daemon lock marks interrupted runs as failed.
- **No warm OpenCode server**: the shared server works outside the sandbox of the run, so the bundled config starts OpenCode with `--standalone`.

## Consequences

- Read-only roles cannot run shell commands in OpenCode, Pi, Copilot, and Antigravity. The hub's checks run the tests.
- A scheduled job with a writing role ends with the reason instead of writing into the checkout.
- Writing nodes of a DAG work in worktrees. The result lists the folders whose changes are not applied.
- macOS hides the environment of its own programs. Such a process that also left the workspace is not found; only a virtual machine covers that.
