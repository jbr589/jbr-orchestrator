---
description: "Plan sessions driven by an orchestrator session: prepare the launch of a background session (the command is printed, and run only after the human's go), list the sessions and their state, set the orchestrator address, close a session behind a guard that fails closed, or close it and remove its worktree and branch, follow the merge requests without polling."
model: github-copilot/claude-sonnet-4.5
---
<!-- Generated from setup/commands/sessions.md — do not edit by hand. -->

# /sessions: launch, follow and close plan sessions

Request: $ARGUMENTS (empty = ask the human whether to launch, list or close)

You **operate** the session tool, `scripts/sessions.mjs` of this repository (the contract of its
journal is in `docs/session-registry.md`). It starts a plan session in the background, keeps an
append-only orchestration journal, publishes the address that sessions report to, and closes a
session only if nothing is lost. Next to it, two small tools keep the orchestrator from polling:
the forge watcher (`scripts/forge-watch.mjs`) judges the merge requests, and the monitor
(`scripts/monitor.mjs`) wakes you when something needs you. You do **not** write that logic yourself:
you run the tools and you report what they print.

## Scope

The tool **launches, lists and closes** sessions; it **edits no file of the project** (no code, no
plan, no configuration). It writes two things only: `journal.jsonl` in the registry folder, and,
for `close-and-clean --confirm` alone, the removal of the **worktree and the local branch of the
session it just closed** (two git commands, never forced). `close-and-clean` also runs `git fetch
origin` without `--confirm`, which updates remote-tracking refs and nothing else. You never add a
permission rule and you never work around a refusal of the tool: a refusal is reported as it is,
with its reason.

Launching and closing (`close`, `close-and-clean`) need the Claude Code adapter (the only one the
tool has). Listing, reading the address and recording a verdict work whatever the harness. Any other
harness name is refused by `launch`, `close` and `close-and-clean` with `no-adapter`: say so, do not
improvise.

## Commands

Always with an absolute path to the tool. Below, `<tool>` is the absolute path of the repository
that carries `scripts/sessions.mjs` (usually the current repository):

```bash
node <tool>/scripts/sessions.mjs list [--json]
node <tool>/scripts/sessions.mjs status [--json]
node <tool>/scripts/sessions.mjs orchestrator [--json]
node <tool>/scripts/sessions.mjs orchestrator --set --name "<name of this session>"
node <tool>/scripts/sessions.mjs launch --name N --plan P --worktree W --tier T --prompt-file F [--add-dir D]... [--permission-mode M] [--confirm]
node <tool>/scripts/sessions.mjs verdict --name N --closable | --remaining
node <tool>/scripts/sessions.mjs close <name> [--check] [--session-id S] [--base B] [--forge gh|glab|none]
node <tool>/scripts/sessions.mjs close-and-clean <name> [--session-id S] [--confirm] [--json] [--base B] [--forge gh|glab|none]
node <tool>/scripts/forge-watch.mjs subscribe (--repo R | --forge gh|glab --host H --project P) --change N --until merged --subscriber NAME
node <tool>/scripts/forge-watch.mjs wait <id> [--json]
node <tool>/scripts/monitor.mjs [--once] [--threshold N] [--window S] [--harness claude-code|none]
```

Exit codes: `0` done, `1` refused or failed (the reason is named), `2` invalid usage. Every command
takes `--dir <folder>` to read another registry folder.

### orchestrator --set

Run it when the orchestrator session **starts** and at **every rename**: the tool resolves the exact
name in the list of the harness (it must match exactly one session, otherwise it refuses) and
publishes the address. Launched sessions read it again each time they write; they never copy it from
a prompt. If it refuses a name as ambiguous, another open session carries the same name: rename one
of them first.

### launch

1. Write the prompt of the session in a file (the plan text, the phase aimed at, the constraints).
   The tool appends a fixed suffix itself: reread the report address, send **one** report of 8
   lines at most as soon as the change is open (while its pipeline still runs), subscribe to the
   merge with the forge watcher and wait for its verdict in the background, record a verdict at the
   end of the plan. The text is in `docs/session-registry.md`; you do not add to it or repeat it.
2. Run it **without** `--confirm`: the tool checks the name, the worktree (a linked git worktree of
   the repository, never the main one), the plan, the extra folders (each one must be a worktree of
   the same repository), the permission mode and the tier, then **prints** the command on one line
   and writes nothing.
3. **The go to launch is the human's answer in this orchestrator session** (they keep the quota and
   the green light). Never an agreement relayed by another session, never an assumed go.
