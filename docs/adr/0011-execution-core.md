# One function decides what happens to an unattended run

Today the state of a run is spread over the runner, the task service, and the process that started it. After a crash of the hub nobody can say what was going on, and a session can be lost. Unattended runs in virtual machines last longer and fail in more ways, so they get a core of their own in `src/core/execution/`. This change brings the core and its tables. The devvm backend that runs in it is [ADR-0012](0012-unattended-runs-in-devvm.md).

## Decisions

- **One loop for the normal path and recovery**: the hub observes the place of the run, calls `decide(run, observation)`, and does the one action it returns. `decide` is pure and covers every run and every observation. After a crash the same loop goes on, so there is no separate recovery code.
- **States that make no sense cannot be stored**: the Zod schema and the `CHECK` constraints and triggers of the database hold the same rules. A test compares the two over the combinations of the fields. A finished run never changes, and a session id is written once.
- **The model is checked, not only sampled**: `run.model.test.ts` walks all reachable states, with crashes of the hub, the machine, and the agent, and checks that each can still end and that no work or session is lost.
- **A run waits instead of failing**: missing memory, a busy harness, a quota, a login, or credit are reasons to wait and cost no attempt. Only a person's decision, a time limit, or a failure of the work itself ends a run.
- **Trace**: each action is one row in `steps`, written before the action and closed after it. An open row names the step in which the hub died. Long steps also hold the time of their parts. Every state and action has a sentence for people, and secrets are removed from errors.
- **Harness and session**: they form one fact of the run and never change. `supervised_runs` holds the same for runs started with `safe-<cli>`. The hub reads them from the launcher's journal, `~/.agent-hub/supervised-runs.jsonl`, whenever somebody asks for the list. The launcher works without the hub.

## Consequences

- The database moves to `user_version = 5`. The hub first makes a copy, `<database>.pre-v5-<time>.bak`. The new tables stand next to the old ones, so an older build still opens the database.
- `agent-hub --runs` lists runs, `agent-hub --trace <run>` prints one, and the MCP tool `run_trace` gives both to agents.
- A line of the journal that the hub cannot read is counted and skipped. `--runs` shows the count.
- `metrics.json` holds the limits by which later steps are judged. A missing measurement counts as a failure.
