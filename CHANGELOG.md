# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
