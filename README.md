# jbr-orchestrator

A multi-agent orchestration setup, written once in `setup/` and compiled by
[`@jbr589/magcc`](https://www.npmjs.com/package/@jbr589/magcc) 0.2.0 for Claude Code, opencode and
pi.

Everything in this repository is in English. This is a mirror repository: contributions are
reviewed and ported by hand.

## Why

Most "agent setups" are a folder of prompts tied to one tool. This one is a worked example of the
opposite: seven role-typed agents, eight commands, five always-loaded guardrails, a handful of
guard hooks and a session registry, defined in one neutral source and compiled to each target,
with the losses of each target stated instead of hidden. It shows that `magcc` can produce a real
orchestrator, not only a toy.

## Fork it

A setup is personal; this one is the author's own setup, rewritten to be generic. Do not expect it
to fit your way of working as it is. Fork it, rename the agents, change the tiers, rewrite the
guardrails and the hooks, and point `setup/model-policy.toml` at the models you actually use. The
model ids in that file were recorded on 2026-12-06 and will age: check them against what your
harness exposes. The opencode output is compiled on `github-copilot` ids and the pi output on
`deepseek` ids (see Requirements): change the ids of those tiers if you use other models.

## What is inside

| Part | Content |
|---|---|
| Agents (7) | `architect`, `planner` (tier deep); `engineer`, `reviewer`, `test` (tier standard); `scout`, `editor` (tier fast) |
| Commands (8) | `/plan-action` (write a two-file plan), `/plan-run` (execute a plan level by level), `/epic-run` (execute an epic: one `/plan-run` per plan, in dependency order), `/idea` (capture a raw idea), `/ask-can-close` (can this session be closed without losing anything?), `/pipeline-run` (run a compiled pipeline step by step), `/sessions` (launch, follow and close plan sessions from an orchestrator session), `/handover` (hand the orchestrator role over to the next session) |
| Guardrails (5) | explicit delegation cap, explicit git target, Node hook bodies, zero drift, sub-agent budget |
| Hooks (9) | `agent-budget-guard`, the `plan-gate` chain (`plan-gate`, `plan-prompt-detect`, `plan-skill-detect`), `workspace-guard`; the session registry hooks `session-start`, `session-end`, `artifacts-detect` (see Session registry); `report-detect`, which records the reports a launched session sends to the orchestrator (see Running an orchestrator session) |
| Pipeline (1) | `plan-pipeline` (`setup/pipeline/plan-pipeline.toml`): capture an idea, triage it, write a plan if it is ripe (see Pipelines) |
| Scripts | `scripts/plan-graph.mjs`: validates a plan's phase graph and prints it by level; `scripts/epic-graph.mjs`: validates an epic's plan graph, its summary table and the plan-to-epic links; `scripts/token-usage.mjs`: measures the context size of sub-agent calls (see Measuring the sub-agent budget); `scripts/sessions.mjs`: lists the session registry and drives orchestrated sessions (`launch`, `status`, `orchestrator`, `verdict`, `close`), with its pure core and harness adapter under `scripts/lib/` (see Session registry and Running an orchestrator session). No dependency. |
| Docs | `docs/plan-format.md`: the format of a plan; `docs/epic-format.md`: the format of an epic; `docs/session-registry.md`: the format of the session registry |
| Model policy | `setup/model-policy.toml`: the only file that names real models |

## Requirements

Node 24 or later. The compiler is a pinned dev dependency (`@jbr589/magcc` 0.2.0); nothing else
is installed. jbr-orchestrator 0.4.0 compiles with `@jbr589/magcc` 0.2.0.

To actually use the compiled outputs you also need accounts for the providers they are wired to:
opencode is compiled against the `github-copilot` provider (the ids of `[tiers.github-copilot]`
in `setup/model-policy.toml`), so it needs a GitHub Copilot account, or you change that tier's
ids; pi is wired to `deepseek` (see the pi section). The policy's `default_provider` is not what
selects the opencode or pi provider: the compiler fixes those two per target, and
`default_provider` only drives the default reasoning effort.

## Quick start

```sh
git clone https://github.com/jbr589/jbr-orchestrator.git
cd jbr-orchestrator
npm ci
npx magcc build
npx magcc check
```

`build` regenerates the outputs from `setup/`; `check` regenerates them in memory and fails if
they differ from what is committed (zero drift). `npm run check` runs `magcc check` followed by
the Node test runner.

Then open the project in one of the three harnesses and start with a command, for example
`/plan-action add rate limiting to the export endpoint`, followed by `/plan-run` on the plan it
wrote.

## Layout

```text
setup/                 the source: edit this
  agents/              one file per agent (tier, capabilities, access, instructions)
  commands/            one file per command
  hooks/               hook descriptors (*.toml) and their Node bodies (impl/)
  pipeline/            one file per pipeline (graph, state, conditions)
  memory/guardrails/   the always-loaded rules
  model-policy.toml    tier -> model per provider
scripts/plan-graph.mjs plan graph validator
scripts/epic-graph.mjs epic graph and summary table validator
scripts/token-usage.mjs sub-agent context measure
scripts/sessions.mjs   session registry reader and orchestrated sessions tool
scripts/lib/           its pure core (sessions-core.mjs) and harness adapters (harness/)
docs/plan-format.md    plan format
docs/epic-format.md    epic format
docs/session-registry.md
                       session registry format
.claude/  .opencode/  .pi/  pipelines/  AGENTS.md  CLAUDE.md  .gitattributes
                       generated outputs: never edit by hand, regenerate with `npx magcc build`
```

Edit `setup/`, run `npx magcc build`, commit both. Editing a generated file by hand is caught by
`npx magcc check`.

## What each target loses

Taken from the `WARN` lines printed by `npx magcc build` on this setup, and from the
`targets` line of each hook descriptor. A "no" is a real loss on that target.

| Feature | Claude Code | opencode | pi | Evidence |
|---|---|---|---|---|
| The five guard hooks | yes | no | no | `targets = ["claude-code"]` in each of the five descriptors. The build prints no WARN for this loss: it comes from the descriptors, not from a compiler limit. |
| Session registry hooks | yes | no | start and end only | `targets = ["claude-code", "pi"]` for `session-start` and `session-end`, `["claude-code"]` for `artifacts-detect`: pi entries have no artifacts, opencode writes no entry (it has no end-of-session event). No WARN: the losses come from the descriptors. On pi the hook bodies are proved by the tests only; the emitted pi extensions are not exercised. |
| Report events (`report-detect`) | yes | no | no | `targets = ["claude-code"]`: the hook recognises a message to another session by the shape of the tool input, which is specific to that target. No WARN: the loss comes from the descriptor. |
| Per-agent path scope (`planner` writes only `docs/plans/**`, `test` writes only `test/**`) | no | yes | no | WARN: "narrow path scope ... has no per-agent equivalent" for `planner` and `test` on Claude Code and on pi. opencode emits `permission` blocks in `.opencode/agent/planner.md` and `test.md`. |
| Reasoning effort on agents | yes | no | yes | WARN: opencode "cannot express effort" for `architect`, `engineer`, `planner`, `reviewer`, `test`. |
| Reasoning effort on commands | yes | no | no | WARN: opencode for `plan-action`, `plan-run`, `epic-run`, `ask-can-close`, `pipeline-run`, `sessions` and `handover`; pi "carries tier/effort with no equivalent in a prompt template". |
| Model tier on commands | yes | yes | no | WARN on pi for `idea`, `plan-action`, `plan-run`, `epic-run`, `ask-can-close`, `pipeline-run`, `sessions`, `handover` (a pi command is a plain prompt template). |
| Tool allowlist on `/idea` (read and write only), `/ask-can-close` and `/sessions` (read and shell only), `/handover` (read, write and shell) | yes | no | no | WARN: opencode "cannot express capabilities" for `idea`, `ask-can-close`, `sessions` and `handover`; pi WARN for all four. |
| Tier `deep` as a distinct model | yes | no | no | WARN: `deep` unavailable for `github-copilot` (opencode, three entities) and for `deepseek` (pi, `architect` and `planner`): both fall back to `standard`. |
| Default value of the `mode` argument of `/plan-run`, `/epic-run` and `/pipeline-run` (`exec`) | no | no | yes | WARN: "default `exec` without positional equivalent", printed twice for each of the three commands. The emitted Claude Code and opencode commands read `$2`; the pi prompt reads `${2:-exec}`. On the first two the default is only stated in prose (`Mode: $2 (exec if omitted…)`); pass the mode explicitly to be safe. |
| Read-only tool allowlist on `reviewer` and `scout` (read, search, shell) | yes | partial | yes | No write or edit tools; the shell is kept for observation, so read-only is not absolute. Claude Code emits `tools: Read, Grep, Glob, Bash` and pi `tools: read, grep, find, bash`. opencode emits `permission: write: deny, edit: deny` but WARN: opencode "cannot express capabilities" for `reviewer` and `scout`, so the rest of the allowlist is not enforced there. |

What every target keeps: the seven agents with their instructions and tiers (see the table for `deep`), the eight commands,
and the five guardrails (loaded through `CLAUDE.md`, `AGENTS.md` and `.pi/APPEND_SYSTEM.md`).

What the table means in practice:

- **`test` can write outside `test/**` on Claude Code and pi.** The per-agent path scope is
  dropped there (see the table), so the agent keeps the write and edit tools of a normal agent;
  only its instructions keep it under `test/**`. On opencode the scope is enforced by `permission`
  blocks.
- **Without the hooks, the discipline rests on the text.** On opencode and pi, the plan-gate,
  the budget warning and the git guard are absent; the commands and guardrails say the same
  things, but nothing enforces them.

## Status per target

| Target | Status |
|---|---|
| Claude Code | the author's primary harness; compiled and checked by the tests and the zero-drift check |
| opencode | compiled and checked by the tests and the zero-drift check |
| pi | compiled and checked by the tests and the zero-drift check; exercised only through a manual test bench; not used day to day as a primary harness |

## pi

Two different questions, kept apart:

- **What this setup emits for pi.** `.pi/agents/`, `.pi/prompts/`, `.pi/APPEND_SYSTEM.md` and
  extensions: `.pi/extensions/magcc-subagents/`, and `.pi/extensions/session-start/` and
  `.pi/extensions/session-end/`, which run the two session registry hooks (their bodies are in
  `.pi/magcc-hooks/`). The five guard hooks and `artifacts-detect` are limited to Claude Code
  (see the matrix), so they are not emitted for pi. No `.pi/settings.json` is emitted either: it
  only exists when an `emit-options.toml` asks for extension packages, and this repository has
  none.
- **What the pi target does in general.** The compiler renders a hook for pi when a setup
  declares it for that target; this setup does so for the two session registry hooks only.

To use the pi output:

- the `pi` binary must be in your `PATH`: the extension starts sub-agents with `pi -p`;
- the extension has the provider fixed in its source: `PROVIDER = "deepseek"`. You need that
  provider authenticated in pi, and the model ids come from `[tiers.deepseek]` in
  `setup/model-policy.toml`;
- the extension is already in the repository: there is nothing else to install and no companion
  package. It imports `typebox` and `@earendil-works/pi-coding-agent`, which the pi host
  provides.

## The plan gate

On Claude Code, the `plan-gate` hook blocks any Write or Edit tool call on `docs/plans/plan-*.md` (a
shell redirection is not covered) unless `/plan-action` or `/plan-run` was invoked in the last 30
minutes. The invocation is recorded as a marker file by `plan-prompt-detect` (when you type the
command) or `plan-skill-detect` (when an agent calls it). Both detectors also arm the marker for
`/epic-run` (see Epics), so the plans written while an epic runs go through. The gate is
fail-closed: a missing marker, an expired one or an internal error all block, and so does an empty
or unreadable hook input.

**Escape hatch**, if you explicitly want to bypass it (a small edit of an existing plan, a plan
run longer than 30 minutes): create the marker file yourself, then retry the write. Its path is

```text
<tmpdir>/.plan-ack-<session key>
```

where `<tmpdir>` is the temporary folder as Node's `os.tmpdir()` reports it (on POSIX the first
set of `TMPDIR`, `TMP`, `TEMP`, else `/tmp`; on Windows `TEMP` or `TMP`) and `<session key>` is the harness session id, with any
character outside `A-Za-z0-9_-` replaced by `_` (the parent process id when there is no session
id). You do not have to compute it: the message printed by the block contains the exact path and
the command to create it. The file is only checked by its modification time, so `touch` on that
path (or `Set-Content -Path "<path>" -Value ''` in PowerShell) is enough.

