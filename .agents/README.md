# Repository agent configuration

`.agents/` is the primary canonical directory in this repository for project agent policies, schemas, and skills. Root agent instructions live in [`../AGENTS.md`](../AGENTS.md).

## Directory conventions

- Keep repository-scoped agent policies, schemas, and skills under `.agents/`.
- Keep root agent instructions in `AGENTS.md`. Never create `CLAUDE.md` or `.claude/` in this repository.
- `docs/agents/` (`issue-tracker.md`, `triage-labels.md`, `domain.md`) is retained for compatibility with Matt Pocock engineering skills.
- Architecture Decision Records live in `docs/adr/`.
