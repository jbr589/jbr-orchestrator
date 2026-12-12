---
description: "Hand over the orchestrator session: collect verified facts (sessions of the harness, journal, merge requests, plan statuses), write a dated handover file in the current repository, and print the sentence that starts the next session, without closing or launching anything."
model: sonnet
effort: high
allowed-tools: Read, Write, Bash
---
<!-- Generated from setup/commands/handover.md — do not edit by hand. -->

# /handover: hand the orchestrator role to a fresh session

Name of the next session: $ARGUMENTS (empty = ask the human for it before writing anything)

You **hand over** the orchestrator role: you gather what is true right now, write it in a handover
file that a fresh session can read cold, and tell the human how to start that session. You are a
**writer of facts**, not a decision maker: you decide nothing, you close nothing, you launch nothing.

The handover has six sections. Use them, do not invent others.

## Rules

- **No invented fact.** Every line of the sections "done", "open sessions" and "waiting for the
  human" comes from a collection made **now**. A fact you could not check is written "not verified"
  (with the reason in a few words): never asserted, never copied from an earlier handover.
- **Confined writes.** You write one file: the handover, under `.magcc/` of the current repository
  (an absolute path; create the folder if it is missing). Nothing else: no code, no plan, no journal
  line of your own. Two side effects, and only two: what the session tool writes itself when you
  read with it (`status` records the state changes it sees, that is its contract), and the
  remote-tracking refs that `git fetch` updates (collection point 4). If `.magcc/` is not ignored by
  git in this repository (`git -C <absolute path> check-ignore -q .magcc`), say so to the human
  instead of editing the ignore file.
- **Nothing closed.** You close no session, stop no process, delete no worktree or branch. The
  outgoing session stays open until the human says otherwise; the handover says so.
- **No relayed approval.** Never write "the human approved X" unless you read it yourself in this
  conversation. What belongs to the human (publication, spending, secrets, marking a plan `done`,
  gates, the go to launch) goes to "waiting for the human", worded as **awaited**, never as done.
- **Explicit git and forge targets.** Every git command carries `git -C <absolute path>` (never the
  inherited working directory). The forge is read with the CLI that matches the remote, with the
  repository named explicitly: `gh -R <owner>/<repo> ...` or `gh api repos/<owner>/<repo>/...` for
  GitHub, `glab api --hostname <host> "projects/<url-encoded path>/..."` for another host. Reads
  only (GET); no mutation.

## 1. Collect the facts (before writing a line)

`<tool>` is the absolute path of the repository that carries `scripts/sessions.mjs`. Run these,
read the outputs, keep them for the writing.

1. **Journal and orchestrator address**:
   ```bash
   node <tool>/scripts/sessions.mjs status --json
   node <tool>/scripts/sessions.mjs list --json
   node <tool>/scripts/sessions.mjs orchestrator --json
   ```
   Do not assume the outgoing session is "you": cross-check the address (exit code 1 when none is
   set) with the live sessions of the harness in `status --json`, and keep the name and ref of the
   **outgoing** orchestrator only when both agree. Address missing or sources disagree: write
   "outgoing session not verified" in the header and **tell the human** in your final message.
   `status` also marks the live sessions that are not in the journal (`unmanaged`): carry them as
   they are.
2. **Sessions the journal does not know** (opened by hand): `status --json` lists the live ones. If
   it cannot read the list of the harness, write the sessions section from the journal alone and mark
   "harness list not verified".
3. **Merge requests and publications**: list them with the forge CLI, do not trust the memory of
   the conversation. Bound the listing to the date of the **latest handover present** in `.magcc/`
   (from its file name; none: "bound not verified", say so). Then, for each number you plan to write
   in "done" or "open sessions", **read it again** on its own (fields `state`, merge status, head
   commit, merge date). A "merged" announced by a merge command is not a reading of `state`. A tag
   you cite: `git -C <absolute path> ls-remote --tags <remote>`. A release or pipeline you cite: read
   it with the forge CLI. A publication you could not read back: "not verified".
4. **Plan statuses**: read the frontmatter of each cited plan **on the remote base branch**, not in
   a local copy: `git -C <absolute path> fetch origin <base>`, then
   `git -C <absolute path> show origin/<base>:<path of the plan>`. A local copy that differs is not
   the status: say so in "done".
5. **Files of the repository that carry the queue** (a to-do list, a note of defaults taken, the
   previous handovers in `.magcc/`): read them if they exist, and write "file absent" otherwise;
   reconstruct nothing from memory. Take from earlier handovers only the rules and traps that are
   **still true**: point to them, do not copy them.
6. **This conversation**: what the orchestrator did today (launches, merges, gestures handed to
   the human). It is a **lead**, not a proof: every item you keep goes back through points 1 to 4.

