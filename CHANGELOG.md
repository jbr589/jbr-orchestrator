# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-12-12

jbr-orchestrator 0.4.0 compiles with `@jbr589/magcc` 0.2.0.

### Added

- Orchestrated sessions in `scripts/sessions.mjs`: `launch` (checks everything, prints the command,
  and starts the session in the background with `--confirm`), `orchestrator [--set]` (the address
  the launched sessions report to), `verdict` (records the end-of-plan verdict), `status` (the
  snapshot, with state changes recorded), and `close [--check]`, behind a fail-closed guard: the
  session must be stopped, done or failed (not working, blocked or idle), its plan `done`, its
  worktrees clean, its branches pushed, no merge or pull request open, and its verdict recent and
  `closable`. Forges `gh`, `glab`, or
  `none` for a local remote.
- An append-only orchestration journal, `journal.jsonl`, next to the registry entries, with closed
  vocabularies for events, states, reasons and verdicts (see `docs/session-registry.md`).
- `scripts/lib/sessions-core.mjs` (the pure core) and `scripts/lib/harness/` (the `claude-code`
  adapter; opencode and pi are not supported yet: `launch` and `close` refuse them).
- The `report-detect` hook (Claude Code): appends a `report` event, with a scrubbed one-line
  summary, when a launched session sends a message to another session.
- `/sessions`: drives the tool from an orchestrator session. `/handover`: writes a verified
  handover file under `.magcc/` and prints the sentence that starts the next orchestrator session.
- README: "Running an orchestrator session".

### Fixed

- `sessions list`: `alive` now comes from the harness session list, joined by session id; the
  pid recorded by `session-start` belongs to a throwaway shell on Claude Code, so it alone never
  showed a live session. Without an adapter, `list` falls back to the pid of the entry, as before.
- `sessions list | head -1` no longer fails with `EPIPE`: the command ends quietly with exit 0.

## [0.3.0] - 2026-12-11

jbr-orchestrator 0.3.0 compiles with `@jbr589/magcc` 0.2.0.

### Added

- A session registry: the `session-start`, `session-end` and `artifacts-detect` hooks keep one
  JSON file per session (`MAGCC_SESSIONS_DIR`, or `.magcc/sessions` in the home folder) with its
  start, its end and what it produced (ideas, plans, merge or pull requests, worktrees, branches).
  Writes are atomic and the hooks never block. `session-start` and `session-end` are emitted for
  Claude Code and pi, `artifacts-detect` for Claude Code only; opencode gets none.
- `setup/hooks/impl/lib/sessions-registry.mjs`: the shared library of those hooks.
- `scripts/sessions.mjs list [--json] [--dir <folder>]`: a read-only reader of the registry, with
  a derived `ended`, `alive` (best effort) or `unknown` display. No dependency.
- `docs/session-registry.md`: the format of the registry.
- `/ask-can-close`: checks what the current session spawned (agents, worktrees, branches, merge
  or pull requests, plans, notes) and says whether it can be closed. Forge commands always name
  their repository, with `glab -R` or `gh -R`.
- `/pipeline-run` and the `plan-pipeline` pipeline (`setup/pipeline/plan-pipeline.toml`, compiled
  into `pipelines/`): capture an idea, triage it, write a plan if it is ripe, one step at a time,
  through `npx magcc pipeline-run`.

## [0.2.0] - 2026-12-11

### Added

- `/epic-run`: executes an epic, one `/plan-run` per remaining plan in dependency order, one after
  the other, with a confirmation before each level; it keeps the summary table of the epic in step
  with the plan statuses and requires `scripts/epic-graph.mjs --check` to pass.
- `scripts/epic-graph.mjs`: validates an epic (plan graph by level, `--json`, and `--check` over
  every epic and every plan that names one). It reports unknown dependencies, cycles, a graph that
  does not converge, missing plans, broken plan-to-epic links and summary table rows that are
  missing, duplicated, orphaned or out of step. No dependency.
- `docs/epic-format.md`: the format of an epic.
- `scripts/token-usage.mjs`: measures the context size of sub-agent calls from the harness's
  session transcripts (share of calls at 400k tokens or more, four bands, half-open UTC windows).
  No dependency, no price and no cost.

### Changed

- The `architect`, `engineer`, `planner` and `reviewer` agents carry more of their method: a
  Stop-and-Ask section, small batches and neutral sources for `engineer`; required reading, tiers in
  the plan, Stop-and-Ask, report and self-check sections and no rough plan for `planner`, which also
  points to `docs/epic-format.md`; a parity and determinism item and a report template for
  `reviewer`; one more hard boundary for `architect`. Their frontmatter is unchanged.
- `analyze` in `scripts/plan-graph.mjs` takes optional settings, used by `scripts/epic-graph.mjs`;
  its output for plans is unchanged.
- `docs/plan-format.md` documents the optional `epic:` field of a plan.
- The README describes the four commands, epics and how to measure the sub-agent budget, with
  the figures measured on the author's own setup.
- The emitted outputs are regenerated.
- The package version moves to 0.2.0; the pinned compiler, `@jbr589/magcc`, stays at 0.2.0.

## [0.1.3] - 2026-12-10

### Changed

- `plan-prompt-detect` and `plan-skill-detect` also arm the plan marker for `/epic-run`, in the
  plain and the namespaced form. This repository does not ship that command.
- The `plan-gate` block message also points, generically, to the command a setup uses to run an
  epic. The marker, its 30-minute window, the Write and Edit coverage and the fail-closed behavior
  are unchanged.
- The hooks emitted under `.claude/hooks/` are regenerated.
- The package version moves to 0.1.3; the pinned compiler, `@jbr589/magcc`, stays at 0.2.0.

## [0.1.2] - 2026-12-09

### Changed

- The pinned compiler, `@jbr589/magcc`, moves from 0.1.1 to 0.2.0.
- The generated files are unchanged.
- The package version moves to 0.1.2.

## [0.1.1] - 2026-12-06

### Added

- A "Development history" section in the README.

### Changed

- The pinned compiler, `@jbr589/magcc`, moves from 0.1.0 to 0.1.1.
- The generated pi extension (`.pi/extensions/magcc-subagents/index.ts`) is regenerated, with the
  header `Generated from @jbr589/magcc (emitter-pi)` and comments that no longer refer to the
  compiler's repository; its behavior is unchanged.
- The package version moves to 0.1.1.

## [0.1.0] - 2026-12-06

### Added

- Seven role-typed agents (architect, planner, engineer, reviewer, test, scout, editor) spread
  over the fast, standard and deep tiers.
- Three commands: `/plan-action`, `/plan-run` and `/idea`.
- Five always-loaded guardrails.
- Five hooks written once in Node: a sub-agent budget warning, a plan gate with its two
  detectors, and a small git guard.
- `scripts/plan-graph.mjs`, a dependency-free validator of a plan's phase graph, and
  `docs/plan-format.md`.
- A model policy for three providers.
- Generated outputs for Claude Code, opencode and pi, compiled by `@jbr589/magcc` 0.1.0, with a
  zero-drift check.
- A README with the loss matrix of each target and the status of each target.
