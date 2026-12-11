# Plan format

A plan is **two files** in `docs/plans/`, written by `/plan-action` (through the `planner`
agent) and executed by `/plan-run`. `scripts/plan-graph.mjs` validates the phase graph.

| File | Audience | Content |
|---|---|---|
| `plan-<slug>.md` | humans | goal, scope, phases in short, risks, definition of done, summary table |
| `plan-<slug>.agent.md` | agents | one self-sufficient prompt per phase, dependencies, starting prompt |

`<slug>` is a short kebab-case name. The two files describe the **same phases in the same order**.

## Statuses

- **Plan** (`status:` in the frontmatter of both files): `draft` (written, open questions
  remain) -> `ready` (questions answered, can run) -> `in-progress` (`/plan-run` started) ->
  `done` (every phase done and verified).
- **Phase** (summary table of the human view): `todo` -> `in progress` -> `done`. The date
  column is filled when the phase becomes `done`.

## Optional `epic:` field

A plan that belongs to an epic (a file of `docs/epics/` that chains several plans) carries
`epic: epic-<slug>` in the frontmatter of its **human view**. The field is optional and absent from
the templates below; `docs/epic-format.md` describes the epic, its summary table and the check
`node scripts/epic-graph.mjs --check`, which reads this field in both directions.

## Human view: template

```markdown
---
status: draft
created: YYYY-MM-DD
---

# <Title>

## Phase diagram
<paste the output of: node scripts/plan-graph.mjs docs/plans/plan-<slug>.agent.md>

## Goal
What changes and why, in a few lines. Size: small / medium / large.

## Scope
In scope. Out of scope.

## Phases
### Phase 1 - <title>
**Why this phase.** **Expected result** (checkable). **Depends on**: none.

## Summary table
| # | Phase | Agent (tier) | Parallel | Status | Date |
|---|---|---|---|---|---|
| 1 | <title> | engineer (standard) | - | todo | - |

## Open questions
Each one with a recommended answer. The planner never decides them silently.

## Risks
| Risk | Impact | Mitigation |
|---|---|---|

## Definition of done
- [ ] a checkable criterion per line
```

## Agent view: template

```markdown
---
status: draft
created: YYYY-MM-DD
human_view: plan-<slug>.md
---

# Plan (agent view) - <Title>

## Phase 1 - <title>
<!-- meta: parallel-group=none, depends-on=none -->
**Agent** : engineer (tier standard).
**Files**: the paths the phase may touch.
**Prompt**
> Self-sufficient instructions: context, what to produce, the commands to run.
**Success criterion**: what the orchestrator checks itself, not what the agent reports.
**Handoff**: what the next phase needs (result, files, commit SHA, open points).

## Starting prompt
> A prompt that lets a bare session execute the whole plan: read both files, run the graph
> check, go level by level, confirm before each next level.
```

## Rules the script enforces

1. **Heading**: `## Phase <N> - <title>` (the dash may also be an en dash or an em dash). The id
   is `phase-<N>`. Ids are unique. Headings inside code fences are ignored.
2. **Meta comment**, right under the heading: `<!-- meta: parallel-group=<g>, depends-on=<ids> -->`.
   - `depends-on` is required: `none`, or ids separated by commas (`phase-3,phase-4`).
   - `parallel-group` is `none` (or absent) or a name. Phases sharing a name run in parallel, so
     they must have **identical** `depends-on`.
   - A phase never depends on itself, on an unknown id, or on a cycle.
3. **Agent line**: `**Agent** : <role> (tier <t>)` with `<t>` one of `fast`, `standard`, `deep`,
   `inherit`. The role is the id of an agent defined in `setup/agents/`.
4. **Convergence**: the graph has **exactly one leaf**, a phase no other phase depends on. A plan
   whose branches never meet has no single final step to verify; add a last phase that depends on
   the open branches (a review, an integration, a closing check).
5. **Levels**: level 1 holds the phases without dependency; level N+1 holds those whose
   dependencies are all in levels <= N. A level starts when the previous one is done.

Exit codes: 0 valid, 1 invalid (problems on stderr), 2 usage error or unreadable file.
`--json` prints `{ ok, phases, levels, problems }` and exits 0 whatever `ok` says; it is what
`/plan-run` reads.

## Closing checklist (for the planner)

- Both files exist, with the same phases in the same order.
- `node scripts/plan-graph.mjs` exits 0 and its diagram is pasted into the human view.
- Every phase names an agent and a tier, and has a criterion an orchestrator can verify.
- Open questions are listed with a recommended answer; the plan status is `draft`.