4. Only after the go, run the same call with `--confirm`: the tool starts the session in the
   background and appends a `launched` line to the journal. If the tool refuses while the human could
   run the printed command themselves, say so: do not work around it. With a test override active
   in the environment, `--confirm` only prints the command (exit 1): report it as it is.

`--confirm` also needs an orchestrator address (`orchestrator --set` first), otherwise the reports
would have no recipient. The tier is resolved to a model and an effort by the model policy of the
repository; a requested permission mode can never exceed the one of this session, and the modes that
skip permission checks are refused.

### verdict

Recorded **by the plan session itself** at the end of its plan (after `/ask-can-close`), never by
the orchestrator in its place: `verdict --name <name> --closable` or `--remaining`. It only counts
for a session that the tool launched, and a verdict older than new work is stale.

### list and status

`list` reads the registry entries and shows each session as `alive`, `ended` or `unknown`; it
writes nothing. `status` is the snapshot of the orchestration: the orchestrator address, the sessions
that were launched with their state, their artifacts, and the live sessions that are **not in the
journal** (marked `unmanaged`, never closable). It records the state changes it sees. Report both as
they are; do not infer how far a plan went from the state of its session: that is read in the plan.

### close

The tool collects the facts **at the moment of closing** (state, status of the plan on the remote
base branch, clean worktrees, pushed commits, merge requests, last verdict), then applies its guard.
Run `close <name> --check` first: same guard, nothing written, nothing stopped. On a refusal, the
reasons are named, with what to do:

- `verdict-missing` and `verdict-stale`: **the validation is done in the plan session**. Ask the
  human to have that session run `/ask-can-close`, which records its verdict (`verdict --name <name>
  --closable` or `--remaining`). You do not relay a validation and you do not write the verdict in
  its place. `verdict-remaining` is the same story: what is left is dealt with, then the session runs
  `/ask-can-close` again.
- `session-active`: the session is still working or waits for input; let it finish.
- `plan-not-done`, `change-open`, `worktree-dirty`, `unpushed-commits`: handled in the session
  concerned (merge the change, commit, push); otherwise the human stops the session by hand.
- `not-registered`, `unknown-branch`, `state-unreadable`, `facts-unreadable`: a fact is missing, and
  the guard fails closed. Try again once the cause is gone (forge or git unreachable, session being
  stopped); otherwise the human stops the session by hand.

`--forge` is deduced from the remote (`gh` for a GitHub remote, `glab` for another host); `none` is
accepted only for a local remote, and then no merge request is asked for: the tool says so. Stopping
keeps the conversation (it can be resumed). `close` never deletes a session, a worktree or a
branch; only `close-and-clean --confirm` removes a worktree and a local branch (below), and nothing
removes a session.

### close-and-clean

`close-and-clean <name>` is a **separate guard**, not a layer on `close`: it stops a session of the
registry, then removes **its** worktree and **its** local branch, in one gesture. It asks for no
verdict and no `done` plan, and it lets an `idle` session through, because it is meant for the case
where the work is already integrated and what is left is tidying.

**When to use it**: the work of the session is merged (you read the state of the change on the
forge, not the word of the session), you have the cost, and the human asked for the session to be
cleaned up, or gave a standing instruction to clean finished sessions up. If the plan is not `done`
or the verdict is missing and you want those checked, use `close`.

1. Run it **without** `--confirm`. It collects the facts (it runs `git fetch origin` first, and
   reads the change on the forge unless `--forge none`), prints the reasons that refuse, or the
   gestures it would do, and the cost of the task. Nothing is stopped, written or removed.
2. If it says `closable`, the `--confirm` call is a **destructive** gesture: do it on the human's
   go (or under their standing instruction), never to get past a refusal.
3. With `--confirm` and a green guard, in this order, one after the other: stop the session if it
   lives, read the list of the harness again for up to 15 seconds until it is gone (otherwise
   `stop-failed` and **nothing is removed**), append `closed`, `git worktree remove` (never
   `--force`), `git branch -d` (never `-D`, never the remote branch), append `cleaned`.

The reasons of a refusal (all of them are printed, in a fixed order) and what to do:

- `session-not-found`, `session-ambiguous`: only a session of the registry is found; a live session
  outside it is not. Two open sessions with one name: designate one with `--session-id`.
