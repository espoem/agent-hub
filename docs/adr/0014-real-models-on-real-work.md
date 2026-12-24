# Real models on real work

The golden scenarios of [ADR-0012](0012-unattended-runs-in-devvm.md) use a local stand-in for the models. They show that the hub keeps its promises, but not that a real agent gets real work done. `scripts/model-trial.ts` tests that.

## The trial

Three bugs that this repository once had are put back: a sync that wrote into the home directory (aff683f), a circuit breaker that lost its history together with a shutdown that never ended (f9c8620), and read-only roles that got write settings (acc24e0). The agent gets a description, not the tests and not the history. A real hub hands the work to the cheapest model of each account. Each CLI does each bug twice: once undisturbed, and once with its virtual machine killed after its first change to the code.

Afterwards the original tests judge every result in a separate virtual machine without keys. They also judge the code before and after the original fix, and have to fail and pass there.

## Results of 2026-12-23

On a Mac with 16 GB of memory, with virtual machines of 1 GiB, at most two at a time:

| CLI | Bugs fixed, undisturbed | Bugs fixed after a kill | Agent works again after | Lost conversation entries | Time of a run |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Claude Code | 3 of 3 | 3 of 3 | 7 to 9 s | 0 of 127 | 171 to 374 s |
| opencode | 3 of 3 | 3 of 3 | 8 to 11 s | 0 of 45 | 225 to 403 s |
| pi | 3 of 3 | 3 of 3 | 7 to 8 s | 0 of 109 | 150 to 559 s |

After every kill the run went on in the same session, and a file written 3 s before the kill was still there. The numbers of fixed bugs say something about the models, the other columns about the hub. Three small bugs per CLI are a sample, not a benchmark.

Antigravity and Copilot are not tested with a real model. Antigravity needs a Gemini API key with credit, and Copilot an account that names its model.

## What the trial and its measurements changed

- **Large repositories**: with 100,000 files the hub read every file for the snapshot and again at each checkpoint. It now starts from what git already knows about unchanged files. The snapshot went from 12.1 s to 0.9 s and a checkpoint from 20 s to 1.5 to 4.4 s.
- **Memory of node**: in a virtual machine of 1 GiB node limits itself to about 500 MB and gives up there. The kernel never ran out, so the run did not get more memory. Agents now start with a higher limit, and a run that needs more goes on with 2 GiB. The tests of this repository need 1.4 GiB.
- **A computer that sleeps**: the hub waits two minutes for a virtual machine that does not answer. It counted from the last success, so five minutes of sleep used up the time, and it gave up 9 s after waking although the agent was still at work. It now counts from the first failure. The same test then went on in the same attempt, and the original tests passed.

## Known limits

- **Dependencies are installed again in every run.** For this repository that took 2 to 3 minutes, limited by the internet connection.
- **The check after a run works on the user's computer**, in a sandbox and in the task's worktree. Without installed dependencies it always fails, and the hub then pays for a second run. The trial turns this repair off. [ADR-0015](0015-one-isolation-decided-by-the-hub.md) moved the check into the virtual machine.
- **A lost virtual machine and a lack of memory share one count of attempts.** One run of the trial needed all three.
- **Sleep was imitated.** The hub, the virtual machine, and their helpers were stopped for five minutes and then went on. The computer itself did not sleep.

The trial is not part of CI. It uses the accounts of the user and takes about an hour.
