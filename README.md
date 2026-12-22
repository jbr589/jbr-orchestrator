# jbr-orchestrator

A multi-agent orchestration setup, written once in `setup/` and compiled by
[`@jbr589/magcc`](https://www.npmjs.com/package/@jbr589/magcc) 0.4.2 for Claude Code, opencode and
pi.

Everything in this repository is in English. This is a mirror repository: contributions are
reviewed and ported by hand.

## Why

Most "agent setups" are a folder of prompts tied to one tool. This one is a worked example of the
opposite: seven role-typed agents, ten commands, five always-loaded guardrails, a handful of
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
| Commands (10) | `/plan-action` (write a two-file plan), `/plan-run` (execute a plan level by level), `/epic-run` (execute an epic: one `/plan-run` per plan, in dependency order), `/idea` (capture a raw idea), `/ask-can-close` (can this session be closed without losing anything?), `/pipeline-run` (run a compiled pipeline step by step), `/sessions` (launch, follow and close plan sessions from an orchestrator session), `/handover` (hand the orchestrator role over to the next session), `/overview` (show the state of the orchestrator on one page: its context size, its sessions, worktrees, plans and sessions to close), `/manager` (what needs attention across the repositories of a configured scope: worktrees, branches, open changes, live sessions; read only, it proposes and acts after your agreement) |
| Guardrails (5) | explicit delegation cap, explicit git target, Node hook bodies, zero drift, sub-agent budget |
| Hooks (13) | `agent-budget-guard`, the `plan-gate` chain (`plan-gate`, `plan-prompt-detect`, `plan-skill-detect`), `workspace-guard`; the session registry hooks `session-start`, `session-end`, `artifacts-detect` (see Session registry); `report-detect`, which records the reports a launched session sends to the orchestrator (see Running an orchestrator session); `question-asked` and `question-answered`, which record the questions a session asks its human; `tab-state-working` and `tab-state-done`, which mark the tmux window of a session as working or done |
| Pipeline (1) | `plan-pipeline` (`setup/pipeline/plan-pipeline.toml`): capture an idea, triage it, write a plan if it is ripe (see Pipelines) |
| Scripts | `scripts/plan-graph.mjs`: validates a plan's phase graph and prints it by level; `scripts/epic-graph.mjs`: validates an epic's plan graph, its summary table and the plan-to-epic links; `scripts/token-usage.mjs`: measures the context size of sub-agent calls (see Measuring the sub-agent budget); `scripts/sessions.mjs`: lists the session registry and drives orchestrated sessions (`launch`, `propose`, `withdraw`, `status`, `orchestrator`, `verdict`, `assign`, `report`, `reply`, `write`, `deliver`, `questions`, `open`, `view`, `resume`, `attach`, `close`, `close-batch`, `forced-closures`, `fix`, `close-and-clean`, `close-after-merge`), with its pure core and harness adapter under `scripts/lib/` (see Session registry and Running an orchestrator session); `scripts/thread.mjs`: the command line of the thread the sessions write to and read from; `scripts/forge-watch.mjs`: the forge watcher; `scripts/monitor.mjs`: the monitor that wakes the orchestrator; `scripts/overview.mjs`: the one-page state behind `/overview`; `scripts/manager.mjs`: the read-only fleet manager behind `/manager` (see Fleet manager); `scripts/task-cost.mjs`: what one session cost, with its price table `scripts/task-cost-prices.json` (these four are described in Economical orchestrator). No dependency. |
| Docs | `docs/getting-started.md`: from a clean workstation to a first orchestrated session; `docs/plan-format.md`: the format of a plan; `docs/epic-format.md`: the format of an epic; `docs/session-registry.md`: the format of the session registry; `docs/configuration.md`: the keys of `sessions.json`; `docs/thread.md`: the format of the thread; `docs/workspace-guard.md`: the rules, configuration and limits of the workspace guard; `docs/manager.md`: the configuration, report and findings of the fleet manager |
| Model policy | `setup/model-policy.toml`: the only file that names real models |

## Requirements

Node 24 or later. The compiler is a pinned dev dependency (`@jbr589/magcc` 0.4.2); nothing else
is installed. jbr-orchestrator 0.10.1 compiles with `@jbr589/magcc` 0.4.2.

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
npm exec --no -- magcc build
npm exec --no -- magcc check
```

`build` regenerates the outputs from `setup/`; `check` regenerates them in memory and fails if
they differ from what is committed (zero drift). `npm run check` runs `magcc check` followed by
the Node test runner.

Review `.claude/` and `.pi/` before trusting the project in a harness: their hooks and extensions
run code. Then open the project in one of the three harnesses and start with a command, for example
`/plan-action add rate limiting to the export endpoint`, followed by `/plan-run` on the plan it
wrote.

To set up a new workstation end to end (configuration, forge client, forge watcher, a first orchestrated
session), follow [docs/getting-started.md](docs/getting-started.md).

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
scripts/thread.mjs     command line of the thread (whoami, say, signal, read, wait)
scripts/forge-watch.mjs forge watcher (serve, subscribe, approve, arm, wait, list, remove, unit)
scripts/monitor.mjs    background monitor that wakes the orchestrator
scripts/overview.mjs   one-page state of the orchestrator (/overview)
scripts/manager.mjs    read-only fleet manager (/manager); its cores are manager-core.mjs and
                       manager-collect.mjs under scripts/lib/
scripts/task-cost.mjs  cost of one session; scripts/task-cost-prices.json is its price table
scripts/lib/           the cores of these tools (sessions, forge watcher, monitor, overview, task
                       cost, thread, configuration), the state folder (state-dir.mjs), forge adapters
                       (forge/), harness adapters (harness/, with the shared transcript reader), the
                       tmux runner (runner/) and the terminal opener (terminal/)
docs/getting-started.md
                       from a clean workstation to a first orchestrated session
docs/plan-format.md    plan format
docs/epic-format.md    epic format
docs/session-registry.md
                       session registry format
docs/configuration.md  keys of sessions.json
docs/thread.md         thread format
docs/workspace-guard.md
                       workspace guard rules, configuration and limits
docs/manager.md        fleet manager configuration, report and findings
.claude/  .opencode/  .pi/  pipelines/  AGENTS.md  CLAUDE.md  .gitattributes
                       generated outputs: never edit by hand, regenerate with `npm exec --no -- magcc build`
```

Edit `setup/`, run `npm exec --no -- magcc build`, commit both. Editing a generated file by hand is
caught by `npm exec --no -- magcc check`.

## What each target loses

Taken from the `WARN` lines printed by `npm exec --no -- magcc build` on this setup, and from the
`targets` line of each hook descriptor. A "no" is a real loss on that target.

| Feature | Claude Code | opencode | pi | Evidence |
|---|---|---|---|---|
| The five guard hooks | yes | no | no | `targets = ["claude-code"]` in each of the five descriptors. The build prints no WARN for this loss: it comes from the descriptors, not from a compiler limit. |
| Session registry hooks | yes | no | start and end only | `targets = ["claude-code", "pi"]` for `session-start` and `session-end`, `["claude-code"]` for `artifacts-detect`: pi entries have no artifacts, opencode writes no entry (it has no end-of-session event). No WARN: the losses come from the descriptors. On pi the hook bodies are proved by the tests only; the emitted pi extensions are not exercised. |
| Report events (`report-detect`) | yes | no | no | `targets = ["claude-code"]`: the hook recognises a message to another session by the shape of the tool input, which is specific to that target. No WARN: the loss comes from the descriptor. |
| Question records (`question-asked`, `question-answered`) | yes | no | no | `targets = ["claude-code"]` in both descriptors: the hooks read the payload of the question tool of that harness (`tool_input.questions`, `tool_response.answers`), a shape no other target shares. On opencode and pi no question is recorded, so `sessions.mjs questions` and the `QUESTION` lines of the monitor stay empty for their sessions. No WARN: the loss comes from the descriptors. |
| Tmux window markers (`tab-state-working`, `tab-state-done`) | yes | no | no | `targets = ["claude-code"]` in both descriptors: only that target has a verified prompt-submit hook that runs in the environment of the pane that submits it. On opencode and pi no window is marked. No WARN: the loss comes from the descriptors. |
| Reduced `plan-gate` coverage (`write` and `edit` only) | partial | no | no | Since magcc 0.4 a hook matcher can no longer name `MultiEdit` or `NotebookEdit`, so the gate covers the `write` and `edit` capabilities only; a `MultiEdit` or `NotebookEdit` call on `docs/plans/plan-*.md` is not blocked. No WARN: the loss comes from the compiler's matcher vocabulary. |
| Per-agent path scope (`planner` writes only `docs/plans/**`, `test` writes only `test/**`) | no | partial | no | WARN: "narrow path scope ... has no per-agent equivalent" for `planner` and `test` on Claude Code and on pi. opencode emits `permission` blocks in `.opencode/agent/planner.md` and `test.md`, which bind its editing tools only; WARN: "the shell, and the subagents this agent can launch, are not limited by it", and both agents keep the shell. |
| Reasoning effort on agents | yes | no | yes | WARN: opencode "cannot express effort" for `architect`, `engineer`, `planner`, `reviewer`, `test`. |
| Reasoning effort on commands | yes | no | no | WARN: opencode for `plan-action`, `plan-run`, `epic-run`, `ask-can-close`, `pipeline-run`, `sessions`, `handover` and `manager`; pi "carries tier/effort with no equivalent in a prompt template" (for `manager`: "tier/effort/capabilities"). |
| Model tier on commands | yes | yes | no | WARN on pi for `idea`, `overview`, `plan-action`, `plan-run`, `epic-run`, `ask-can-close`, `pipeline-run`, `sessions`, `handover`, `manager` (a pi command is a plain prompt template). |
| Tool pre-approval on `/idea` (read and write), `/overview` (shell) and `/manager` (shell) | yes | no | no | opencode and pi warn that they cannot express these capabilities, for each of the three commands. `/ask-can-close`, `/sessions` and `/handover` use the harness's normal permission flow. |
| Tier `deep` as a distinct model | yes | no | no | WARN: `deep` unavailable for `github-copilot` (opencode, three entities) and for `deepseek` (pi, `architect` and `planner`): both fall back to `standard`. |
| Default value of the `mode` argument of `/plan-run`, `/epic-run` and `/pipeline-run` (`exec`) | no | no | yes | WARN: "default `exec` without positional equivalent", printed twice for each of the three commands. The emitted Claude Code and opencode commands read `$2`; the pi prompt reads `${2:-exec}`. On the first two the default is only stated in prose (`Mode: $2 (exec if omitted…)`); pass the mode explicitly to be safe. |
| Read-only tool allowlist on `reviewer` and `scout` (read, search, shell) | yes | partial | yes | No write or edit tools; the shell is kept for observation, so read-only is not absolute. Claude Code emits `tools: Read, Grep, Glob, Bash` and pi `tools: read, grep, find, bash`. opencode denies the editing and web tools, and those that act on their own (subagents, scheduled commands, Code Mode, worktrees, sessions, browser), but WARN: opencode "cannot express capabilities" for `reviewer` and `scout`: MCP and plugin tools stay open there. |
| Guard hooks that cannot run (`plan-gate`, `workspace-guard`) | block | no | no | `on_failure = "block"` in both descriptors: a missing script, a crash or a timeout blocks the call. Needs Claude Code 2.1.295 or later; an older version ignores the field and lets the call through. On opencode and pi the two hooks are not emitted. |

What every target keeps: the seven agents with their instructions and tiers (see the table for `deep`), the ten commands,
and the five guardrails (loaded through `CLAUDE.md`, `AGENTS.md` and `.pi/APPEND_SYSTEM.md`).

What the table means in practice:

- **`test` can write outside `test/**` on Claude Code and pi.** The per-agent path scope is
  dropped there (see the table), so the agent keeps the write and edit tools of a normal agent;
  only its instructions keep it under `test/**`. On opencode the `permission` block holds its
  editing tools to the scope, but not its shell. The same goes for `planner` and `docs/plans/**`.
- **Without the hooks, the discipline rests on the text.** On opencode and pi, the plan-gate,
  the budget warning and the git guard are absent; the commands and guardrails say the same
  things, but nothing enforces them.

The workspace guard is a safety net against agent mistakes, not a security boundary. It checks
common git command forms; it cannot reliably see commands generated by an interpreter, shell
expansion or aliases defined elsewhere. Use forge-side branch protection for enforcement.
It always refuses force pushes and commits or pushes aimed at `main`; from a shared checkout it
also requires an explicit target for git and forge writes, and with a configured worktree root it
keeps new worktrees under that root. Rules, the optional configuration file and the limits are in
[docs/workspace-guard.md](docs/workspace-guard.md).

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

On Claude Code, the `plan-gate` hook blocks Write and Edit calls on
`docs/plans/plan-*.md` unless `/plan-action` or `/plan-run` was invoked in the last 30 minutes.
This is a workflow aid; shell writes are outside its scope. The invocation is recorded as a marker
file by `plan-prompt-detect` (when you type the
command) or `plan-skill-detect` (when an agent calls it). Both detectors also arm the marker for
`/epic-run` (see Epics), so the plans written while an epic runs go through. The gate is
fail-closed: a missing marker, an expired one or an internal error all block, and so does an empty
or unreadable hook input. With Claude Code 2.1.295 or later, a gate whose script is missing blocks too.

**Escape hatch**, if you explicitly want to bypass it (a small edit of an existing plan, a plan
run longer than 30 minutes): the block message gives the exact marker path. Remove any old marker,
create an empty regular file at that path, then retry the write. The hooks use a per-user folder
under Node's `os.tmpdir()` and a locally keyed name for each session (or parent process if no
session id was provided). A symbolic link never unlocks the gate.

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

