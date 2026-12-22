# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.1] - 2026-12-22

jbr-orchestrator 0.10.1 compiles with `@jbr589/magcc` 0.4.2. It corrects guards that did less than the README said.

### Security

- Claude Code: `workspace-guard` and `plan-gate` now block when they cannot run (missing script, crash, timeout). Until now the
  call went through. Needs Claude Code 2.1.295 or later; an older version ignores the setting. The wiring that
  `sessions launch --confirm` writes in a third-party worktree carries it too; a worktree provisioned earlier keeps its
  `.claude/settings.local.json`: delete that file, if you did not edit it, to get the new wiring at the next launch.
- opencode: `reviewer` and `scout` lose the tools that their capabilities never listed (subagents, scheduled commands, web,
  Code Mode, worktrees, sessions, browser, media generation and other tools that act). They keep the shell, for observation, which can still do
  most of this.

### Fixed

- opencode: `planner` and `test` can write inside their scope (`docs/plans/**`, `test/**`) with the editing tools. The emitted
  rules denied every path. The README said that opencode enforced the scope: it binds the editing tools only, not the shell
  that both agents keep.
- `task-cost` and `close-and-clean`: the table of prices knows the 5.6 models and the Fable models. A session that ran only on
  Sonnet 5.6 cost `$0.0000`. Prices read on 2026-12-22.

### Changed

- `task-cost` and `close-and-clean` name, in the cost line, the models that have no price
  (`lower bound: no price for <model>`).

## [0.10.0] - 2026-12-21

jbr-orchestrator 0.10.0 compiles with `@jbr589/magcc` 0.4.1. It adds the life cycle of the sessions (proposals,
`verdict --pushed`, `assign`, the `close` options, `close-batch`, `fix --change`) and the complete monitor (`REPORT`, `MERGED`
once, closure on a `pushed` verdict).

### Added

- Life cycle of the sessions (`scripts/sessions.mjs`). `propose` freezes a launch as a proposal under
  `<state folder>/proposals/` (the exact prompt, a record, a lock) and launches nothing; `launch --proposal <id> --confirm`
  replays the guards of `launch` at the go and launches the frozen prompt; `withdraw --proposal <id>` retires a pending
  proposal. `verdict --pushed` records that the work is pushed and a merge is pending. `assign` records a worktree or a
  branch of a session, which `close` then judges too.
- `close` options that stop a session and delete nothing: `--work-pushed` (clean worktree, every commit on the remote,
  whatever the plan, the change or the verdict), `--relieved-by <next>` (a handover to a live session on the same plan, on a
  fresh `closable` verdict) and `--force --reason <text>`, which lifts only `worktree-dirty`, `other-work-not-integrated` and
  `attribution-doubtful` and writes a `close-forced` line before the `closed` line. The `closed` line records `mode`,
  `branch`, `sha` and `left`.
- `forced-closures [--since <date>]` lists the forced closures. `close-batch [--confirm]` judges every open session with the
  guard of `close` and, with `--confirm`, stops the closable ones. `fix --change <n> [--repo] [--dry-run]` sends a red
  pipeline back to the worktree that `close --work-pushed` left on the branch of the change, as a correction session with a
  brief that carries the cleaned tail of the failing job.
- The `report` line of the journal carries the fields of the report (`verdict`, `change`, `sha`, `integration`).
- monitor: a `REPORT` line when a session reports to the orchestrator, with the bounded `diff --stat` of the integration range (or of the change at its
  SHA); `diff --stat: unavailable` when the range cannot be read. `reportRange` and `boundDiffStat` are exported by `monitor-core`.
- monitor: closure of a session on a `pushed` verdict (`sessions.mjs close --work-pushed`), reserved by `mkdir` under `monitor/closures/` so that it runs
  once per verdict, with a `CLOSE-REFUSED` line when a guard refuses. A refusal for transient reasons only (`session-active`,
  `state-unreadable`, `facts-unreadable`) is tried again every 30 seconds for 10 minutes, with no line; a session that worked
  again since its verdict (a newer `working` or `blocked` state line, or a report) is not closed.
- `docs/getting-started.md`: a guide from a clean workstation to a first orchestrated session on a repository that
  is not the tool's (installation, harnesses, the four configuration files, forge checklist, forge watcher, monitor,
  and what the repository does not provide).

