<!-- Generated from setup/memory/guardrails/ — do not edit by hand. -->

## Explicit delegation cap

> severity: important · applies_to: **

A sub-agent **multiplies** cost and latency: it rebuilds its context, re-explores, reports, and
the caller reads that report. Delegate only work that is truly **independent and parallelizable**
(a wide multi-file investigation, disjoint tracks), not what you would do yourself in a few tool
calls, and never to **verify your own work**.

Prefer **one** well-briefed sub-agent over several poorly briefed ones, and never redo a
sub-agent's work once it has reported. Sub-agents of one independent batch are launched **in
parallel**, in a single message.

## Explicit git target on every write

> severity: important · applies_to: **

The working directory inherited from a previous call is **not a target**. Every command that
writes to a repository names its target explicitly: `git -C <absolute-path> ...`, or
`cd <absolute-path> && ...` inside the same call. A relative path (`-C .`, `cd ..`) does not
count, and neither does a `cd` followed by `;`, `||` or a new line. A script that runs git
internally follows the same rule.

Every command that writes to a code forge (`glab`, `gh`: merge, create, close, release, a
mutating `api` call) names the repository too: `-R <host>/<group>/<project>` or `--repo`.

When the workspace guard is configured with a worktree root, create worktrees only under that
root, with a path written in clear (absolute, `~/...` or `$HOME/...`), never under
the harness's own .claude/worktrees folder, in a temporary directory or with a relative path.

Never force-push, and never commit or push directly to the main branch: work on a branch (a
separate worktree is a good way to keep branches isolated) and integrate through a review.

## Hook bodies are Node modules

> severity: critical · applies_to: setup/hooks/**

The canonical body of a hook is a **Node (`.mjs`) module**, never a shell script. Node is
guaranteed to be present (the target harnesses depend on it), it is cross-platform and has no
external dependency (no `jq`, no GNU coreutils). A shell body would degrade into a silent
fail-open on a native Windows target, the worst case for a safeguard.

Keep one canonical logic, with a pure evaluate function that takes its inputs as arguments
so it can be tested without a harness, and a thin wrapper per target.

## Zero drift between source and generated outputs

> severity: critical · applies_to: setup/**, scripts/**

The parity check must stay at **zero drift**: every regenerated output is byte-for-byte identical
to the output already committed. A change in `setup/` propagates **only** through the build,
never by editing a generated file by hand.

If the check fails, the fix is in the source (or in the compiler version pinned by the project),
not in the diverging output file.

## Sub-agent budget: tier, phase size, waiting

> severity: important · applies_to: **

The cost of a fleet of agents comes mostly from **who** runs at which tier, from the **size of the
context** an agent drags along, and from the **waiting** during which the cache expires. Four rules.

**(a) No explicit `model` on an agent call.** An explicit `model` overrides the agent's own
frontmatter and runs it outside its declared tier. Never set it, unless the prompt of the call
carries a written justification in the exact form `model-justified: <reason>`. Prefer a typed
agent whose frontmatter carries the wanted tier. Never name a concrete model in a prompt: the tier
is said by the agent, never by the model.

**(b) Phase size.** A **fresh agent per phase**, with a compact handoff (result, files, commit
SHA, open points, not the journal of the previous phase). Do not chain contract, judging and
implementation in one agent. Aim for **at most 200k of context per phase**; beyond that, split the
phase. **Never resume an agent that has finished its phase**: resuming rewrites its whole context
into the cache, and a fresh agent with a compact handoff costs less.

**(c) Waiting.** No blocking call longer than **240 seconds** and no sleep loop. Run long builds
and end-to-end runs in the background and poll at steps of 240 seconds or less.

**(d) Orchestrator.** One **fresh session** per plan execution: the summary table and the starting
prompt are enough to resume. Do not actively probe agents; wait for the end-of-agent notification.
