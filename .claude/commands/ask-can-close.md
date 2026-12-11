---
description: "Answer \"can I kill THIS session?\": probe what this very session spawned (agents, worktrees, branches, merge requests, plans, notes) and give a verdict: safe to close, or the list of what is left and what to do about it."
model: sonnet
effort: high
allowed-tools: Read, Bash
---
<!-- Generated from setup/commands/ask-can-close.md — do not edit by hand. -->

# /ask-can-close: what does THIS session leave in flight?

Requested scope: $ARGUMENTS (empty = whatever this session touched)

You answer one precise question: **"can I kill this session, here, now, without losing
anything?"** This is not a status report on the repository: it is the inventory of what **this
session** spawned and what would die with it.

## The perimeter: what this session spawned, nothing else

Other sessions work in parallel on the same repositories, often in the **same checkout**. Their
work in progress (modified files, local branches, worktrees, merge requests) is **not at risk**
when this session dies. It is therefore **out of scope**: you do not report it, not even under a
"not mine" list. One exception: whatever **you** left in their space (a file you staged in a
shared index, a process you started) is still yours.

Hence two sources, and you need **both**:

- **the conversation** says what is *yours*: which files you wrote, which branches you created,
  which agents you dispatched, which merge requests you opened;
- **the disk and the forge** say whether it is *still in flight*: an agent report that announces
  a commit is worth nothing, `git log` is the authority.

Cross the two: the conversation alone lies about state, the disk alone lies about ownership. When
you doubt who owns an item, use two clues: its **modification time** (is it inside this session's
time window?) and `git reflog` (your own `checkout` and `commit` entries are there). If the doubt
remains, say so in one line ("to confirm") rather than attributing it.

You are **read-only**. You do not commit, merge, delete a worktree or kill a process. You
**observe** and you **propose**. If the user wants you to settle an item, they will tell you
afterwards.

## Natural triggers

Besides `/ask-can-close`, react to: "is anything still in flight?", "can we wrap up?", "can I
close the session?", "is there anything left?", "am I good to quit?", "can I kill it?".

## What "in flight" means

Seven families, in this order: the first three lose work, the next four leave a debt that someone
will find later without context. Each one is read **through the perimeter above**.

### 1. Work that is still running

- **Your** sub-agents and background tasks that have not finished (use the harness's own list of
  running sub-agents). A running agent you dispatched is work in progress that dies with the
  session. Peer sessions listed next to yours are not yours.
- The long-lived processes **you** started: dev servers, watchers, captures, benchmark runs.
  Identify them **by path or by log marker**, never with a broad `pgrep`: a pattern that is too
  greedy has already killed a service that was running.

### 2. Uncommitted work

`git status --short` in the worktrees **you** touched. Keep only **your** files, and tell apart:
- what is a deliverable (a plan, a capture, an asset);
- what is disposable (scratch space, `out/`, logs): ignore it, but **say so**.

A modified file you did not write belongs to another session: skip it, silently.

### 3. Committed but unpushed work

`git log origin/<branch>..<branch> --oneline` on **your** branches: a commit of yours that exists
nowhere else is the worst case, it disappears with the machine. And a **branch that was never
pushed never saw CI**: a gate only protects what is submitted to it.

Beware of the trap: `git log --branches --not --remotes` sweeps **all** local branches of the
repository, including those of other worktrees. It answers "what is unpushed here?", not "what
did I leave unpushed?".

### 4. Open merge requests

List them with the forge CLI, always with an **explicit repository**: `glab -R
<host/group/project> mr list` on GitLab, `gh -R <owner/repo> pr list` on GitHub (without `-R`
the tool targets the repository of the current directory, which may not be the one you mean).
Keep only **the merge requests this session opened**. For each one: is it waiting for a review,
for a human verdict, or just forgotten? Check the **pipeline** too (`glab -R <host/group/project>
ci list`, or `gh -R <owner/repo> run list`): a merge request that looks green while its pipeline
is red is a classic trap.

### 5. Plans, epics or work items left half-way

A `docs/plans/plan-*.md` with `status: in-progress`, a summary table with phases marked
`in progress`, an epic with a node that is not settled: **those this session opened or moved
forward**. Say **which phase** would resume.

### 6. Worktrees and branches you created

`git worktree list` and `git branch -a`, filtered to **your own**. A worktree or a branch that
belongs to another session is neither cleaned nor reported: others work in parallel on the same
repositories.

### 7. Notes not written

Work that closes without a note is work someone will redo. If **this session** settled something
non-trivial (a decision, a pitfall, a human verdict) and no file among the notes or memory files
your setup keeps carries it, that is an item in flight. Do not write it yourself here: flag it.

## The rule that overrides all the others

**Never touch the shared checkout or anyone else's branches.** A checkout has a single HEAD and a
single index: a `git checkout` inside it steals the branch from whoever already works there. Probe
with `git branch --show-current`, `git status --short`, `git reflog -3`; if the current branch is
not yours or if files you did not stage are staged, that is **someone else**: you repair nothing,
and you do not report it either.

## The verdict

Start your answer with **one** of these three, on a single line:

- **"Can close."**: nothing of yours in flight. Say in one sentence what was verified, so it does
  not read as a courtesy answer.
- **"N things in flight."**: the table below, most expensive first.
- **"Do not close now."**: something would be lost for sure (a running agent, an unpushed local
  commit). Say what, and the shortest way to save it.

Then, if N > 0:

| What | Where | Do we lose something? | What to do |
|---|---|---|---|

"Do we lose something?" is answered with **yes / no / to confirm**, not with a nuance. A clean,
already merged worktree can be deleted without risk: that is "no". An unpushed local commit:
"yes".

## What you do not do

- No repository status report: the question is "can I kill THIS session", not "is everything
  clean everywhere". What belongs to other sessions appears nowhere in your answer.
- No recap of the session: the user followed it, they want the state, not the story.
- No "all good!" without having probed: the `git status` at the start of the session is a stale
  photo one second later.
- No spontaneous cleanup, even an obvious one. The session may be resumed later, and a
  worktree deleted out of zeal sometimes takes with it an `out/` that nobody versioned.