### Changed

- `verdict` writes the `working` or `blocked` state of an acting session before its own line. `close --check --force` names the refusals that the force
  would lift (`lifted`). `fix` passes `--harness` to the launch, writes its brief as a new `O_EXCL` file with an unguessable name in a
  folder forced to 0700, fences the job trace with a fence that the trace cannot close, and refuses `session-not-found` when the stop
  line has no session id. The take-over of a stale proposal lock is atomic.
- monitor: `MERGED` is printed once per change, also across batches and restarts. A `report` entry of the registry now starts a batch.
- README: corrected the compiler version (0.4.1) and the number of hooks (13), the harness adapters of `launch`,
  and the lists of scripts, documents and `sessions.mjs` commands; added a link to the getting-started guide.

## [0.9.1] - 2026-12-21

jbr-orchestrator 0.9.1 compiles with `@jbr589/magcc` 0.4.1. It lets `sessions launch --confirm` provision
the worktree of a repository that is not the tool's, and `close` read its base branch from the repository
configuration.

### Added

- `sessions launch --confirm` provisions the linked worktree of a repository that is not the tool's: it copies
  the commands, agents and hooks of the tool, wires the hooks in `.claude/settings.local.json` through
  `${CLAUDE_PROJECT_DIR}`, and excludes every copied file through the common `info/exclude`. Nothing that
  exists is changed (a clash is skipped with a warning), a symbolic link on the way is refused by name, and
  the dry run lists what it would do on stderr. A file that git tracks but that the worktree lacks is skipped
  with a warning, never written back.

### Changed

- `/plan-run` and `/plan-action` call `<tool>/scripts/plan-graph.mjs` and read `<tool>/docs/plan-format.md`,
  so they work in a repository that has neither.
- `close` and `close-and-clean` take the base branch from `baseBranch` of `.orchestrator/repository.json`
  when `--base` is not given; a base that has no `origin/<base>` is refused as `base-not-found`, naming it,
  instead of the opaque `facts-unreadable`. An empty `--base` is a usage error instead of a silent fallback to `main`.

## [0.9.0] - 2026-12-21

jbr-orchestrator 0.9.0 compiles with `@jbr589/magcc` 0.4.1. It adds opt-in approval of an exact change
head with watcher arming, a single thread that the sessions write to and read from, and the relay of
the questions that sessions ask their human.

### Added

- The thread: one append-only file in the state folder that carries the state of each session, the messages
  they send each other, and a format for CI lines (reserved: the forge watcher does not write them
  yet). `scripts/thread.mjs` is its command line (`whoami`, `say`, `signal`, `read`, `wait --me`);
  `docs/thread.md` documents the format (one JSON line under 4,096 bytes, 21 kinds), the rotation and
  the limits of the sender identity. Bodies are cleaned
  before they are stored (known secret tokens become `[secret]`, control characters are removed); the
  folders are `0700`, the files `0600`, and a symbolic link in place of a thread file is refused.
- Every session that `sessions launch --confirm` starts gets a number: `S<n>` is its address in the
  thread, numbers are never reused, and `S0` is the role of the orchestrator. The number is worked out
  under an exclusive lock, so simultaneous launches never share one.
- The `sessions` verbs `report`, `reply`, `write` and `deliver`. `report` files a result in the fixed
  report format and never takes a sender (it is found from the current session); `reply` is the orchestrator
  answering a session and `write` hands a brief to an OpenCode session as one turn; `deliver` hands a thread message to a session that cannot read the thread
  itself. The child of a turn starts without the caller's session id, so a woken turn is found by its
  worktree and does not sign as the orchestrator.
- Opt-in GitLab `forge-watch approve` for one reviewed SHA and `forge-watch arm` for immediate
  arming of its running pipeline. The daemon records its attempts in `actions.jsonl`, with write-ahead
  retry tracking; an approval retires the plain subscription of the same change by the same subscriber,
  so the journal holds one terminal verdict.
- A versioned forge event stream with CI progress and change outcomes for GitLab and GitHub.
  The watcher reports conflicts on watched changes without writing to the forge, and the monitor emits
  `MERGED` for merged approvals.