**Requirements.** A harness adapter for `launch`: Claude Code or OpenCode (pi has none yet), and
Claude Code for `close` and `close-and-clean` (see the table below). `list`, `status` and `verdict` work
whatever the harness. The repository of the launched session must carry the commands of jbr-orchestrator,
`/ask-can-close` included: they are emitted by `npm exec --no -- magcc build` (for a repository that is not
the tool's, `launch --confirm` provisions them, see below). The plan the session works on
must be a `.agent.md` file inside its worktree.

**A repository that is not the tool's.** `launch --confirm` copies the commands, agents and hooks of the
tool into the linked worktree it starts the session in, wires the hooks in the worktree's
`.claude/settings.local.json` and keeps every copied file out of git (`info/exclude`). It never changes a
file that exists: a clash is skipped with a `warning:` line. Without `--confirm` it lists what it would do on
stderr. `close` and `close-and-clean` read the base branch from `.orchestrator/repository.json` when
`--base` is not given. See `docs/session-registry.md` (`launch`, `close`).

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
   orchestrator address each time it writes, sends **one** report as a message to that session with
   the messaging tool of its harness as soon as its change is open, then subscribes to the merge
   with the forge watcher, and does not close itself. On Claude Code, the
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
   refusal that names its reason. Closing stops the session and keeps its conversation; `close`
   deletes nothing, neither a session nor a worktree nor a branch. For a session whose work is
   merged, `close-and-clean` stops it and then removes its own worktree and local branch, behind
   a guard of its own (see "Economical orchestrator"): it is the only gesture of the tool that
   deletes, and it never touches a remote branch.

8. **Hand over.** `/handover <next name>` collects verified facts (sessions, journal, merge
   requests, plan statuses) and writes `.magcc/handover-<date>.md`, with a suffix `-2`, `-3` if
   the day already has one. It prints the sentence that starts the next session and closes and
   launches nothing. Start the next session under a name **distinct from the outgoing one's**, or
   close the outgoing one first, then run `orchestrator --set --name <that name>`: the tool refuses
   an ambiguous name.

### What works where

| Piece | Claude Code | opencode | pi |
|---|---|---|---|
| `launch` | background or tmux | background or tmux (tested OpenCode version: `2.5.1`; requires an `openai` model policy entry, see [docs/getting-started.md](docs/getting-started.md)) | no adapter |
| `close`, `close-and-clean` | `close` in background or tmux; `close-and-clean` for background sessions | no | no |
| `propose`, `withdraw`, `assign`, `close --work-pushed`, `close --relieved-by`, `close --force`, `close-batch`, `forced-closures`, `fix` | yes | no (they stop and start Claude sessions) | no |
| tmux `open`, `view`, `resume`, `attach` | yes, with a configured server and session | yes, with the same configuration; interactive launch and resume use `testedVersions` | no adapter for resume |
| `orchestrator --set` | yes | registered sessions only | no |
| `list`, `verdict`, `orchestrator` (read) | yes | yes (no registry entries) | yes (entries without artifacts) |
| `report-detect` (report events) | yes | no | no |
| `question-asked`, `question-answered` (question records), `questions` | yes | no (questions are not read until the adapter has the member for them) | no |
| `forge-watch` | yes | yes (it talks to the forge, not to the harness) | yes (same) |
| `monitor` | yes | verdicts, no session lines (`--harness none`); `CONTEXT` only if a Claude Code transcript of the orchestrator is readable | same as opencode |
| `overview`, `task-cost` (they read Claude Code transcripts) | yes | no | no |
| `/sessions`, `/overview`, `/handover`, `/ask-can-close` | yes | command templates; use the sessions CLI for managed OpenCode launches | command templates |
| `manager` (it reads git, a forge and the registry of sessions, not a transcript) | yes | yes | yes (registry entries without artifacts show fewer conflicts) |

The forge adapters of `close` and `close-and-clean` (`gh`, `glab`, and `none` for a local remote) and
those of the forge watcher (`gh` and `glab`; `none` is refused there) are tested with fake binaries,
not against a live forge.

See the [session registry](docs/session-registry.md#tmux-windows) for tmux verbs, terminal opening,
and which target publishes working and done markers on its tabs.

## Economical orchestrator

An orchestrator session that watches its sessions by looking at them again and again spends its
context on nothing. This one is **woken only for a decision or a gesture**: everything that can be
waited for is waited for by a small program that reads, and the orchestrator hears about it once.

- **One report per plan.** The fixed suffix of `launch` asks a session for **one** report of 8 lines
  at most (`Verdict`, `MR`, `SHA`, `Open points`, `Detail`) **as soon as its change is open**, while
  the pipeline is still running, and for no progress message after it: another message only for a
  red pipeline, a blocker or a question about the scope. A session that has nothing to decide says
  nothing.
- **The forge watcher** (`scripts/forge-watch.mjs`) is a daemon that you run in the foreground, or
  under your own service manager. Use `serve` to run it and `unit --print` to print a systemd user
  service without installing it. A session can `subscribe` and `wait`; use `list` and `remove` to
  inspect and manage subscriptions. The daemon shares each change read across subscribers and reads
  pipeline jobs for its event stream. It executes a human approval of one SHA; it never decides
  what to merge. Without opt-in it reads the forge only. `gh` can watch but cannot arm. State lives
  in `$XDG_STATE_HOME/jbr-orchestrator/` (or `MAGCC_STATE_DIR`), apart from the registry.
  See the [forge watcher contract](docs/session-registry.md#forge-watcher).
- **The monitor** (`scripts/monitor.mjs`) runs in the background. It prints its first batch of forge
  verdicts addressed to the orchestrator or changes in which sessions the harness lists, then exits.
  The orchestrator handles the batch and **starts the monitor again at once**. High context is only
  reported alongside other lines. The monitor filters out launches and recent closes done by the
  session tool. A worker that finishes and stays listed can report by direct message without waking
  the monitor. On first run, the current list and existing forge verdicts are the baseline.
  It also prints `QUESTION` (a session asks its human and nobody answered), `MESSAGE` (a thread message
  addressed to the orchestrator), `SIGNAL` (a `BLOCKED` or `ERROR` that a model wrote in the thread) and
  `DELIVERY-FAILED` (an OpenCode message not delivered after 30 minutes of tries), each entry once; with
  no cursor it replays the last 24 hours. `node scripts/sessions.mjs questions [--all] [--json]` lists the
  pending questions at any time and writes nothing.
  For an approval that merged, `monitor` prints `MERGED <project> !<change> <sha8>` in place of `WATCHER`.
  When a session reports to the orchestrator, `REPORT <name> verdict=<verdict>[ change=…][ sha=…][ integration=<old8>..<merge8>][ detail=…]` follows, with the
  `diff --stat` of the reported range read with git (at most 40 files, then `… and <n> more file(s)` and the totals; `diff --stat: unavailable`
  when the range cannot be read). When the newest verdict of a session the orchestrator launched is `pushed`, the monitor runs
  `sessions.mjs close <name> --session-id <id> --work-pushed --json`: it stops the session and deletes nothing, once per verdict (the attempt is
  reserved by creating a folder under `monitor/closures/`, so two monitors never close twice). A refusal for transient reasons only (the session is still
  finishing its turn) is tried again every 30 seconds for 10 minutes without a line; a durable refusal, or the end of that time, prints one
  `CLOSE-REFUSED <name> — <reasons>` line. A session that worked again since the verdict is not closed.
  Only a `pushed` verdict closes: a report never does. `MAGCC_MONITOR_TEST_CLOSE` replaces `sessions.mjs` in tests only.
  See the [monitor contract](docs/session-registry.md#monitor).
- **`/overview`** prints the state on one page: the address, the size of the context with the mark
  `handover due` above the threshold (`200000` tokens by default), the sessions, the worktrees, the
  plans on the base branch and the sessions to close. Past the threshold the orchestrator runs
  `/handover`: the point is a measure, not an impression.
- **`close-and-clean`** closes a session whose work is merged and removes its worktree and local
  branch. It stops first and removes only after the session has left the list of the harness; it
  never forces anything, never deletes a remote branch, never touches the orchestrator itself, and
  refuses on any fact it cannot read. On a local remote (`--forge none`) the change is not judged and
  the tip of the branch must be in `origin/<base>`: a squash merge is **not** recognized there, and
  the guard refuses. The cost of the task (`scripts/task-cost.mjs`, the price of the tokens at the
  public API rate, with a lower bound when a model has no price) is read before the session is closed.
- **`close-after-merge --change <n> [--repo <path>]`** checks the numbered change on the forge,
  finds the recorded session on its source branch, and cleans an integrated linked worktree.
  The merge must target `repository.json`'s `baseBranch`, or `origin`'s remote `HEAD` by default.
  See [close after merge](docs/session-registry.md#close-after-merge).

**Merging.** A human reviews the change, target branch, and diff on the forge, then approves the
full head SHA. The daemon executes that approval of one SHA; it never decides. Enable arming
explicitly by listing the GitLab host in `forge.json` under `arming.hosts`.

```sh
node scripts/forge-watch.mjs approve --repo /path/to/repo --change 7 --sha "$REVIEWED_SHA"
```

On the approved head, the daemon arms when CI is `running`, merges when CI is `success`, and
reads the change back after each write. Alternatively, `arm --repo <path> --change <n>`
arms immediately without the daemon, only on a running pipeline at the head it reads, then
subscribes to the outcome. Both commands default to the recorded orchestrator as subscriber;
`--subscriber` overrides it.

This is an accident guardrail, not a security boundary. The merge write is bound to the SHA;
the target branch is not enforced. With `--repo` the commands warn when the change targets a
branch other than a known `baseBranch`. GitHub (`gh`) is read-only.

Known limits of the approval path:

- Until the sessions registry is drained at the public side, a session of a fleet that calls the
  vendored `forge-watch.mjs approve` directly is not refused: the guard reads the caller from its own
  registry journal. This is a guardrail against accidents, not a security boundary.
- A plain subscription made after an approval of the same change is a separate subscription and
  also gets its own verdict. Subscribe first, then approve, to get a single verdict.
- `registry-unreadable` fires on any invalid line of the registry journal (it fails closed).
- `arming-disabled` after a successful arm (the host was removed from `arming.hosts`) is terminal,
  and the change may still merge on the forge.
- The retry budget of two `PUT`s is per subscription id, so a new `approve` after a terminal failure
  gets a fresh budget. `actions.jsonl` is append-only and is not compacted.

`approve` and `arm` can refuse with `stale-head`, `approval-by-session`, `registry-unreadable`,
`change-not-open`, `change-unreadable`, `arming-disabled`, `arming-not-supported`,
`subscriber-missing` or `precondition-not-met`. The watcher verdicts are `merged`, `failed`,
`closed`, `not-found`, `expired`, `head-changed`, `arming-failed`, `merge-failed`, `no-pipeline`,
`arming-disabled` and `conflict` (cause `conflict` or `rebase-required`). See
[approval refusals](docs/session-registry.md#approval-refusals) and
[verdicts](docs/session-registry.md#verdicts).

Some things are never merged on the orchestrator's own word and wait for the human: a change that
**breaks** a consumer, a hook or a guardrail that is active, a change **outside the scope** of the
task that was launched, a **publication**, a **spending**, **secrets**.

**Decisions.** A session that meets a question with a recommended option takes that option, records
it (in the journal of its plan and in the note of defaults of the project) and goes on: it does not
wait for hours for an answer nobody needed to give. The **exceptions** are the same list as above:
publication, spending, secrets, a breaking change, a hook or a guardrail that is active, anything
outside the scope. A question to the human is asked **in plain text, with the recommended answer
first**, as `/plan-run` and `/epic-run` do.

## Fleet manager

`/manager` answers one question: across the repositories you care about, what needs attention? It runs
`scripts/manager.mjs`, which reads the repositories listed in `.orchestrator/manager.json` (git, and
the forge with `--forge`) and the registry of sessions, and prints a report with 14 kinds of findings in
two roles: hygiene (worktrees that can be removed or must be checked, branches never pushed or ahead,
uncommitted work, open changes, failed pipelines, stale sessions) and conflicts (two live sessions on
the same plan or branch, a checkout off its default branch).

```sh
node scripts/manager.mjs --json      # the report as JSON (schemaVersion 1)
node scripts/manager.mjs --forge     # also ask the forge of each repository (GET requests only)
```

It is read only: no file, no branch, no worktree is written, and a worktree is proposed for removal only
when its idleness, its merge on the forge, the absence of an open change and of any protection, and the
readability of the protections are all proved. The scope is explicit (`include`), `exclude` always
wins, and what is outside is only counted, never named. Without a configuration, the scope is the
current repository alone. The configuration, the report, the findings and the exit codes are in
[docs/manager.md](docs/manager.md).

## Pipelines

A pipeline is a graph of steps (commands or agents, branches on a small persisted state, bounded
loops) written in `setup/pipeline/<id>.toml` and compiled by `npm exec --no -- magcc build` into
`pipelines/<id>.json` and `pipelines/<id>.sh`. This setup ships one, `plan-pipeline`: capture an
idea with `/idea`, triage it, and if it is ripe write a plan with `/plan-action` through the
`planner` agent.

```sh
npm exec --no -- magcc pipeline-run --json plan-pipeline    # validate the graph and print it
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
