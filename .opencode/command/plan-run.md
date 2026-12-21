---
description: "Execute a plan (.agent.md) level by level: validate the graph, dispatch the phases of each level to the agents named in the plan (in parallel when the harness allows it), check their criteria, update the summary table."
model: github-copilot/claude-sonnet-4.5
---
<!-- Generated from setup/commands/plan-run.md — do not edit by hand. -->

<!-- args: $1 = plan, $2 = mode -->

# /plan-run: execute a plan, one topological level at a time

Plan to execute: $1
Mode: $2 (`exec` if omitted; `dry-run` shows what would be dispatched and dispatches nothing)

You are the **orchestrator** of a plan's execution. This command is the comfortable path; the
starting prompt at the end of the `.agent.md` file stays the portable path (a bare session, any
harness) and is not replaced by it.

`<tool>` is the absolute path of the repository that carries `scripts/plan-graph.mjs` (the
orchestrator tool; the current folder in its own repository, and in a third-party repository
the clone named by the `node <tool>/scripts/sessions.mjs` commands of your launch prompt). The
scripts and the format reference are read from it, never from the repository that holds the
plan: the format reference is `<tool>/docs/plan-format.md`.

**One fresh session per plan.** The summary table and the starting prompt are enough to resume;
an orchestrator that piles up the context of several plans rereads all of it on every call.
Once agents are dispatched, **wait for their completion notification**; do not probe them.

## 1. Validate

Run `node <tool>/scripts/plan-graph.mjs --json $1`. It prints one JSON object:

```
{ ok, phases: [{ id, title, agent, tier, dependsOn, group }], levels, problems }
```

- If the exit code is not 0, or `ok` is false, **stop**: show `problems` and ask the user to fix
  the plan (or send it back to `/plan-action`). Never "repair" the graph by hand.
- `levels` lists the phases that can start together; a level only starts when all the previous
  ones are done.

In `dry-run` mode, print the levels with the agent and tier of each phase, then stop.

Otherwise, set `status: in-progress` in the frontmatter of both plan files before dispatching
anything (plan statuses: `draft`, `ready`, `in-progress`, `done`).

## 2. Execute level by level

For each level, in order:

1. Read the phase prompts of the level in the `.agent.md` file.
2. **Dispatch a fresh agent per phase**, the agent named in the plan, with a compact handoff:
   the phase prompt, the result of the previous levels (result, files, commit SHA, open points),
   not the journal of earlier phases. Never set an explicit `model` on the call: the tier comes
   from the agent.
3. When the level holds several phases, dispatch them **in parallel** in a single message if the
   harness supports it; otherwise run them one after the other. Phases of one level never share
   a working tree: give each its own worktree or branch if they write files.
4. When agents report, **verify the work yourself** (read the tree, run the phase's criteria);
   an agent's report is not proof. Do not resume an agent that has handed back.
5. Update the **summary table** of the human view: status `todo` to `in progress` to `done`, and
   the date when it becomes `done`.
6. **Confirm before the next level**: summarize the level in a few lines (results, anything
   unexpected) and ask the user whether to continue.

## 3. Questions to the user

Ask in **plain text**, in your message, with the recommended answer first. Do not rely on a
question tool: not every harness has one. Then stop and wait for the answer.

## 4. Close

When the last level is done and every criterion is verified, set `status: done` in the frontmatter
of both plan files and report: phases done, files touched, anything left open. Do not merge, tag
or publish anything without an explicit instruction.