- `self`: the target is the orchestrator session, or the process running the command, or one of its
  ancestors. The tool never closes the session it runs in. If the chain of processes cannot be read
  (no `/proc`, as outside Linux) the answer is `facts-unreadable`: the command
  cleans nothing there, and the human closes by hand.
- `session-active`: the session is working or waits for input; let it finish. `idle`, `done` and
  `stopped` are accepted.
- `not-linked-worktree`: the launch worktree is gone, or is the main worktree, or does not belong to
  the repository of the launch. `worktree-shared`: another live session works in that folder.
  `worktree-dirty`: uncommitted changes (an untracked file counts); handled in the session.
- `change-open`, `change-not-merged`: the merge request is open, or none was merged (with its merge
  commit). `not-integrated`: the tip of the branch is neither in `origin/<base>` nor the tip of the
  merged change. `other-work-not-integrated`: another worktree or branch the session made since its
  launch holds work that is not in `origin/<base>` or has uncommitted changes. All of these are
  handled in the session concerned (merge, commit, push); you do not force them.
- `protected-branch`: the branch is `main`, `master` or the base branch; it is never deleted.
- `cost-unreadable`: the transcript of the session cannot be read. A model with no price is **not**
  a refusal: the cost is then a lower bound, and the output says so.
- `stop-failed`: the stop command failed, or the session was still listed after 15 seconds, or the
  list could not be read. Nothing was removed; try again.
- `partial-cleanup` (exit 1): the session is stopped and `closed` is written, but git refused one
  removal. The output lists the gestures done and the ones left; a branch that is only behind the
  base branch is deleted by bringing the local base branch up to date, then `git branch -d`.
- `facts-unreadable`: a fact is missing or unreadable (the fetch, git, the forge, the list of the
  harness, a session the harness does not list). The guard fails closed; try again once the cause
  is gone.

With `--forge none` (accepted only for a local remote, and what a local remote implies when no
`--forge` is given) the change is **not judged**: `change-open` and `change-not-merged` are skipped, and the
output says so. `not-integrated` is **always** judged, and the tip of the branch must then be an
ancestor of `origin/<base>`: a squash merge is never recognized there, and the guard refuses
instead of guessing. The output is 8 lines at most; exit `0` closable or done, `1` refused or partial,
`2` invalid usage. Report the output as it is, with the cost line.

### Following the merge requests without polling

- **The forge watcher.** `forge-watch.mjs serve` is a small daemon that asks the forge about the
  subscribed changes and writes a verdict for each. The human starts it and supervises it (a
  foreground process, or a user service; the setup is in `docs/session-registry.md`): you do not
  start it and you do not install a service. If `wait` or the monitor report a **silent watcher**,
  say so to the human.
- **Who subscribes.** A launched session subscribes itself, by the instruction of its prompt suffix.
  You subscribe only for a change that has **no live session**: before closing a session whose
  change is not merged, or a change you opened yourself. Read your own name first
  (`orchestrator --json`, field `name`), then:
  `node <tool>/scripts/forge-watch.mjs subscribe --repo <worktree> --change <n> --until merged --subscriber <your name>`.
  The verdicts are `merged`, `failed`, `closed`, `not-found` and `expired`; the watcher only
  **reads**, it never merges and never arms a merge.
- **The monitor.** Run `node <tool>/scripts/monitor.mjs` as a **background** command, once your
  address is set. It prints its first batch of lines and **exits**: that output is what wakes you.
  Deal with the batch, then **start the monitor again at once**; otherwise it stays off, silently.
  The lines are `WATCHER <project> !<n> <verdict> ...` (a verdict addressed to you), `OPENED <name>`
  and `CLOSED <name>` (a session that appeared in, or left, the list of the harness) and
  `CONTEXT <n>k (threshold <s>k)` (your own context is above the threshold: run `/handover`). A
  report from a session wakes you by itself and does not need the monitor.
- **The overview.** `/overview` pastes the state on one page, with the same threshold.

## What to do with a verdict

A `merged` verdict says the change is merged; read its `state` on the forge before you act on it.
A `failed` verdict belongs to the session that opened the change: it fixes it and subscribes again.
The cost of a task (`node <tool>/scripts/task-cost.mjs <session id>`) is read **before** the
closing and quoted in your note to the human; it is a price at the public API rate, not a bill.

## Reminders

- **Validations and answers** to a session's questions are given **in that plan session**, by the
  human. The orchestrator explains; it relays only on request.
- Explicit target for every git gesture: `git -C <absolute path>`, and the forge CLI (`gh` or
  `glab`) with the repository named explicitly.
