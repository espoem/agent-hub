# Supervised runs start in a sandbox that has just been tested

An agent CLI started by hand has all the rights of the user, and the hub learns nothing about its session. The hub should not stand between the user and an interactive terminal, so this needs its own small launcher. We decided on the commands `safe-<cli>`, which run the CLI in [cplt](https://github.com/navikt/cplt) or, when cplt fails, in srt.

## Decisions

- **Tested before every start**: the launcher tries to write outside the project, asks whether the key folder is readable, and opens a direct connection to a reserved address. That a sandbox is installed proves nothing. The connection uses port 443, because cplt refuses other ports even when its proxy can be bypassed.
- **No way around it**: when neither sandbox passes, the CLI does not start. There is no switch for that. The CLI can still be started directly under its own name.
- **Everything explicit**: the launcher states every limit on the command line and gives cplt an empty configuration file, so the configuration of the computer does not decide. What the user opens for all runs is in `~/.agent-hub/supervised.json`.
- **Session first**: the session id is chosen before the start and written to `~/.agent-hub/supervised-runs.jsonl` together with the CLI, folder, sandbox, and commit. The end adds the exit code. Antigravity accepts only its own ids, so the launcher first lets it create an empty session, which takes about 2.5 s and calls no model.
- **Settings are watched, not locked**: CLIs write to their own settings while they work, so a full lock would break them. The launcher compares hooks, skills, agents, and MCP settings before and after the run and lists the changes.
- **Not in the home folder**: a project that contains the home folder would open all of it, so the launcher refuses it.

## Consequences

- The start takes about 1.0 s longer with cplt and 0.44 s with srt (median of 20 starts on an Apple M1 Pro). Two starts of the sandbox take most of it.
- After `--continue`, or after a session is picked from a list, the launcher does not know the session id and writes `null`.
- srt cannot open a single local port. OpenCode and Antigravity need a server of their own, so under srt they reach every local port. Other CLIs reach none.
- Extensions and links that lead outside the folders of the CLI stay closed until `supervised.json` opens them.
- Tried on macOS only. On Linux the test decides as well, so a sandbox that does not hold does not start.
