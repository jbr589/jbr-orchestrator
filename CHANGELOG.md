# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