- `forge-watch unit --print` prints a systemd user unit without installing it.
- `sessions close-after-merge` checks the numbered change against the configured base branch
  (or the remote `HEAD`), then cleans the linked worktree of a matching session; it keeps unintegrated
  tips, diverged bases and unmerged branches.
- Schemas for the forge and repository configuration, and a pure configuration grammar. The repository
  schema rejects `installCommand` as an unknown key: that key is reserved.
- The questions that a session asks its human are recorded and relayed. Two hooks for Claude Code,
  `question-asked` (before the question tool runs) and `question-answered` (after it ran), append cleaned
  lines to `questions/asked.jsonl` and `questions/answered.jsonl` in the state folder (folder `0700`, files
  `0600`). They are Node programs with no import but `node:` built-ins, and they always exit `0` with nothing
  on standard output. The other targets lose them (see "What each target loses").
- `sessions.mjs questions [--all] [--json]` lists the pending questions of the open sessions that the tool
  launched (never the orchestrator), newest first. It writes nothing. Questions of OpenCode sessions are not
  read until the adapter of that harness has the member for them.
- The monitor reads the questions and the thread, and prints `QUESTION <name> — <header>`,
  `MESSAGE <from> (<name>) <id> — <text>`, `SIGNAL <kind> <from> (<name>) <id>` and
  `DELIVERY-FAILED <address> <id>`, each entry once (what a batch printed is kept by key in
  `monitor/batches.jsonl`, member `seen`); with no cursor it replays the last 24 hours. For each message to
  an open OpenCode session it runs `sessions.mjs deliver` at most every 30 seconds, for 30 minutes (not yet effective with the real OpenCode adapter, see "Changed").

### Changed

- Every `launched` line now records `harness` (the adapter id, `claude-code` or `opencode`), implicit Claude Code
  launches included: the thread reads it to tell the sessions apart. Turns of a real OpenCode session are
  refused `invalid-turn` until the verbs pass a model to the adapter.
- The `forge-watch` heartbeat also carries `startedAt` and `codeRoot`, and a round reads the change and, at most
  once per round, the pipeline jobs.
- `docs/session-registry.md` and the README document the approval path and its known limits (direct approval
  before the registry is drained, append-only `actions.jsonl`, retry budget per subscription id, arming
  disabled after a successful arm) and the reduced plan-gate coverage.
- Internal refactors with no behavior change: no host-like or e-mail-like literals are left in the sources.

## [0.8.0] - 2026-12-20

- `sessions` can launch OpenCode turns in the background or alongside an interactive tmux window.
  The new `open`, `view`, `resume`, and `attach` verbs use the configured tmux server and session;
  Claude Code `close` sends `/exit` to a verified tmux pane.
- `sessions.json` configures the runner, harness executables and denied tools, OpenCode event titles,
  the model policy overlay, settings and worktree roots, tmux environment and style, terminal opener,
  and prompt suffix. The registry records window identities and the OpenCode supervisor records client exits.
- Tmux windows no longer receive the prompt or the environment values through the tmux argv: a
  per-window launch file (mode `0600`, under `<state>/tmux-launch/`) is read and deleted by the pane,
  so a long brief or `PATH` no longer exceeds the 8,192-byte limit and nothing shows in `ps`. An
  unwritable file refuses with `launch-file-unwritable`.
- The tab-state hooks use magcc's portable prompt-submit and stop events. The plan gate remains a
  non-blocking reminder after removal of the two raw matchers.
- The build uses magcc 0.4.1 for the `enter-worktree` hook selector. The Claude Code
  settings retain the agent-budget and skill-detection hooks via their portable selectors.
  The compiler emits `Edit` and `Write` for the plan gate; it no longer accepts raw
  `MultiEdit` and `NotebookEdit` matchers.
- The regenerated pi subagent extension sends task text on stdin, so leading task text is
  handled as input, and rejects blank tasks. The generated pi session-start and session-end
  wrappers now include the harness ID in both lifecycle payloads.

## [0.7.0] - 2026-12-17

jbr-orchestrator 0.7.0 compiles with `@jbr589/magcc` 0.2.0.

### Added

- A fleet manager, `scripts/manager.mjs`, and the `/manager` command: across the repositories of a
  configured scope, it reports what needs attention and proposes one action at a time. It is read only:
  git commands are `git --no-optional-locks -C <absolute path> ...` with a reading verb, forge requests
  are GETs, and no file is written (there is no `--out`). Flags: `--json`, `--forge`, `--config <path>`.
  Exit codes: 0 report, 1 configuration refused, 2 usage.
