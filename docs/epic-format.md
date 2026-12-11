# Epic format

An epic chains **existing plans** in a given order. It is one file in `docs/epics/`, executed by
`/epic-run` (one `/plan-run` per plan) and checked by `scripts/epic-graph.mjs`. An epic is not a
pipeline: it holds no agent, no tier and no phase, only plans, their dependencies and a summary
table. Plans keep their own format, see `docs/plan-format.md`.

| What | Where |
|---|---|
| the epic (one file, no agent view) | `docs/epics/epic-<slug>.md` |
| the plans it chains | `docs/plans/plan-<slug>.md` (human view) and `.agent.md` (agent view) |

`<slug>` is a short kebab-case name. A plan belongs to **at most one** epic.

## Statuses

- **Plan** (`status:` in the frontmatter): `draft`, `ready`, `in-progress`, `done`, as in
  `docs/plan-format.md`. `/plan-run` sets them.
- **Row of the summary table**: `todo`, `in progress`, `done`. It is the **mirror** of the status
  of the plan: `draft` and `ready` give `todo`, `in-progress` gives `in progress`, `done` gives
  `done`. The date column is filled when the row becomes `done`.
- **Epic** (`status:` in its own frontmatter): free for humans (`draft`, `ready`, `in-progress`,
  `done` is the usual cycle); the script does not read it.

## Template

```markdown
---
status: draft
created: YYYY-MM-DD
---

# Epic: <Title>

## Plans

### plan-<slug> - <title>
<!-- meta: parallel-group=none, depends-on=none -->
**Why this plan.** What it brings to the epic.
**Gate.** A checkable condition to move on to the plans that depend on it.

### plan-<other-slug> - <title>
<!-- meta: parallel-group=none, depends-on=plan-<slug> -->
**Why this plan.** **Gate.**

## Summary table

| # | Plan | Status | Date |
|---|---|---|---|
| 1 | plan-<slug> | todo | - |
| 2 | plan-<other-slug> | todo | - |
```

The plan itself carries one more line in the frontmatter of its **human view**:

```markdown
---
status: ready
created: YYYY-MM-DD
epic: epic-<slug>
---
```

## Nodes and markers

- **Node**: a heading of level 2 to 4, `plan-<slug> - <title>` (the dash may also be an en dash or
  an em dash). The id is the plan slug, `plan-<slug>`, so the plan file is `docs/plans/<id>.md`.
  Ids are unique. Headings inside code fences are ignored.
- **Marker** under the heading: `<!-- meta: parallel-group=<g>, depends-on=<ids> -->`, the same
  grammar as the phases of a plan. `depends-on` is required (`none` or ids separated by commas);
  `parallel-group` is `none`, absent or a name.
- **Levels**: level 1 holds the nodes without dependency; level N+1 holds those whose
  dependencies are all in levels <= N. Nodes of one parallel group share one level and must have
  **identical** `depends-on`.
- **Convergence**: exactly one leaf, a node no other node depends on.

## Summary table

A `## Summary table` heading and a table with exactly the columns `#`, `Plan`, `Status`, `Date`:
one row per node, no more, no fewer, none twice. The table is **filled by hand** (or by the
orchestrator, which edits only the `Status` and `Date` cells) and **verified by the script**: a
row whose status differs from the mirror of its plan is a problem. A plan whose status is outside
`draft|ready|in-progress|done` only raises a warning on stderr, and its row is not checked.

## Reciprocity, in both directions

- **Epic to plan**: every node has its plan file, and that plan carries `epic: <slug of the
  epic>`, the epic file name without `.md`. A missing field or another epic is a problem.
- **Plan to epic** (`--check` only): every `docs/plans/plan-*.md` (agent views excluded) that has
  an `epic:` field must use the form `epic-<kebab>`, name an epic that exists and that lists the
  plan as a node.

Plans are looked up **relative to the epic file** (`<folder of the epic>/../plans/<id>.md`), never
relative to the working directory: the same epic gives the same verdict from any folder.

## Rules the script enforces

`node scripts/epic-graph.mjs [--json] docs/epics/epic-<slug>.md`

1. The graph rules above, with the same checks as `scripts/plan-graph.mjs` minus the Agent line:
   no node, duplicate id, missing marker or `depends-on`, unknown dependency, self-dependency,
   cycle, inconsistent parallel group, not exactly one leaf.
2. Every plan exists and carries the right `epic:` field.
3. The summary table exists, has the exact columns, and mirrors the plans, row by row.

Default mode prints the diagram by level on stdout when the epic is valid; otherwise it prints one
`problem: ...` line per problem on stderr and nothing on stdout. `--json` prints
`{ ok, nodes, levels, problems, progress }` and exits 0 whatever `ok` says; it is what `/epic-run`
reads. Each node is `{ id, title, dependsOn, group, plan: { exists, status, epic } }`, `levels` is
empty unless `ok`, and `progress` is `{ total, done, inProgress }` counted on the table rows, or
`null` when the table is not recognized. Warnings go to stderr in every mode.

`node scripts/epic-graph.mjs --check [--root <dir>]` checks every `docs/epics/epic-*.md` of the
root (the working directory by default) and the plan-to-epic reciprocity of `docs/plans/`. A root
without `docs/epics` is valid. It prints `check: OK - ...` on stdout, or the problems on stderr.

Exit codes: 0 valid, 1 invalid, 2 usage error or unreadable file. There is no `--fix`: the script
only reads.

## Limits of this version

- No writer: the summary table is edited by hand or by `/epic-run`, then verified by `--check`.
- `/epic-run` runs the plans of an epic **one after the other**, even those of a parallel group:
  running two plans at once in one working tree would make them step on each other. The epic
  states and validates the parallelism; it does not execute it.
- No hook protects `docs/epics/`: keeping the table honest is up to the orchestrator and `--check`.

## Closing checklist (for the author)

- Every node has a plan in `docs/plans/`, with `epic: epic-<slug>` in its human view.
- `node scripts/epic-graph.mjs docs/epics/epic-<slug>.md` exits 0 and the table mirrors the plans.
- `node scripts/epic-graph.mjs --check` exits 0 on the whole repository.
- Every node has a gate an orchestrator can verify itself.
