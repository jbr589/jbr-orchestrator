---
description: "Create a structured action plan for a complex task: a human view (phases, risks, definition of done) and an agent view (one prompt per phase, a self-sufficient starting prompt). Validates the phase graph and pastes the diagram."
model: github-copilot/claude-sonnet-4.5
---
<!-- Generated from setup/commands/plan-action.md — do not edit by hand. -->

# /plan-action: an action plan for a complex task

Subject of the plan: $ARGUMENTS

**Recommended agent**: `planner` (tier deep). A wrong plan is expensive downstream: a bad scope or
an undetected trap is paid for in wrong or incomplete work.

## Mandatory reference

`<tool>` is the absolute path of the repository that carries `scripts/plan-graph.mjs` (the
orchestrator tool; the current folder in its own repository, and in a third-party repository
the clone named by the `node <tool>/scripts/sessions.mjs` commands of your launch prompt). The
scripts and the format reference are read from it, never from the repository that holds the plan.

Before writing anything, read **`<tool>/docs/plan-format.md`**. It is the single source for the two
file templates, the structure rules and the closing checklist. This command invokes it; it does
not duplicate it.

## Step 0: classify the work

- **Small**: no plan. Say so and propose doing the task directly, followed by a review pass.
- **Medium**: dispatch the planner with a short plan (few phases, short document).
- **Large**: full format.

## Steps

1. Dispatch the `planner` agent with the subject, the classification and the path of
   `<tool>/docs/plan-format.md`. It investigates the real code first, then writes the two files:
   - `docs/plans/plan-<slug>.md` (human view);
   - `docs/plans/plan-<slug>.agent.md` (agent view).
   `<slug>` is a short kebab-case name derived from the subject. Both files start with
   `status: draft`; the plan becomes `ready` once its open questions are answered.
2. Validate the phase graph by running:
   `node <tool>/scripts/plan-graph.mjs docs/plans/plan-<slug>.agent.md`
   The script prints a diagram of the phases by level. If it reports a problem (duplicate id,
   self-dependency, cycle, missing metadata, no phase), send it back to the planner to fix, then
   run it again.
3. Paste the diagram printed by the script into the human view, in the place the format reserves
   for it.
4. Report to the user: the two paths, the number of phases and levels, the open questions the
   planner listed (each with its recommended answer), and the next step: run the plan with
   `/plan-run docs/plans/plan-<slug>.agent.md`.

## Boundaries

- This command **writes plans only**: nothing outside `docs/plans/`. It never starts executing a
  phase.
- The planner never decides a human question silently: open questions stay open until the user
  answers.