- Fourteen finding kinds in two roles. Hygiene: `worktree-removable`, `worktree-to-check`,
  `worktree-protected`, `branch-never-pushed`, `branch-ahead`, `uncommitted`, `change-open`,
  `pipeline-failed`, `forge-unavailable`, `protections-unreadable`, `session-stale`. Conflicts:
  `same-plan`, `same-branch`, `checkout-off-default`. A worktree is proposed for removal only when it is
  idle, its branch is proved merged by the forge, no open change has that branch, nothing protects it
  and every protection could be read.
- A configuration file, `.orchestrator/manager.json`, with a `schemaVersion` of 1 and closed keys:
  `scope` (`include` lists the repositories, `exclude` always wins, any other key in `scope` refuses the
  file), `protect.paths`, `thresholds.worktreeStaleDays` and `detectors.disable`. With no configuration
  the scope is the current repository alone, with a warning. What is out of the scope is counted in
  the report and never named.
- A versioned report (`schemaVersion` 1, a fixed order of keys, findings in a total order), a pure core
  (`scripts/lib/manager-core.mjs`) with an injectable table of texts, and a collection with injected
  dependencies (`scripts/lib/manager-collect.mjs`). Forges: `gh`, `glab` and `none`.
- `docs/manager.md`: the configuration, the three laws of the scope, the report, the detectors, the
  protections and the guarantees of a read-only command.
- The scope is held on every path: a worktree under an excluded path, a plan reference (absolute, `~/`
  or relative with a parent segment) that is outside the included repositories, and an excluded worktree
  that holds a branch are counted and never named, a name that a command refuses skips what it names with
  an anonymous warning, and the commands in a proposal are quoted for a shell when a value is not made of
  safe characters, with a `--` before a name that starts with a dash. A protected worktree is reported as protected alone.

## [0.6.0] - 2026-12-15

jbr-orchestrator 0.6.0 compiles with `@jbr589/magcc` 0.2.0.

### Added

- The `workspace-guard` hook gains three rules. From a shared checkout (a project directory whose
  `.git` is a directory), R1 asks every git command that writes to name its target
  (`git -C <absolute-path> ...` or `cd <absolute-path> && ...` in the same call) and R2 asks every
  `glab` or `gh` command that writes to carry `-R` or `--repo`. R3, armed only when a worktree root
  is configured, keeps `git worktree add` under that root, written in clear.
- An optional configuration file for the guard, with closed keys (`forgeHost`, `forgeGroup`,
  `sharedCheckout`, `worktreeRoot`), read from `WORKSPACE_GUARD_CONFIG` or
  `<XDG_CONFIG_HOME or ~/.config>/magcc/workspace-guard.json`. There is no built-in value; a
  missing explicit file, an unreadable file, invalid JSON or a refused value fails closed.
- `docs/workspace-guard.md`: the rules, the configuration, the fail-closed cases and the limits of
  the guard.

### Changed

- R1 and R2 are active by default in a shared checkout, with no configuration: an agent that relied
  on the directory inherited from an earlier call is now refused there and told how to name its
  target. Linked worktrees are not affected.
- The `workspace-guard` hook is one body for all its rules; it reads abbreviated long options of
  `git push` and of wrappers, option clusters of wrappers (`env -iC/x`) and the split string of
  `env -S`.
- The guard fails closed in more cases: `--namespace` counts as a redirected repository, a push
  whose refspec is computed (`$VAR`) or whose branch is unknown after a `git checkout` it does not
  understand is refused, and so is any git command that runs an alias declared on the command line.
- The `explicit-git-target` guardrail states the same rules as the hook, including forge commands
  and the worktree root.
- `scripts/monitor.mjs` and `docs/session-registry.md` say when the background monitor stays silent
  and how it starts without a cursor; a monitor test no longer depends on CPU scheduling.

## [0.5.0] - 2026-12-15

jbr-orchestrator 0.5.0 compiles with `@jbr589/magcc` 0.2.0.

### Added

