# The hub decides where work runs

Until now a caller could choose the isolation of a task: `isolate`, one of six sandbox backends, `auto`, or `none`. Each choice was one more way to get a run that is weaker than intended, and since [ADR-0013](0013-every-entry-uses-the-execution-core.md) almost none of them was used. We removed the choice.

- **The caller sends only the task.** The role says whether it may change files. The configuration of a backend says where it works (`place`). Nothing in a request can change either.
- **Writing happens only in a virtual machine.** `place.write` accepts only `vm`. The changes come back into a worktree of their own and wait for approval.
- **Reading on the user's computer happens in a sandbox.** In the bundled configuration that is only Antigravity, whose subscription may not be used unattended. The hub starts it like the `safe-<cli>` commands of [ADR-0010](0010-supervised-runs-in-a-tested-sandbox.md): in cplt, else in srt, and only after a live test of that sandbox. Without one it does not start, and the next agent of the role gets the task.
- **Lint and test run in the virtual machine of the agent.** The hub installs what the lock file names and runs `npm run lint` and `npm run test` in a clean checkout of the saved work. It needs exactly one lock file. Out of memory, only the checks repeat in a larger machine.
- **A check that could not run is not a failure of the work.** Each check ends as `passed`, `failed`, or `not_run`. Only `failed` pays for one repair by the agent. `not_run` says why, and does not count as passed. A project without the script or without one lock file does not make the run fail, so it never waits for an answer about a blocked host because of that. An install that fails does.
- **Best-of-N judges each attempt the same way**, in the virtual machine of that attempt.
- **Scheduled jobs only read.** Nobody would approve their changes. A job with a writing role ends with `read_only_job`.

`src/core/sandbox.ts`, the sandbox settings with their API and panel, the network policies of roles, and the pool of warm servers are gone. New databases have no `sandbox_config` table. Existing databases keep it, unused, until the user agrees to its deletion.

## Consequences

- The rules for srt in [ADR-0002](0002-srt-mitm-trust-for-go-and-native-tls-clis.md) and the network modes in [ADR-0003](0003-strict-inference-egress-under-deny-all.md) no longer apply. The network limits of a run are the `hosts` of its backend and of `defaults.unattended`.
- A private `config/agents.json` needs `defaults.unattended.checkSeconds` and `defaults.unattended.hosts`, and `place.write` has to be `vm`. The hub names a missing value and does not start.
- `delegate_agent` needs a `role`, and so does a benchmark. Without one the hub would have to guess whether the agent may write.
- A client that still sends `isolate` gets no error: the field is unknown and is dropped, and the role decides.

## Evidence

- Five golden scenarios run the checks in real virtual machines: they pass, fail, cannot run without a lock file, run out of memory, and are left out when nothing changed.
- `scripts/gate-trial.ts` gives real models a task without a rule that only lint knows. On 2026-12-24 Claude, OpenCode, and Pi each failed lint, got one repair, and passed.
- A VM without memory now ends the process that needs too much instead of swapping (`min_ttl_ms` in `config/devvm/boot.sh`). Before, about 1 run in 15 with too much work for 1 GiB swapped until its time limit. In direct trials the kernel took 5 to 54 s without the setting (12 trials) and 5 to 7 s with it (10 trials). Two jobs of 1300 MB that compress well still finished in 1 GiB.

## Known limits

- The checks run `npm run lint` and `npm run test`. Projects without `package.json` get `not_run`.
- A project decides what its scripts do, so an agent that changes them can make them pass. The report helps the person who approves the diff and does not replace them.
- The optional model that sorts tasks by domain still runs its CLI on the user's computer without a sandbox, with read-only settings. It is off unless the user configures it.
