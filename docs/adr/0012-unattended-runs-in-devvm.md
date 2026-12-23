# Unattended runs work in a virtual machine of their own

An agent that nobody watches needs a stronger border than a sandbox on the user's computer. Each unattended run gets a small virtual machine made by [devvm](https://devvm.dev). The core from [ADR-0011](0011-execution-core.md) decides what happens; `src/core/execution/devvm.ts` does it.

## Decisions

- **Pinned tools**: `mise.toml` pins devvm and Lima. The hub starts exactly these and never another version from the `PATH`. Lima has to be 2.3.1, because devvm 0.2.1 cannot build an image layer with 2.2.1.
- **One image for all CLIs**: `config/devvm/` describes a layer with node and the five agent CLIs. mise installs them, and `mise.lock` holds their checksums. A project that pins its own tools does not change which agent runs.
- **Nothing is left to a default**: a request names every setting, and the hub passes every option to devvm. This matters: without `--ports none` devvm opens all ports of the virtual machine on the user's computer.
- **No work without network limits**: a start that was cut off can leave a virtual machine that runs unconfined. The hub sees this in devvm's list and starts it again before it does anything in it.
- **A home of its own**: `~/.agent-hub/vm` (or `AGENT_HUB_VM_HOME`) holds devvm's data, the virtual machines, and the saved sessions. The user's own devvm is not touched.
- **The host never runs what an agent wrote**: work leaves the virtual machine as git objects into `refs/agent-hub/runs/<run>`. The user's branches and working tree do not change. The checks run in a clean checkout inside the virtual machine.
- **Small and prepared**: a virtual machine starts with 1 GiB and compressed memory, and grows only after the kernel ran out. One stopped virtual machine waits for the next run, whichever CLI it uses. It takes disk space but no memory.
- **Interrupted commands**: a script notes each shell command while it runs. When an attempt was interrupted, the agent is told which command was running and has to check its result first. Nobody can guarantee that a command runs only once, so releases and similar steps do not belong in unattended runs.
- **After a crash of the hub** `--run-unattended <run>` goes on with the run. Virtual machines of finished runs are removed. One that stopped answering stays, because it may hold work. The name of each starts with a mark of the hub's database, so a hub never removes those of another hub.

## Consequences

- The first run builds the image, which takes a few minutes and downloads about 1 GB.
- Only the command `--run-unattended` uses this. The other entry points move to it in a later step.
- `scripts/execution-golden.ts` runs the scenarios in real virtual machines with a local stand-in for the models. It is not part of CI, because it needs a computer that can start virtual machines and takes several minutes.

## Rollback

Revert the change and delete `~/.agent-hub/vm`. Work that was saved stays in the refs of the user's repositories.