- A forge watcher, `scripts/forge-watch.mjs`: a daemon (`serve`) that only reads the forge, one
  request per change and per round, and writes one verdict per subscription (`merged`, `failed`,
  `closed`, `not-found`, `expired`); `subscribe`, `wait <id>` (it reads local files and exits with
  the code of the verdict, or `2` when the watcher is silent), `list` and `remove`. Adapters for
  `glab` and `gh` under `scripts/lib/forge/`; no merge is ever made or armed by the tool. The state
  lives in its own folder (`MAGCC_STATE_DIR`, else `$XDG_STATE_HOME/jbr-orchestrator`).
- `scripts/monitor.mjs`: started in the background by the orchestrator, it prints one batch (a
  verdict addressed to the orchestrator, a session that opened or left, a context above the
  threshold) and ends, so that its output wakes the orchestrator instead of a poll.
- `scripts/overview.mjs` and the `/overview` command: one page with the orchestrator address, the
  size of its context (`handover due` above a threshold), the sessions, the linked worktrees, the
  plans on the base branch and the sessions to close.
- `close-and-clean` in `scripts/sessions.mjs`: closes a session whose work is merged, then removes
  its own worktree and local branch, behind a guard of its own that fails closed (the only gesture
  of the tool that deletes; it never touches a remote branch). A `cleaned` event in the journal.
- `scripts/task-cost.mjs` and its price table `scripts/task-cost-prices.json`: what one session
  cost, at the public API price, with a lower bound when a model has no price; `close-and-clean`
  quotes the same figure.
- A shared reader of Claude Code transcripts, `scripts/lib/harness/claude-code-transcript.mjs`,
  used by the monitor, the overview and the task cost.
- README: "Economical orchestrator". `docs/session-registry.md`: the contract of each new tool,
  with an example of its output.

### Changed

- The fixed suffix that `launch` adds to a session prompt asks for one report of 8 lines at most as
  soon as the change is open, in a fixed format, and for no progress message after it. The session
  then subscribes to the merge of its change with the forge watcher and waits for the verdict in
  the background; the suffix tells what each outcome means, including a silent watcher.
- `/sessions` also drives `close-and-clean`, `forge-watch` and `monitor`.
- This release also ships a hardening of the hooks and of the session tools that landed after 0.4.0
  and was never published on its own; the next bullets describe it.
- The `workspace-guard` hook fails closed: input it cannot read as a shell command, and a commit or
  push whose current branch it cannot determine, are refused instead of let through. It looks
  through more command wrappers (`timeout`, `xargs`, `setsid`, among others) and shells (`ksh`,
  `fish`), and it refuses a push or commit whose repository is opaque or redirected (a directory
  that needs shell expansion, `--git-dir`, `--work-tree`, an inherited `GIT_DIR`), an alias declared
  on the command line, and a `--mirror` push. Its description now says what it is: a best-effort
  guard against agent mistakes, not a security boundary.
- `/sessions`, `/handover` and `/ask-can-close` no longer carry a blanket shell pre-approval.
  `/pipeline-run` and the README call the local compiler with `npm exec --no -- magcc ...`,
  which never downloads a compiler.
- The `plan-gate` hook also covers `MultiEdit` and `NotebookEdit`, and resolves relative paths. Its
  marker now lives in a per-user private folder under the temporary folder, under a name keyed
  locally per session; a symbolic link never unlocks the gate, and the block message tells how to
  recreate the marker as a regular file.
- Session storage is private on POSIX: new registry folders are `0700`, new entries and journals
  are `0600`, and the files the hooks write are replaced atomically under unpredictable names.
- What the hooks persist is bounded and scrubbed. A recorded artifact reference is trimmed, has its
  control characters replaced and is cut at 2048 characters; the 100 newest artifacts are kept. The
  `report` summary and destination are scrubbed of more secrets (npm, Google API and payment keys,
  `Basic` credentials, `password=` values, credentials inside a URL, Windows home folders) before
  being cut at 200 characters.
- Control characters are neutralised in the human-readable output of `scripts/sessions.mjs`
  (messages, warnings, the commands it prints for you to run).
- The close guard is kept when the artifact history is incomplete: a session entry now carries
  `artifactsIncomplete` when its list overflowed or a branch or worktree reference could not be
  stored exactly, and `close` refuses such a session with `facts-unreadable`.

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
  through `npm exec --no -- magcc pipeline-run`.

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