## Epics

An epic chains existing plans: one file, `docs/epics/epic-<slug>.md`, lists the plans as nodes
with their dependencies, plus a summary table that mirrors the status of each plan. Each plan
names its epic in an `epic:` field of its frontmatter. The format is in `docs/epic-format.md`.

```sh
node scripts/epic-graph.mjs docs/epics/epic-<slug>.md   # graph by level, or the problems found
node scripts/epic-graph.mjs --json docs/epics/epic-<slug>.md
node scripts/epic-graph.mjs --check                     # every epic, and the plans that name one
```

The checker reports unknown dependencies, cycles, a graph that does not converge to a single plan,
missing plans, a plan that does not name its epic back, and summary table rows that are missing,
duplicated, orphaned or out of step with their plan. Plans are resolved relative to the epic file,
never to the current directory. Exit codes: 0 valid, 1 invalid, 2 usage error or unreadable file.

`/epic-run` validates the epic, then runs one `/plan-run` per remaining plan, one after the other
and level by level, asking for confirmation before each level. After each plan it edits the
`Status` and `Date` cells of the summary table with a plain edit and requires `--check` to pass.
There is no writer for the table in this version.

## Session registry

On Claude Code (and partly on pi), three hooks keep a registry of sessions: one JSON file per
session in `MAGCC_SESSIONS_DIR`, or `.magcc/sessions` in your home folder. `session-start` opens
the entry, `session-end` closes it, and `artifacts-detect` records what the session produced:
ideas, plans, merge or pull requests (only when the command's output shows their URL),
worktrees and branches. The hooks never block a session. The format is in
`docs/session-registry.md`.

```sh
node scripts/sessions.mjs list           # one line per session
node scripts/sessions.mjs list --json    # the same, as JSON
node scripts/sessions.mjs list --dir <folder>
```

`list` only reads. Its `alive` value comes, on Claude Code, from the harness's own list of running
sessions, joined to the registry entries by session id; with no adapter for the harness, or when
its list cannot be read, it falls back on the process id recorded in the entry. That process is
the parent of the hook, not necessarily the harness, so on a harness that starts hooks through a
throwaway shell an open session then shows as `unknown`, not `alive`.

`/ask-can-close` answers the question "can I close this session?" from git, the forge and the
harness's own list of running sub-agents; it does not read the registry.

## Running an orchestrator session

One session can drive others: it launches a plan session in the background, follows it, receives
its reports and closes it once nothing would be lost. The tool is `scripts/sessions.mjs`; its
journal and its closing guard are described in `docs/session-registry.md`.

**Requirements.** Claude Code for `launch` and `close` (the only harness adapter; opencode and pi
are not supported yet, an adapter may come later). `list`, `status` and `verdict` work whatever the
harness. The repository of the launched session must carry the commands of jbr-orchestrator,
`/ask-can-close` included: they are emitted by `npx magcc build`. The plan the session works on
must be a `.agent.md` file inside its worktree.

1. **Start the orchestrator session and name it** (for Claude Code, `claude -n <name>`). Set its
   address, which every launched session reads again when it writes a report:

   ```sh
   node <tool>/scripts/sessions.mjs orchestrator --set --name <name>
   ```

   Run it again at every rename. It refuses a name that two open sessions carry.

2. **Prepare a linked git worktree and the plan** for the session to launch (`git worktree add`;
   the main worktree is refused), and write the prompt in a file.

3. **Launch.** The first call only checks and prints; nothing is written:

   ```sh
   node <tool>/scripts/sessions.mjs launch --name <name> --plan <plan>.agent.md \
     --worktree <worktree> --tier standard --prompt-file <prompt file>
   ```

   Read the printed command, then run the same call with `--confirm`: the session starts in the
   background and a `launched` line is appended to the journal. The go to launch is yours, given in
   the orchestrator session. `/sessions` does these steps for you and waits for that go.

   *Interactive variant (not supported by the tool).* You can instead run the printed command
   without its background option, in a new terminal tab. That session can send reports, but the tool
   neither tracks it as managed nor can it give a verdict or close it: you close it yourself.

4. **Reports.** The tool appends a fixed suffix to the prompt: the session rereads the
   orchestrator address each time it writes, sends its report as a message to that session with
   the messaging tool of its harness, and does not close itself. On Claude Code, the
   `report-detect` hook recognizes the message and appends a `report` event (session, destination,
   first line scrubbed) to the journal. Without inter-session messages (opencode, pi), the
   orchestrator reads the session's artifacts and the status of its plan instead.

5. **Follow.** `status` prints the orchestrator address, each launched session with its state and
   artifacts, and the live sessions the journal does not know (`unmanaged`, never closable).
   `list` shows the registry entries.

6. **End of plan.** In the plan session, run `/ask-can-close`, then record its verdict:

   ```sh
   node <tool>/scripts/sessions.mjs verdict --name <name> --closable   # or --remaining
   ```

   The orchestrator never records it in its place.

7. **Close.** Ask the guard first, which writes and stops nothing, then close:

   ```sh
   node <tool>/scripts/sessions.mjs close <name> --check
   node <tool>/scripts/sessions.mjs close <name>
   ```

   The guard collects its facts at that moment and fails closed: unfinished plan, open merge
   request, dirty worktree, unpushed commits, missing or stale verdict, or any unreadable fact is a
   refusal that names its reason. Closing stops the session and keeps its conversation; nothing is
   deleted.

8. **Hand over.** `/handover <next name>` collects verified facts (sessions, journal, merge
   requests, plan statuses) and writes `.magcc/handover-<date>.md`, with a suffix `-2`, `-3` if
   the day already has one. It prints the sentence that starts the next session and closes and
   launches nothing. Start the next session under a name **distinct from the outgoing one's**, or
   close the outgoing one first, then run `orchestrator --set --name <that name>`: the tool refuses
   an ambiguous name.

### What works where

| Piece | Claude Code | opencode | pi |
|---|---|---|---|
| `launch`, `close` | yes | no (adapter to come) | no (adapter to come) |
| `orchestrator --set` | yes | no | no |
| `list`, `verdict`, `orchestrator` (read) | yes | yes (no registry entries) | yes (entries without artifacts) |
| `report-detect` (report events) | yes | no | no |
| `/sessions`, `/handover`, `/ask-can-close` | yes | commands only, launch and close need Claude Code | commands only, launch and close need Claude Code |

The forge adapters (`gh`, `glab`, and `none` for a local remote) are tested with fake binaries,
not against a live forge.

## Pipelines

A pipeline is a graph of steps (commands or agents, branches on a small persisted state, bounded
loops) written in `setup/pipeline/<id>.toml` and compiled by `npx magcc build` into
`pipelines/<id>.json` and `pipelines/<id>.sh`. This setup ships one, `plan-pipeline`: capture an
idea with `/idea`, triage it, and if it is ripe write a plan with `/plan-action` through the
`planner` agent.

```sh
npx magcc pipeline-run --json plan-pipeline    # validate the graph and print it
```

`/pipeline-run plan-pipeline` runs it inside the harness, one step at a time; the run state is
kept in `.magcc/pipeline-<id>.state`, which is not committed. The generated `pipelines/<id>.sh`
only documents and sequences the steps (its dispatch is a placeholder): `/pipeline-run` is the
runtime.

## Measuring the sub-agent budget

The `subagent-budget` guardrail is about context size: a sub-agent call that drags a large context
costs more and caches worse. `scripts/token-usage.mjs` measures it from the harness's session
transcripts and keeps nothing but counts and shares. The metric is the share of sub-agent
calls whose context (input, cache-written and cache-read tokens) reaches 400k tokens; the
orchestrator's own calls are not counted. Windows are UTC days and half-open: `--since` is
counted, `--until` is not.

```sh
node scripts/token-usage.mjs --project <project folder> --since <YYYY-MM-DD> --until <YYYY-MM-DD> --json
```

`--project` is the folder of one project under the transcripts root (`--root`, default
`~/.claude/projects`); it has no default. Those folders are named after the project path and usually
start with a dash: both `--project -<folder>` and `--project=-<folder>` work. The JSON output holds
`params`, `coverage` (what was read and dropped) and `t1` (the number of sub-agent calls, the calls
at 400k or more, their share, and four context bands). No price and no cost are computed.

On the author's own setup, 13.83% of sub-agent calls (2,948 of 21,322) reached 400k tokens of
context over a 14-day window; over a 7-day window after the `subagent-budget` rules were adopted,
the share was 0.32% (27 of 8,439). Both figures are reproduced by `scripts/token-usage.mjs`.

## Development history

This setup was written in a private repository starting in December 2026, as a generic rewrite of
the author's own setup. This public repository is a mirror rebuilt by a release tool at each
version, so its history starts at the first public release; the changelog lists what changed from
one release to the next.

## Contributing

This is a mirror repository: contributions are reviewed and ported by hand. Open an issue to
discuss a change; do not expect a pull request to be merged as is.

## License

Apache-2.0. See `LICENSE`.
