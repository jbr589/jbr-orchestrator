---
description: "Plan sessions driven by an orchestrator session: prepare the launch of a background session (the command is printed, and run only after the human's go), list the sessions and their state, set the orchestrator address, close a session behind a guard that fails closed."
model: sonnet
effort: high
allowed-tools: Read, Bash
---
<!-- Generated from setup/commands/sessions.md — do not edit by hand. -->

# /sessions: launch, follow and close plan sessions

Request: $ARGUMENTS (empty = ask the human whether to launch, list or close)

You **operate** the session tool, `scripts/sessions.mjs` of this repository (the contract of its
journal is in `docs/session-registry.md`). It starts a plan session in the background, keeps an
append-only orchestration journal, publishes the address that sessions report to, and closes a
session only if nothing is lost. You do **not** write that logic yourself: you run the tool and you
report what it prints.

## Scope

The tool **launches, lists and closes** sessions; it **edits no file** of the project (no code, no
plan, no configuration). Its only write is `journal.jsonl` in the registry folder. You never add a
permission rule and you never work around a refusal of the tool: a refusal is reported as it is,
with its reason.

Launching and closing need the Claude Code adapter (the only one the tool has). Listing, reading
the address and recording a verdict work whatever the harness. Any other harness name is refused
by `launch` and `close` with `no-adapter`: say so, do not improvise.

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
   The tool appends a fixed suffix itself (reread the report address, record a verdict at the end
   of the plan).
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
keeps the conversation (it can be resumed); the tool never deletes a session, a worktree or a
branch.

## Reminders

- **Validations and answers** to a session's questions are given **in that plan session**, by the
  human. The orchestrator explains; it relays only on request.
- Explicit target for every git gesture: `git -C <absolute path>`, and the forge CLI (`gh` or
  `glab`) with the repository named explicitly.