Give heavy reading (many plans, many merge requests) to **one** well-briefed reading agent at
most, never to check your own work.

## 2. Write `.magcc/handover-<YYYY-MM-DD>.md`

Take the date with `date +%F` and tell the human which one you retained. **Never overwrite**: if
`.magcc/handover-<date>.md` already exists (`test -e`), several handovers happened the same day:
write `.magcc/handover-<date>-2.md`, then `-3`, and so on, keeping the first free name. Say the
**retained path** to the human, in absolute form.

Title: `# Handover, <date> to <next_name>`; one line that names the outgoing orchestrator (name,
ref) and says whether it stays open (it can answer a question about history) or will be closed,
**without** closing it. Then the sections, in this order:

**1. First steps, in order**: what the next session does first, numbered, runnable as written.
1. **Set the address**: `node <tool>/scripts/sessions.mjs orchestrator --set --name "<next_name>"`
   (run it again at every rename). It only works once the name of the new session is **not shared**
   with an open session: the tool refuses an ambiguous name. So the next session carries a name
   **distinct from the outgoing session's**, or the outgoing session is closed first. Write that in
   the step.
2. **Watch the sessions**: `node <tool>/scripts/sessions.mjs status` at the pace the plan runs
   need, and read each report that arrives.
3. **Resumes**: for each session of section 4 marked "to resume", the resume command of the harness
   (for Claude Code, `claude --resume <session id>`, the id read in `status --json`); say which ones
   to resume **now** and which wait for a go.
4. **Brief to the human**, ten lines at most: what moved, what is blocked, what awaits their
   decision (section 5).
5. **Lifting pauses**: the pauses in force (runs suspended, work frozen by a cap or an embargo) and
   the exact condition of each lifting. A pause whose condition you do not know: "not verified".

**2. Role and rules**: the role in three or four lines (check every report against the forge, clean
merged worktrees and branches, keep the notes of the project, prepare the prompts of the sessions
to launch, answer concisely with a recommendation, stay light and hand heavy reading to an agent). Then
**point to** the rules of the repository and to `docs/session-registry.md`; for launching and
closing a session, point to `/sessions`, do not copy its contract. Copy only the **hard
constraints**, because a handover that misses them costs a lot: what the repository's own rules
say must never be published, never deleted or never done without the human; the gestures that
belong to the human; the embargos and caps in force **that are still true**. Add, in one line each,
the traps met since the last handover **if** you saw them in this conversation.

**3. Done (verified)**: what was delivered since the last handover, in grouped bullets
(publications, closed plans, fixes, ready plans, infrastructure). Each bullet carries its short
proof: merge request number and the state you read, commit, plan status read on the base branch.
What the collection could not confirm: "not verified", with what is missing.

**4. Open sessions at the time of the handover**: a **table** `Session | State | Resume`. One row
per live session of the harness, hand-opened ones included, with the exact name and the state read
today; "Resume" says what it waits for and from whom, and the resume command when it is to be
resumed; sessions outside the journal are marked. Sessions closed since the last handover go below,
one line, "nothing to do" (source: `list --json`, entries in the `closed` state; otherwise "not
verified"). A session whose state could not be read: "not verified".

**5. Waiting for the human**: the gestures that are theirs (plans to mark `done`, gates, the go to
launch, spending, review of the defaults that were taken), one bullet each, with the session or plan
concerned. Nothing is written as decided if they did not say so in this conversation or in a file
they validated.

**6. Next actions**: the work order of the next session, numbered: the queue you read (point 5)
**filtered by what you verified** (an action whose condition has fallen is written "obsolete" with
the reason, not silently removed), plus the end-of-day additions. An action that depends on the
human's go says so.

## 3. What you print to the human

Compact: the retained path of the handover (absolute), the number of sections, the list of the
"not verified" facts (what to look at first), then:

1. **The sentence that starts the next session**, to type in a fresh session named `<next_name>`:
   `Read <absolute path of the handover> and apply its first-steps section.`
   (For Claude Code, a way to open it: `claude -n "<next_name>" -- "<that sentence>"`, from the
   repository.) You open no terminal tab and write no launcher.
2. **The reminder of the address**: the new session runs `orchestrator --set --name "<next_name>"`
   itself, and only with a name **distinct from the outgoing session's** (or after the outgoing one
   is closed); otherwise the tool refuses with `name-ambiguous`.

Then, in two lines: the outgoing session is **not** closed (closing it is done on the human's
request, after `/ask-can-close` in the session concerned and `close <name> --check`), and, when
no name was given, you asked the human for one first and proposed one that no live session of
section 4 carries.
