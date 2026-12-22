# Session registry

The session hooks keep a small **registry**: one JSON file per harness session, saying when the
session was opened, whether it ended, and which things it produced (ideas, plans, merge requests,
worktrees, branches). Other tools can read it; `scripts/sessions.mjs list` is the reader this
repository ships. The same folder also holds an append-only **orchestration journal**
(`journal.jsonl`), written by the other commands of `scripts/sessions.mjs` and by one more hook,
which tracks the sessions that an orchestrator session launched and closes. Everything below
describes the formats and what the tool does with them. The forge watcher and the monitor, which
spare the orchestrator from polling, keep their own files in a separate state folder: see "Forge
watcher" and "Monitor" below.

## Where it lives

The registry is a folder of files, one per session:

- `MAGCC_SESSIONS_DIR` when the variable is set;
- otherwise `.magcc/sessions` inside the user's home folder.

The variable is read again on every call, and every `scripts/sessions.mjs` command takes `--dir <folder>`
to override both. The folder may hold other files too, the journal among them: readers of the
entries only look at `*.json` files and ignore the rest.
On POSIX, new registry directories are private (`0700`) and newly written entries and new
journals are owner-only (`0600`). Existing directory and journal modes are preserved.

## One file per session

The file name is `<key>.json`. The key comes from the hook payload: the harness's `session_id`
with every character outside `[A-Za-z0-9_-]` replaced by `_`; when the payload has no
`session_id`, the process id of the hook's parent process.

## Fields

| Field | Meaning |
|---|---|
| `sessionId` | The key (the sanitized `session_id`, or the parent process id). |
| `pid` | Process id of the **parent** of the hook process, as an integer. |
| `cwd` | Working directory from the payload (kept as given, even empty), otherwise the hook's own. |
| `startedAt` | ISO-8601 time of the latest opening (renewed when the session is resumed). |
| `status` | `open` or `ended`. |
| `endedAt` | ISO-8601 time of the end (absent while the session is open). |
| `artifacts` | List of `{ type, ref, at }`, see below. |
| `artifactsIncomplete` | Present and `true` when the list overflowed or a branch/worktree ref could not be stored exactly. |

## Life cycle

- **Start** (`session-start` hook): creates the file with `status: open`. When the session is
  resumed, the existing file is reopened: `pid`, `cwd`, `startedAt` and `status` are renewed,
  `endedAt` is dropped, and the `artifacts` are **kept**.
- **During the session** (`artifacts-detect` hook, after a tool call succeeds): appends the
  artifacts it recognizes.
- **End** (`session-end` hook): sets `endedAt` and `status: ended`. If no file exists (the start
  was never seen), a minimal one is written.

No hook ever blocks the session: they all exit 0.

## Artifacts

Each artifact is `{ type, ref, at }`: `at` is the ISO-8601 time of detection, `ref` identifies the
thing, and `type` is a **closed vocabulary**:

| `type` | `ref` | Detected from |
|---|---|---|
| `idea` | file name without extension, `idea-<slug>` | a write to `docs/ideas/idea-<slug>.md` (the written path must contain `/docs/ideas/`, as the absolute paths a harness reports do) |
| `plan` | `plan-<slug>` (both files of a plan give the same `ref`) | a write to either file of a plan in `docs/plans/` (same path rule) |
| `mr` | URL of the merge request or pull request | `glab mr create`, `git push -o merge_request.create` or `gh pr create`, when the output contains that URL |
| `worktree` | path given to the command | `git worktree add` |
| `branch` | name of the new branch | `git switch -c`, `git checkout -b` |

`mr` covers both merge requests and pull requests. Entries are de-duplicated on `type` and `ref`.
The public reader also accepts `adr` (architecture decision record) and `board` (board reference)
from other producers. The shipped hook emits the types in the table. Any other type is
**discarded with a warning**. Artifacts are only added to
an entry that already exists: a session whose start was never seen collects none.
Refs are stripped of surrounding whitespace, have control characters replaced, and are limited to
2048 characters. At most the 100 newest artifacts are retained. The closing guard refuses to act on
an incomplete history rather than assuming it has seen every branch, worktree or later activity.

## Writes are atomic and fail-open

A file is written to a unique neighbor file and then renamed over the target, so a reader never
sees a half-written entry. An I/O error in a hook never fails the session: the entry is simply
missing or stale.

## Targets and losses

- **Claude Code**: all three hooks, so entries and artifacts.
- **pi**: `session-start` and `session-end` only, so entries **without artifacts**.
- **opencode**: no entry at all (the harness has no end-of-session event the hooks could use).

## Reading it: `scripts/sessions.mjs list`

```
node scripts/sessions.mjs list [--json] [--dir <dir>] [--harness <id>] [--config <file>]
```

Node 24 or later, no dependency, **read-only**: it launches and closes nothing, and the only process it starts is the read-only listing of the harness. `--dir` overrides
the folder described above. It reads every `*.json` file there and derives a `display` value:

| `display` | When |
|---|---|
| `ended` | `status` is `ended`. |
| `alive` | `status` is `open`, a process answers a liveness probe (see below), and `startedAt` is at most 24 hours old. |
| `unknown` | anything else: `open` with no process that answers, or an older start, or a `status` outside the vocabulary (with a warning). |

How the process that answers is found. On Claude Code, `list` asks the harness for its running
sessions (read-only) and joins that list to the entries by `sessionId`, never by process id: an
entry is `alive` when the harness lists that same session with a process id that answers. The `pid`
recorded in the entry is then left aside: it belongs to the parent of the hook process, which on
Claude Code is a throwaway shell. Without an adapter for the harness, or when its list cannot be
read, `list` falls back on the `pid` of the entry, in silence (no `warning:` for a user who has no
harness installed). That fallback has a limit: the recorded `pid` is a parent of the hook, not
necessarily the harness, so on a harness that starts hooks through a throwaway shell an open
session shows as `unknown`. Read `unknown` with `status: open` as "open, liveness not known". With
`--harness none`, `list` starts no process at all and uses the fallback. The `pid` printed by
`list --json` is always the one of the entry; the process id the harness reports appears in
`status --json` only.

Unreadable entries, entries that are not an object and entries without a `sessionId` are skipped with a `warning:` line on the
error output; so is an artifact that is malformed or outside the vocabulary (the artifact is
dropped, the session is kept). Sessions are sorted with `alive` first, then by `startedAt`, newest
first, then by `sessionId`. A missing folder is not an error: it lists no session.

Exit codes: `0` on success (including an empty or missing folder), `1` on a
[configuration refusal](configuration.md), `2` on a usage error.

Text output: one line per session, `<display> <sessionId> <cwd>`, followed by ` [<n> artifacts]`
when the session has at least one artifact (the word stays plural); a missing `cwd` prints `-`.
An empty or missing folder prints `(no session)`. On the fixture folder `test/fixtures/sessions/cli`:

```console
$ node scripts/sessions.mjs list --dir test/fixtures/sessions/cli
ended cli-ended /work/beta [2 artifacts]
unknown cli-stale /work/alpha
ended cli-nocwd - [1 artifacts]
```

With `--json`, the same sessions as an object indented by two spaces; `status` is the raw value
found in the file, and `pid`, `cwd`, `startedAt` and `endedAt` are `null` when absent or of the
wrong kind:

```console
$ node scripts/sessions.mjs list --json --dir test/fixtures/sessions/cli
{
  "dir": "test/fixtures/sessions/cli",
  "sessions": [
    {
      "sessionId": "cli-ended",
      "status": "ended",
      "display": "ended",
      "pid": 2147483646,
      "cwd": "/work/beta",
      "startedAt": "2026-02-02T09:00:00.000Z",
      "endedAt": "2026-02-02T09:30:00.000Z",
      "artifacts": [
        {
          "type": "idea",
          "ref": "idea-a",
          "at": "2026-02-02T09:05:00.000Z"
        },
        {
          "type": "branch",
          "ref": "feat/a",
          "at": "2026-02-02T09:06:00.000Z"
        }
      ]
    },
    {
      "sessionId": "cli-stale",
      "status": "open",
      "display": "unknown",
      "pid": 2147483646,
      "cwd": "/work/alpha",
      "startedAt": "2026-01-10T09:00:00.000Z",
      "endedAt": null,
      "artifacts": []
    },
    {
      "sessionId": "cli-nocwd",
      "status": "ended",
      "display": "ended",
      "pid": null,
      "cwd": null,
      "startedAt": "2026-01-05T09:00:00.000Z",
      "endedAt": "2026-01-05T09:10:00.000Z",
      "artifacts": [
        {
          "type": "plan",
          "ref": "plan-b",
          "at": "2026-01-05T09:05:00.000Z"
        }
      ]
    }
  ]
}
```

## Orchestration journal

The entries above say what a session did. The **orchestration journal** says what an orchestrator
session launched, how those sessions went, and what was decided about closing them. It is one
file, `journal.jsonl`, in the registry folder (same resolution as above: `--dir`, then
`MAGCC_SESSIONS_DIR`, then `.magcc/sessions` in the home folder). It is **append only**: one JSON
object per line, never rewritten, never deleted by the tool. It has no `.json` extension on
purpose, so readers of the entries do not mistake it for one.

### Fields

Every line carries `schema` (always `1`), `ts` (ISO-8601 UTC) and `event`. The other fields are
present when they apply; a field that is not in this table is never written.

| Field | Meaning |
|---|---|
| `schema` | Version of the contract, `1`. |
| `ts` | Time the line was appended. |
| `event` | What happened, see below. |
| `name` | Name of the session. Required: a line without a name is dropped. |
| `ref` | Short id of the session in the harness, when known. |
| `sessionId` | Full session id, when known. It is what joins the journal to the entries and to the harness list. |
| `pid` | Process id of the session as the harness reported it, when known. |
| `plan` | Absolute path of the plan the session was launched for (`launched`). |
| `repo` | Absolute path of the repository (`launched`). |
| `worktree` | Absolute path of the worktree of the launch (`launched`), or of the worktree that was removed (`cleaned`). |
| `sessionNumber` | Number of the session, an integer of 1 or more (`launched`): `S<n>` is its address in the thread. Absent on a session launched before numbers existed. |
| `harness` | Adapter ID on `launched`: `claude-code` or `opencode`. Older entries and implicit Claude Code background launches can omit it (absent means `claude-code`); a value outside the table is dropped with a warning. The thread names these harnesses `claude` and `opencode`. |
| `launcherSessionId` | Session id of the session that ran `launch`, when the command ran inside a session (`launched`); absent otherwise. |
| `tmux` | On `window`: `{ socket, server_pid, server_started, window_id, pane_id }`. `socket` is the configured server name; PID and start time are positive integers; window and pane are tmux IDs such as `@7` and `%8`. |
| `state` | One of `working`, `blocked`, `idle`, `stopped`, `done`, `failed`, `closed`, `unknown`. |
| `branch` | On `cleaned`: the local branch that was deleted (absent when it was not deleted). On `closed` (stop options of `close`): the branch of the launch worktree. On `assigned`: the branch that was assigned. |
| `cost` | `{ durationMs, costUsd, lowerBound }` of the task, on `cleaned` only: see "Task cost". |
| `partial` | `true` when a removal failed after the session was stopped, `false` otherwise, on `cleaned` only. |
| `reasons` | List of refusal reasons, on `close-refused` only. |
| `verdict` | `closable`, `remaining` or `pushed` on `verdict`; `done`, `blocked` or `question` on `report` (the `Verdict:` of the report). |
| `proposal` | The id of a proposal, `p-<8 hex>`: on `launched` when the session came from a proposal, on `proposal-withdrawn`. |
| `mode` | How a `closed` line was stopped when it was not the plain guard: `work-pushed`, `relieved` or `forced`. |
| `relievedBy` | Name of the session that took over, on a `closed` line of mode `relieved`. |
| `sha` | On `closed` of the stop options: the head (40 hexadecimal digits) of the launch worktree. On `report`: the `SHA:` as written (7 to 40 digits). |
| `left` | On `closed` of the stop options: what the stop left in place, `[{ type: worktree\|branch, target }]` (20 items at most). |
| `lifted`, `reason` | On `close-forced`: the refusals that `--force` lifted (a subset of the three liftable ones) and the free-text reason (scrubbed, 300 characters at most). |
| `change`, `integration` | On `report`: `{ project, number }` of the change and `{ old, merge }` of a local integration, as the report gave them (never written when the report did not give them). |
| `to` | Destination of a message, on `report` only. |
| `summary` | First line of the message, scrubbed, at most 200 characters, on `report` only. |
| `detail` | Absolute path of the file that a `report` command named after `Detail:`, on `report` only. |

### Events and who writes them

| `event` | Written by | When |
|---|---|---|
| `launched` | `launch --confirm` | a managed session was launched (`proposal` when it came from `launch --proposal`) |
| `window` | `open`, `launch --confirm`, `resume --confirm` | a tmux window was created for a registered session; both `name` and `sessionId` are required |
| `orchestrator` | `orchestrator --set` | the address that sessions report to was set or changed (`name`, `ref`, `sessionId`, `pid`) |
| `state` | `status` | the state of a launched session changed since the last line that recorded it, or the harness now lists a session that was launched without a session id |
| `verdict` | `verdict` | a plan session recorded that it can be closed (`closable`), that something remains (`remaining`), or that its work is pushed and a merge is pending (`pushed`) |
| `assigned` | `assign` | a worktree or a branch was assigned to a session (`worktree`, `branch`); `close` judges it with the rest |
| `proposal-withdrawn` | `withdraw` | a pending proposal was retired (`name`, `proposal`) |
| `close-forced` | `close --force` | the guard was lifted for the refusals in `lifted`, for `reason`; written before the `closed` line it explains |
| `close-refused` | `close` | the guard refused; `reasons` says why (not written by `--check`) |
| `closed` | `close`, `close-batch --confirm`, `close-and-clean` | the session was stopped after the guard accepted; the stop options of `close` add `mode`, `branch`, `sha` and `left` (and `relievedBy`) |
| `cleaned` | `close-and-clean` | the worktree and the local branch of a closed session were removed (`worktree`, `branch`, `cost`, `partial`); written once `closed` is, with only the gestures that worked |
| `report` | the `report` command, the `report-detect` hook | a launched session reported to its launcher or to the orchestrator (`report`, with `verdict`, `change`, `sha` and `integration` when the report gave them), or sent a message to another session (the hook) |

`list` writes nothing. `orchestrator --set` writes no `state` line.

### Session numbers and the sender of the thread

Every session that `launch --confirm` starts gets a **number**, written on its `launched` line as
`sessionNumber`. `S<n>` is the address of the session in the thread (see `docs/thread.md`); `S0` is
the role of the orchestrator and is never a number. The rules:

- **How it is given.** `n` is the largest `sessionNumber` of the journal or the high mark, plus one.
  The journal is read again, the number worked out, the line appended and the mark written under one
  exclusive lock, so that launches at the same moment never get the same number. A number is never
  given twice: the mark covers a journal that was cut back or moved.
- **Where the lock and the mark live.** Under the **state folder** of the tool, in
  `sessions/number.lock` and `sessions/number.high` (the state folder is `MAGCC_STATE_DIR`, else
  `$XDG_STATE_HOME/jbr-orchestrator`, else `~/.local/state/jbr-orchestrator`). The registry folder
  keeps holding `journal.jsonl` and the entries of the hooks, nothing else. The lock is taken for
  a few milliseconds, waits at most 5 seconds, and is taken over when its process is dead or it is
  older than 30 seconds; a lock that stays taken is refused (`number-lock-busy`) **after** the
  session was started, and the message says that the session runs unregistered.
- **Additive fields.** `sessionNumber`, `harness` and `launcherSessionId` are new keys of the
  `launched` line; a reader that does not know them ignores them.
- **A session launched before numbers existed** has no number: it is refused as a sender of the
  thread (`sender-unnumbered`).

**How the thread finds who is writing.** Never from an option: from the journal.

| Caller | Found by |
|---|---|
| a Claude Code session | `CLAUDE_CODE_SESSION_ID`, matched to the `sessionId` of a `launched` line |
| an OpenCode session | the real top folder of the git worktree of the current folder, matched to the `worktree` of exactly one **open** OpenCode session (two of them: `sender-ambiguous`) |
| the orchestrator (`S0`) | a session id that is on **any** `orchestrator` line of the journal (the lineage: an older orchestrator keeps the role and signs `S0` with its own id) |

A session is **open** until a later `closed` line matches it.

**A `launched` line without a `sessionId`.** The harness may be slow to list a new session, and
then `launch` records the line without the id (and says so). Such a session finds its sender
identity in one of two ways, and refuses with `sender-unresolved` otherwise:

1. **`status` records the id.** As soon as the harness lists the session, `status` appends a
   `state` line that carries the `sessionId` and the same `ref` as the `launched` line, even when the
   state did not change; the thread binds the id to the session through that `ref`.
2. **The hook entry names the session.** The entry `<sessionId>.json` of the registry folder, when it
   carries a `name` field equal to the name of exactly one open Claude session launched without an
   id, binds that id to the session (two such sessions: `sender-ambiguous`). The public
   `session-start` hook does **not** write a name today, because the harness does not give one to a
   hook: this way only serves entries written by other tooling.

The message of `sender-unresolved` names the repair: run `sessions.mjs status` once the harness
lists the session. Identity is not authentication: it only tells honest sessions apart.

### Closed vocabularies

`event`, `state`, `verdict` and the refusal `reasons` are closed. A value outside its table is
never kept as is: a line with an unknown `event` or `verdict` is dropped with a `warning:` line on
the error output, an unknown `state` is recorded as `unknown`, an unknown reason is dropped from
`reasons`. A reader ignores a line whose `event` it does not know, and a line that is not a JSON
object. On a `cleaned` line, a `cost` that is not `{ durationMs >= 0, costUsd >= 0, lowerBound: boolean }`
and a `partial` that is not a boolean are dropped from the line, with a `warning:`, never cast.

There are 27 reasons. The first twelve are the refusals of `close`; the twelve after them are
added by `close-and-clean` (its guard is a separate one, described under `close-and-clean`); the
last three belong to the options of `close`. The vocabulary is one: any of the 27 is accepted in
`reasons`, and a twenty-eighth is dropped.

The reasons of `close`:

| Reason | Meaning |
|---|---|
| `not-registered` | the session is not in the journal: the tool only closes what it launched |
| `session-active` | the session is still working or waiting for input |
| `state-unreadable` | its state could not be read (being stopped?) |
| `plan-not-done` | the plan is not `done` on the base branch |
| `change-open` | a merge or pull request of the session is still open |
| `worktree-dirty` | a worktree of the session has uncommitted changes |
| `unpushed-commits` | a branch of the session has commits that are not pushed |
| `unknown-branch` | the working branch could not be identified |
| `verdict-missing` | no verdict was recorded |
| `verdict-remaining` | the last verdict says something remains |
| `verdict-stale` | the verdict is older than some later activity (commit, artifact, resumed work) |
| `facts-unreadable` | a fact the guard needs could not be read (git, forge or plan unreachable) |

The reasons added for `close-and-clean`:

| Reason | Meaning |
|---|---|
| `session-not-found` | no session of the registry has that name (or that `--session-id`) |
| `session-ambiguous` | several open sessions have that name: designate one with `--session-id` |
| `self` | the target is the orchestrator, or the process running the command, or one of its ancestors |
| `not-linked-worktree` | the launch worktree is gone, is the main worktree, or is not a linked worktree of the repository of the launch |
| `worktree-shared` | another live session has that worktree (or a folder inside it) as its working folder |
| `protected-branch` | the branch of the worktree is `main`, `master` or the base branch |
| `change-not-merged` | no merged change with a merge commit was found for the branch |
| `not-integrated` | the tip of the branch is neither in `origin/<base>` nor the tip of the merged change |
| `other-work-not-integrated` | another worktree or branch born since the launch (even one of another session) is not integrated or not clean |
| `cost-unreadable` | the transcript of the session cannot be read |
| `stop-failed` | the session could not be stopped, or was still listed after the wait |
| `partial-cleanup` | the session is stopped, but a removal was refused by git |

`session-active`, `worktree-dirty`, `change-open` and `facts-unreadable` are shared with `close`.

The reasons added for the options of `close` (`--relieved-by`, `--force`):

| Reason | Meaning |
|---|---|
| `successor-not-found` | no registered open session has the name given to `--relieved-by` |
| `plan-different` | the successor works on another plan than the outgoing session |
| `attribution-doubtful` | several worktrees or branches could belong to the session, and none was assigned (liftable by `--force`) |

`--force` lifts exactly three reasons, in this order: `worktree-dirty`, `other-work-not-integrated` and
`attribution-doubtful`. Every other reason refuses whatever the reason given.

### The `report-detect` hook

A launched session reports to the orchestrator by sending it a message with the messaging tool of
its own harness; the tool does not name or wrap that tool. The `report-detect` hook (after a tool
call, **Claude Code only**) recognizes such a message by the **shape** of the call, a destination
and a message text, never by a tool name. When the sender is a session that the journal says was
launched, and is not the orchestrator itself, it appends a `report` line: the session `name`, the
destination in `to`, and the first non-empty line of the message in `summary`. Both are scrubbed
(known key and token formats, credentials, home folders and e-mail addresses) before being cut at
200 characters. It is a sensor: it never blocks, any error is swallowed and it exits 0, and it imports
nothing from the tool so a copy of the hook alone keeps working. On a harness without that call
shape or without the hook, no `report` line is written; the orchestrator then reads the artifacts
of the session and the status of its plan instead.

## Managed sessions

`scripts/sessions.mjs` starts and stops sessions as well as reading them. Node 24 or later, no
dependency. Exit codes: `0` done, `1` refused or failed, `2` usage error. A refusal prints
`Refused (<code>): <message>` on the error output and exits 1; the codes are named below.

### Harnesses and forges

A **harness adapter** builds command lines and interprets harness-owned data. The **Claude Code** adapter lists sessions with
`claude agents --json --all`, starts one with `claude --bg -n <name> ...`, stops one with
`claude stop <ref>`, and reads the permission mode from the user settings, then from those of the
repository of the tool.

| Harness | `launch`, `close` and `close-and-clean` | `list`, `verdict`, `orchestrator` |
|---|---|---|
| Claude Code | background launch and cleanup; tmux launch and graceful close | supported |
| OpenCode | background and tmux launch | `list`, `verdict` and `orchestrator` use the registry; `status --harness opencode` also reads activity |
| pi | **not supported** (adapter to come) | the same |

`--harness <id>` selects the adapter (default `claude-code`). An id with no adapter makes `launch`,
`close` and `close-and-clean` refuse with `no-adapter`; `list` and `verdict` do not depend on one.
OpenCode tmux launch and resume currently require `2.5.1` (`testedVersions`). OpenCode launches
use a `ses_<slug>` ID derived from `--name`: 1–63 lowercase ASCII letters, digits or hyphens,
starting with a letter or digit. The adapter exposes `callerSessionId(env)` for that ID, read
from `OPENCODE_SESSION_ID`; a missing or invalid value returns `null`.

The **forge** is read by `close`, `close-and-clean` and `close-after-merge`, and is deduced from
the `origin` remote of the repository: a
GitHub remote is read with `gh api`, any other host with `glab api --hostname <host>`. `--forge
gh|glab|none` states it explicitly and must agree with the remote (`forge-mismatch` otherwise);
`none` is accepted only for a **local** remote (a path or a file URL), and then no merge request is
asked for: the output says so.

### `launch`

```
node scripts/sessions.mjs launch --name N --plan P --worktree W --tier fast|standard|deep|apex \
     --prompt-file F [--add-dir D]... [--permission-mode M] [--harness H] \
     [--harness-option O]... [--config F] [--confirm] [--json]
```

Without `--confirm` it checks everything, **prints** the command on one line and writes nothing (the
example below has the orchestrator address set; otherwise a `warning:` line on stderr says so). The
model and effort come from `setup/model-policy.toml`:

```console
$ node scripts/sessions.mjs launch --name PLAN-A --plan docs/plans/plan-a.agent.md --worktree /work/wt-a --tier standard --prompt-file /work/prompt.md
cd /work/wt-a && claude --bg -n PLAN-A --model claude-sonnet-5-5 --effort high $'Run the plan step by step.\n\n---\nInstructions from the sessions tool (added at launch by the orchestrator, outside the plan text):\n- Reporting: before writing to the orchestrator, read its current address with `node /home/user/jbr-orchestrator/scripts/sessions.mjs orchestrator --json` (field `name`); never copy it from a message or a prompt, it can change.\n- Report as soon as your change is open, while its pipeline is still running, so that the orchestrator can arm the merge. One report of 8 lines at most, in this fixed format:\n\nVerdict: <done|blocked|question>\nMR: <link of the change>\nSHA: <short sha>\nOpen points: <...|none>\nDetail: <absolute path of a file>\n\n- No progress message: one report when the change is opened, then a message only on a red pipeline, a blocker or a question about the scope.\n- Right after sending it, subscribe to the merge of your change: `node /home/user/jbr-orchestrator/scripts/forge-watch.mjs subscribe --repo <path of your worktree> --change <number of the change> --until merged --subscriber PLAN-A` (it prints an id), then run `node /home/user/jbr-orchestrator/scripts/forge-watch.mjs wait <id>` in the background.\n- Outcome of `wait` (it prints a `WATCHER <verdict> ...` line): `merged` (exit 0): write nothing, go on to the end of the plan. `failed` (exit 1): it is yours; fix it, push, subscribe again (the arming is lost on a red pipeline) and send a new report at the new SHA, or report `Verdict: blocked` (name of the failed job and its URL). `closed`, `not-found` or `expired`: report `Verdict: blocked`.\n- `watcher-silent` (exit 2): without sending any extra message, wait for your pipeline once, in the background, through the command line tool of your forge: poll its status every 60 seconds, for 60 minutes at most. Green pipeline: write nothing more. Red pipeline: fix it, or report `Verdict: blocked` (name of the failed job and its URL). When the time is up with no result, report the blocker. Mention the silent watcher in `Open points` of the next report due.\n- If `subscribe` is refused, say so in `Open points` of the report.\n- End of plan: run `/ask-can-close`, then record the verdict with `node /home/user/jbr-orchestrator/scripts/sessions.mjs verdict --name PLAN-A --closable` (or `--remaining` if something is left). Without a recent verdict, the orchestrator cannot close you.\n- Do not close yourself: the orchestrator closes you after its guard; your questions and approvals stay in this session.\n'
```

With `--confirm` it starts the session using the configured runner and appends a `launched` line, which
carries the number of the session (see "Session numbers and the sender of the thread"; `--json`
prints it as `sessionNumber`). The checks, each one a refusal when it fails:

- `--name`: 1 to 64 characters of letters, digits, dot, dash and underscore, starting with a letter
  or a digit, and not used by another session (journal and harness list): `invalid-name`,
  `name-taken`; with `--confirm`, an unreadable harness list is `harness-unreadable`;
- `--worktree`: an absolute path, existing, the root of a **linked** git worktree (the main
  worktree is refused); the repository is the one `git rev-parse --git-common-dir` names:
  `invalid-worktree`;
- `--plan`: an existing `.agent.md` file inside that worktree: `invalid-plan`;
- `--prompt-file`: readable, not empty, no NUL byte, at most 120 KiB once the suffix is added:
  `prompt-unreadable`, `prompt-empty`, `prompt-invalid`, `prompt-too-long`;
- `--add-dir`: each folder absolute, existing and **inside a worktree of the same repository**; one
  folder outside makes the whole set refused, and so does a worktree list that cannot be read:
  `add-dir-refused`;
- `--permission-mode`: never above the mode of the caller (read from the settings of the tool, not
  of the target), and `bypassPermissions` and `dontAsk` are refused: `permission-refused`;
- `--tier`: `fast`, `standard`, `deep` or `apex`, resolved to a model, and to an effort when the policy has
  one, by `setup/model-policy.toml` of the tool's repository (`[tiers.<provider>]`,
  `[efforts.<provider>]`) and the [optional overlay](configuration.md); a tier with no model is
  refused: `model-unresolved`. A name outside the tier vocabulary is `invalid-tier`;
- with `--confirm`, an orchestrator address must be set (`orchestrator-not-set`), otherwise the
  reports would have no recipient.

**Provisioning a worktree of a third-party repository.** The tool's commands, agents and hooks live in
the repository of the tool, not in the repository of the session. With the Claude Code harness,
`launch --confirm` therefore copies them into the linked worktree (never into the main checkout), unless
the worktree belongs to the tool's own repository, which already carries them:

- the files under `.claude/commands/`, `.claude/agents/` and `.claude/hooks/` (`hooks/lib/` included) of
  the tool are copied to the same paths of the worktree, so that the session finds `/ask-can-close`;
- the hooks are wired in `<worktree>/.claude/settings.local.json`, built from the tool's own
  `.claude/settings.json`. Every command resolves its script through `${CLAUDE_PROJECT_DIR}`, so no
  path of the workstation is written. A hook event outside the closed table (`SessionStart`,
  `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SessionEnd`, `Notification`,
  `SubagentStop`, `PreCompact`), or a command that does not run a provisioned script, is dropped with a
  `warning:` line;
- every provisioned file gets its own line in the **common** `info/exclude` of the repository (one line per
  file, never twice), so `git status` stays empty in every worktree and nothing is committed by mistake;
- nothing that exists is ever changed. A target that exists with other bytes (a team command of the same
  name, an existing `settings.local.json`) is skipped, with a line `warning: <path> already exists ...`;
  the other files are still provisioned. A file that git tracks but that the worktree lacks (deleted,
  sparse checkout, skip-worktree) is skipped the same way (`warning: <path> is tracked by git but missing
  ...`) and never written back. A copy that differs from the tool's current file is skipped with a warning
  and never refreshed: to provision it again, delete the copy. A second launch on the same worktree
  changes nothing;
- a symbolic link on the way to a target (the file itself, dangling or not, or `.claude/agents` and the
  like), or an entry that is not a regular file or a folder, is refused with `provision-refused`: the
  refusal names the path, nothing is written and nothing is launched;
- without `--confirm`, the dry run lists what it would provision and exclude on stderr (`would provision:`,
  `would exclude:`), refuses the same cases, and writes nothing. The single stdout line is unchanged.

No configuration key is involved: the provisioned set is what the tool carries.

The tool appends a **fixed suffix** to the prompt, in English, which makes the session economical
for the orchestrator. In order, it tells the session to:

1. read the orchestrator address again each time it writes (`orchestrator --json`, field `name`) and
   never copy it;
2. send **one** report as soon as its change is open, while the pipeline of the change is still
   running, of 8 lines at most and in a fixed format (`Verdict`, `MR`, `SHA`, `Open points`,
   `Detail`, the verdict being `done`, `blocked` or `question`), and **no progress message**: after
   that report, a message only for a red pipeline, a blocker or a question about the scope;
3. right after the report, subscribe to the merge of its change with the forge watcher of the tool
   (`forge-watch.mjs subscribe --repo <its worktree> --change <number> --until merged --subscriber
   <its name>`, which prints an id), then run `forge-watch.mjs wait <id>` in the background;
4. act on the outcome of `wait`: `merged` (exit 0), write nothing and go on to the end of the plan;
   `failed` (exit 1), fix it, push, subscribe again (the first subscription is over) and send a new
   report at the new commit, or report `Verdict: blocked` with the failed job and its address;
   `closed`, `not-found` or `expired`, report `Verdict: blocked`;
5. on `watcher-silent` (exit 2), without any extra message, wait for its pipeline once, in the
   background, through the command line tool of the forge: one poll per 60 seconds, 60 minutes at
   most; a green pipeline needs nothing more, a red one is fixed or reported as blocked, and the
   silent watcher is mentioned in `Open points` of the next report due;
6. say in `Open points` of its report that `subscribe` was refused, if it was;
7. at the end of its plan, record its verdict and **not close itself**. The Claude Code suffix
   also asks it to run `/ask-can-close`.

The suffix does not name the harness nor the messaging tool. It is written once, in the tool, and
judged by the tests: a plan does not repeat it.

### Tmux windows

Set `runner: "tmux"` for interactive managed launches. The tmux verbs require both
`tmux.server` and `tmux.session`; there are no default names.

| Command | Behavior |
|---|---|
| `open --name N --launcher F` | Runs the checked absolute launcher in the registered session's worktree and records the new window. |
| `view --name N [--lines N]` | Captures the recorded pane without changing the registry. The default is 40 lines, with a maximum of 2,000. |
| `resume [--name N \| --all] [--confirm] [--json]` | Previews recent windows lost with their tmux server. `--confirm` requires a name or `--all`, then records new windows for eligible sessions with existing worktrees. A closed session is never resumed. |
| `attach` | Calls `open` from the `terminal` configuration with literal argv. `{title}` is the configured session name; `{attach}` expands to the tmux attach command. Without an opener, it prints that command and refuses with `no-terminal`. |

Tmux commands have an 8,192-byte argv limit, so a window never receives the prompt or the environment
values through its argv (they would also show in `ps`). Each window gets a launch file, mode `0600`, under
`<state>/tmux-launch/`; it holds the program arguments and the environment as JSON. The pane entry point
reads it, deletes it, then starts the program, so only the pane's launch file path and the program path
appear in the tmux argv. When the file cannot be written, `launch --confirm`, `open` and `resume --confirm`
refuse with `launch-file-unwritable` before any tmux call, and `launch --confirm` also before any registry
write. The pane receives a neutral base environment plus
`tmux.envAllow`, minus the harness and tool prefixes and `tmux.envStrip`. On Claude Code, prompt
submission and stop mark the pane's window as working and done. The hooks are silent on errors
and do nothing outside the configured server. The tab bar and hooks share `tmux.style.stateOption`
(`@orchestrator_state` by default).

### OpenCode activity events

`status --harness opencode` reads `<state>/harness/opencode-events.jsonl` and joins activity by exact
`sessionId`. Each line requires `ts` (ISO timestamp), `event`, `sessionId` (`ses_<slug>`) and `cwd`
(absolute). Optional `title` is shown only on exact approval in `harnesses.opencode.titles`.
Optional `detail` is text, or `{ type, tool? }` for `permission.asked`.

The event plugin owns `session.execution.started`, `session.execution.succeeded`,
`session.execution.failed`, `session.execution.interrupted`, `permission.asked`, and
`form.created`. The detached Node turn supervisor owns `run.exited`: its `exitCode` is a
non-negative integer, with optional `sentAt` (ISO timestamp) and `signal` (string or null).
Each writer appends a line under 4 KiB in one write and never rewrites or truncates the file.
A client exit does not clear a server turn or question that is still active. Unknown or invalid
lines are dropped with a `WARN`.

### Launch test overrides

For tests, `MAGCC_SESSIONS_HARNESS_BIN` replaces the harness binary and `MAGCC_SESSIONS_SETTINGS`
the settings files; while one is set, `launch --confirm`, `close` (without `--check`) and
`close-and-clean --confirm` refuse unless `MAGCC_SESSIONS_TEST=1` is also set. Reading commands
honor them without that gate. With `MAGCC_SESSIONS_TEST=1`, `close-and-clean` also honors
`MAGCC_SESSIONS_TEST_STOP_WAIT_MS` (the wait for a stopped session), `MAGCC_SESSIONS_TEST_PROC_DIR`
(a folder that stands for `/proc`) and `MAGCC_SESSIONS_TEST_SELF_PID` (where the chain of parent
processes starts).

### `orchestrator`

`orchestrator --set --name N` finds the session called `N` in the harness list (exactly one, else
`name-not-found` or `name-ambiguous`) and appends an `orchestrator` line. The **last** such line is
the address that reports go to. Set it when the orchestrator session starts and at every rename.
`name-ambiguous` also happens when an outgoing orchestrator session of the same name is still open:
give the new session a distinct name, or close the old one first. Without `--set`, `orchestrator
[--json]` prints the current address, or exits 1 when none is set.

`orchestrator --set` does not check who runs it: it is the hand-over gesture, so it is not refused.
Every session id that an `orchestrator` line ever carried signs `S0` in the thread and may use
`reply`, and the lineage is never revoked (see "The identity of the sender is not an authentication"
in `docs/thread.md`). Treat the journal folder as trusted, and do not read `from: S0` as a proof.

### `verdict`

`verdict --name N --closable | --remaining | --pushed` appends a `verdict` line for a session the tool
launched (`not-registered` otherwise); exactly one of the three flags is required. `--closable` and
`--remaining` are run by the **plan session itself** at the end of its plan, after `/ask-can-close`. A
verdict older than later activity of the session is stale and the guard of `close` ignores it.
`--pushed` says that the work is entirely pushed and reported while the merge is pending: it is the
verdict on which the monitor stops the session with `close --work-pushed` (nothing is deleted). It is
never the all-clear of the plain `close`, which still wants `closable`. When the session is acting
(`working` or `blocked`) and that state was not recorded yet, `verdict` writes the `state` line before its
own, so that a `state` line newer than a verdict means work done after it. Neither `verdict` nor `assign` checks who runs it: the registry folder is trusted, and the
guard of `close` (not these two verbs) decides what is stopped.

### `assign`

`assign --name N [--worktree W] [--branch B]` (at least one of the two) appends an `assigned` line for a
session the tool launched (`not-registered` otherwise). The worktree must be a linked worktree of the
repository of the session (`worktree-other-repository` otherwise; its real path is recorded) and the
branch a local branch of it (`branch-unknown`). `close` then judges what was assigned (clean, pushed)
together with what it finds by itself.

### `propose`, `launch --proposal`, `withdraw`

A **proposal** is a launch that waits for a go. `propose` takes the options of `launch` except
`--confirm` (a usage error: the go is a human gesture) and `--proposal`. It runs the guards of `launch`
once, then freezes the proposal under `<state folder>/proposals/` and launches **nothing**:

| File | Content |
|---|---|
| `<id>.md` | the exact bytes of the prompt file (mode 0600; the folder is 0700); `id` is `p-<8 hex>` |
| `<id>.json` | the record: name, plan, worktree, tier, harness, directories, permission mode, size and SHA-256 of the prompt |
| `<id>.lock` | exists only while a launch or a withdrawal of the proposal runs (created `O_EXCL`; one whose process is gone and that is older than 3 minutes is taken over) |

Text: `Proposal <id> recorded (nothing was launched): <name>.`; with `--json`: `{ "proposal": "<id>", "name", ... }`.

`launch --proposal <id> --confirm [--json]` launches the frozen proposal with the guards of `launch`
replayed at that moment, from the frozen copy of the prompt and not from the file as it is now. It takes
no other option (`mixed-options`). The `launched` line carries `proposal`. `withdraw --proposal <id>`
retires a pending proposal with a `proposal-withdrawn` line. Both refuse with `proposal-unknown` (no such
id), `proposal-withdrawn`, `proposal-launched` and `proposal-in-progress` (the lock is held); `launch`
also with `proposal-modified` (the copy changed since the proposal, by size or by SHA-256). A refusal
leaves the proposal pending.

### `report`

`report --file F [--json]` is how a session tells the session that launched it (else the
orchestrator) that its work is **done**, **blocked** or **in question**. `F` is a small text file
with fixed English labels, one per line:

```
Verdict: done | blocked | question
MR: <URL of the pull request or merge request>
SHA: <7 to 40 hexadecimal digits>
Integration: <old>..<merge>
Open points: <text | none>
Detail: <absolute path of a file>
```

Only `Verdict:` is required. `none` stands for "nothing" after any label. Lines that follow
`Open points:` and start with two spaces or with `- ` belong to it. `Integration:` is for a session
that merged into a local branch with no change to open (7 to 40 hexadecimal digits on both sides of
`..`). A label outside this list, a label given twice, a verdict outside the table, a value that
does not fit its label, `Open points` over 1000 bytes or `Detail` over 512 bytes: refused
(`report-format`, `message-too-long`), and **nothing is written**.

**The sender is never typed.** `--name` and `--from` are usage errors (exit 2). It is found as in the
thread (see above): `CLAUDE_CODE_SESSION_ID` matched to a `launched` line, else the git worktree of
the current folder for an OpenCode session. A Claude session whose id is on no `launched` line was not
launched by the tool: `not-registered` (a session launched without an id, which "A `launched` line without
a `sessionId`" above explains, keeps `sender-unresolved` and the name of its repair, `status`). Nobody found: `sender-unresolved`; several found:
`sender-ambiguous`; a session with no number: `sender-unnumbered`. The orchestrator does not report
(`orchestrator-cannot-report`), and without an orchestrator address the command refuses
(`orchestrator-unresolved`).

**What it writes**, in this order, and all or nothing as far as the checks go:

1. **The thread**: one state line `writer: command` from the sender, `done` with a change is
   `WAITING_CI`, `done` alone is `DONE`, `blocked` is `BLOCKED`, `question` is `QUESTION`; `mr` and
   `sha` as reported, `body` is the open points (`null` for `none`). The URL of the change is read by
   the adapter of its forge (`scripts/lib/forge/gh.mjs` for a pull request, `scripts/lib/forge/glab.mjs`
   for a merge request): `https://<host>/<owner>/<repository>/pull/<n>` or
   `https://<host>/<group>/.../<project>/-/merge_requests/<n>`, nothing else.
2. **The journal**: one `report` line with the name and session id of the sender, `to` (the name of
   the recipient), a `summary` (verdict, change, short SHA), the `detail` path and the fields that
   the report gave, as written: `verdict`, `change` (`{ project, number }`), `sha` and `integration`
   (`{ old, merge }`). A field that the report did not give is not written.
3. **The forge watcher**, for a `done` report with a change **of the repository of the sender** only:
   the ORCHESTRATOR (its name) is subscribed to the merge of the change, as `forge-watch.mjs subscribe`
   does (the same subscription gives the same id). The repository is the `origin` of the worktree
   that the journal records for the sender (else of the current folder); the forge, host and project
   of the change must be those of that `origin`. Any other host or project, a pull request URL for a
   merge request origin (or the other way round), a worktree without a forge `origin`: **no
   subscription and a `warning:` line**; the report itself is written all the same. A GitHub host other
   than the public one is read as a merge request forge by the tool and so never matches a pull request
   URL: subscribe by hand in that case. `blocked` and `question` never subscribe.

**Who receives it.** The session that launched the sender (`launcherSessionId` of its `launched` line)
when that session is an open, numbered Claude session that is not in the lineage of the orchestrator;
otherwise the orchestrator, with a warning when the launcher was lost. A report for a launcher prints
`PENDING:` on the error output with the command that tells it (a state line does not wake a session).
The command prints the id of the thread line (`{ "id", "to", "kind" }` with `--json`).

### `reply`

`reply --name N --file F [--json]` answers a session. It is **reserved to the lineage of the
orchestrator** (`not-orchestrator` for anybody else, for a caller nobody knows, and for a caller with
no `CLAUDE_CODE_SESSION_ID`). The target is the one **open** session of the tool called `N`
(`target-not-found`, or `target-ambiguous`); nothing is written when it is refused.

- **A Claude session** is not woken by the tool: `reply` writes a `MESSAGE` line to the thread (`from:
  S0`, `to: [S<n>]`, `writer: command`, the text of `F` as `body`, at most 2000 bytes). When the target
  has no **armed wait** (a live `presence/S<n>.json` of that very session), `PENDING:` is printed on the
  error output: the answer is in the thread and nobody has read it yet. A session with no number cannot
  read the thread (`target-unnumbered`). With `--json`: `{ "id", "delivery": "thread", "to" }`.
- **An OpenCode session** is reached by starting one turn of it (see "Turns" below).

### `write`

`write --name N --file F [--wait] [--json]` hands a brief to an **open OpenCode session of the tool**
as one turn of that session (`target-not-opencode` for a Claude session, `target-not-found` for an
unknown or closed name). It exits at once while the turn goes on; with `--wait` it waits for the turn and
exits `0` when the turn did, `1` otherwise.

### `deliver`

`deliver --id f-<16 hex> [--json]` delivers a `MESSAGE` line of the thread to each of its recipients that
is an **open, numbered OpenCode session** (`S0` and the Claude sessions read the thread themselves).
The text of the turn is `MESSAGE from <from> (<name>) — thread <id>:` and a new line, then the
body. An id that is not in the thread is `message-not-found`, a line that is not a `MESSAGE` is
`not-a-message`, a message with no OpenCode recipient is `target-not-opencode`; an id that does not look
like `f-<16 hex>` is a usage error. Each recipient has its own result, `{ "address", "delivered", "reason?",
"pid?", "log?" }` under `results` with `--json`, and the command exits `0` when every recipient was delivered
or had been, `1` otherwise.

The state of each delivery is a line of `deliveries.jsonl` in the thread folder (see `docs/thread.md`):
`attempted` right before the turn starts, `sent` once it started, `failed` when it could not start.

- a delivery already `sent` is not done again (`already-delivered`, not a failure);
- an `attempted` with no outcome (the command was interrupted) is **never retried**: `delivery-uncertain`;
- a `failed` one is retried by the next `deliver`;
- a turn that cannot start because one is already running (`session-busy`) writes **no** attempt, so
  the next pass can try again.

### Turns

A turn is one run of an OpenCode session, started by the tool through the `turnArgv` member of the
adapter of the harness: `turnArgv({ sessionId, prompt })` returns the command as a list of words, the
prompt arriving whole as one string. The text of the turn is the message followed by the instructions of
the tool. An adapter **without** `turnArgv`, or no adapter at all, gives the refusal
`harness-not-supported` and nothing is written or started. The adapter of OpenCode provides `turnArgv`, but it
needs a `provider/model` identifier that these verbs do not pass yet (a turn carries a message, not a tier): its
command is refused as `invalid-turn` (`the adapter could not build the command of the turn: ...`) and nothing
is written or started either. Until the verbs choose a model for a turn, **a turn of a real OpenCode session
is refused**; the thread and the journal are unaffected.

- **One turn at a time.** The slot of a session is `<state folder>/sessions/turns/<session id>.turn`
  (`{ schema, pid, ts, log }` of the running turn), checked and written under a short lock next to it. A
  turn that is still running makes the next one refuse with `session-busy`; a slot whose process is dead
  (or a zombie, or older than 12 hours) is free.
- **The output of a turn** goes to a log file in the same folder (`0600`, the folders are `0700`); its
  path is printed.
- **The turn starts in the worktree of the session** when that is a folder; when it is not, the turn starts
  in the current folder and a `warning:` says so.
- **State.** Starting a turn appends a `state` line `working` for the session to the journal, right before
  the start: a send attempt makes any earlier verdict stale. A turn that cannot be started is
  `envoi-opencode`.

Refusal codes of these verbs: `report-format`, `report-unreadable`, `message-too-long`, `not-registered`,
`sender-unresolved`, `sender-ambiguous`, `sender-unnumbered`, `orchestrator-cannot-report`,
`orchestrator-unresolved`, `not-orchestrator`, `target-not-found`, `target-ambiguous`,
`target-not-opencode`, `target-unnumbered`, `harness-not-supported`, `session-busy`, `message-not-found`,
`not-a-message`, `delivery-uncertain`, `envoi-opencode`, `prompt-unreadable`, `prompt-empty`,
`prompt-invalid`, `prompt-too-long`, `invalid-turn`.

The identity of the sender is not an authentication (see `docs/thread.md`): these verbs tell honest
sessions apart, nothing more.

### `questions`

`questions [--all] [--json]` lists the questions that the sessions asked their human and that nobody
answered yet, newest first. It **reads and writes nothing**: it reads the two files of the question hooks
and the journal. Exit codes: `0`, `2` for a usage error.

- **Which sessions.** Only the sessions that the tool launched, still open, and never the orchestrator. A
  question of any other session is not listed.
- **Pending.** A question is pending when its session has no answer line later than it. With `--all` the
  answered questions are listed too, with `answered` true.
- **Output.** One line per question, `<name>  <header>  <time>` (`  answered` appended with `--all`), or
  `(no pending question)`. With `--json` a list of `{ "name", "session_id", "header", "ts", "answered" }`.
  `header` is the first header of the line and `(+n)` when it asked `n` more questions.
- **OpenCode.** The questions of an OpenCode session are **not read**: they need a member of the adapter of
  that harness that does not exist yet. The verb does not guess; a question of such a session is absent
  from the list.

The two files are `questions/asked.jsonl` and `questions/answered.jsonl` under the state folder (folder
`0700`, files `0600`, one JSON object per line, appended by one write each). They are written by two hooks
of Claude Code, `question-asked` (before the question tool runs) and `question-answered` (after it ran).
Both are sensors: they exit `0` and print nothing whatever happens, and they import `node:` built-ins only.

| File | Line |
|---|---|
| `asked.jsonl` | `{ ts, session_id, session_name, cwd, questions: [{ header, question }] }`, each text cleaned and cut to 300 characters |
| `answered.jsonl` | `{ ts, session_id, session_name, cwd, questions: [{ header, question, answers, note }] }` |

The questions are read in `tool_input.questions` of the payload, the answers in `tool_response.answers`
(never in `tool_input.answers`, which the caller can fill in); nothing is written when the call failed
(`tool_response.is_error`) or when the shape does not fit. `answers` holds the labels of the options that
were chosen (a multiple choice is split on the labels, which may hold a comma); `note` is the free text
of the person (the annotations, or an answer that is none of the options), at most 500 characters, else
`null`. Secrets, e-mail addresses, home folders and control characters are removed from every stored text.

### `status`

`status [--json]` prints the snapshot: the orchestrator address, each launched session with its
state and its artifacts, and the live sessions the journal does not know, marked `unmanaged`, which
are never closable. It appends a `state` line for each launched session whose state changed, and one
for a session that was launched without a session id once the harness lists it.

```console
$ node scripts/sessions.mjs status --json
{
  "schema": 1,
  "generatedAt": "2026-12-11T23:51:49.101Z",
  "orchestrator": {
    "name": "ORCH-MAIN",
    "ref": "0f0f0f0f",
    "sessionId": "0f0f0f0f-0000-4000-8000-0000000000b2",
    "pid": 41002,
    "setAt": "2026-12-11T23:51:49.013Z"
  },
  "sessions": [
    {
      "name": "ORCH-MAIN",
      "ref": "0f0f0f0f",
      "sessionId": "0f0f0f0f-0000-4000-8000-0000000000b2",
      "pid": 41002,
      "plan": null,
      "repo": null,
      "worktree": null,
      "state": "working",
      "launchedAt": null,
      "closedAt": null,
      "lastEvent": "orchestrator",
      "artifacts": [],
      "unmanaged": false
    },
    {
      "name": "PLAN-A",
      "ref": "a1b2c3d4",
      "sessionId": "a1b2c3d4-0000-4000-8000-0000000000a1",
      "pid": 41001,
      "plan": "/work/wt-a/docs/plans/plan-a.agent.md",
      "repo": "/work/repo",
      "worktree": "/work/wt-a",
      "state": "working",
      "launchedAt": "2026-12-11T23:51:49.076Z",
      "closedAt": null,
      "lastEvent": "launched",
      "artifacts": [],
      "unmanaged": false
    }
  ]
}
```

### `close`

```
node scripts/sessions.mjs close <name> [--session-id S] [--check] [--json] [--base B] [--forge gh|glab|none]
                                        [--work-pushed | --relieved-by <next> | --force --reason <text>]
```

The facts are collected **at the moment of closing**, never from an earlier reading, and the guard
**fails closed**: a fact that is missing or unreadable is a refusal. A session is closed only when
all of these hold:

- the session is in the journal (a session outside it is never closable) and is not working or
  waiting for input;
- its plan is `done` on `origin/<base>`, after a `git fetch`. The base is `--base`, else `baseBranch` of the
  repository's `.orchestrator/repository.json` (read from the main checkout of the repository, not from the
  linked worktree of the session), else `main`. An empty `--base` is a usage error. A base that came from the file or the default and
  has no `origin/<base>` is refused as `base-not-found`, with a line that names it and where it came from;
- no merge or pull request of the session is open;
- every worktree and branch it can have left is clean and pushed, and its working branch is known;
- a `closable` verdict was recorded by the session itself, and nothing newer than it (commit,
  artifact, resumed work) exists.

The worktrees checked are the launch worktree (always, unless it is gone from the disk), those the
hooks saw it create, the working directory the hook recorded, and every worktree of the repository
born since the launch (a birth date that cannot be read counts as new). The main worktree is left out
unless it is the launch worktree. The branches checked are the current branch of each of those
worktrees and every local branch whose tip is at or after the launch.
When the launch worktree is gone from the disk, its branch cannot be read: `close` refuses with
`unknown-branch`, and the session can no longer be closed by the tool (stop it from the harness).

When the guard accepts, the tool stops the session (the conversation is kept and can be resumed)
and appends `closed`. `close` never deletes a session, a worktree or a branch: the only command that
removes a worktree and a local branch is `close-and-clean`, below, and nothing ever removes a
session. For a recorded Claude Code tmux window, `close` checks the server, window, pane and
session-card process birth before sending `/exit`. It requires an empty input or a dim suggestion,
then verifies that the process exited before recording closure. When it refuses, it
appends `close-refused` with the reasons, prints each one with what to do, and exits 1. With
`--check` the same guard runs and **nothing is written and nothing is stopped**:

```console
$ node scripts/sessions.mjs close PLAN-A --check --json --forge none
{
  "closable": false,
  "reasons": [
    "session-active",
    "plan-not-done",
    "unpushed-commits",
    "verdict-missing"
  ]
}
```

Other refusals: `ambiguous-target` (`--session-id` matches no session of that name),
`name-ambiguous` (several sessions of that name: designate one with `--session-id`),
`already-closed`, `forge-none-needs-local-remote`, `forge-mismatch`; and for `launch`, `invalid-launch`
(the harness adapter rejected a value of the command).

**The options that stop a session without deleting anything.** Each one judges less than the plain
guard, still fails closed, and appends a `closed` line that says how (`mode`) and what stays in place
(`left`: the worktrees and the branches, none of them deleted). At most one of the three can be given
(a usage error otherwise). They let an `idle` session through (it finished its turn); a session that is
working or blocked is still `session-active`.

- `--work-pushed` stops a session whose work is entirely pushed (every worktree it can have left is
  clean, every commit is on the remote, the branch is known), whatever the plan, the change or the
  verdict. Refusals: `worktree-dirty`, `unpushed-commits`, `unknown-branch`, and the identity ones. The
  `closed` line has `mode: work-pushed`, `branch`, `sha` and `left`. It is what the monitor runs on a
  `pushed` verdict. `fix` finds the kept worktree through that line.
- `--relieved-by <next>` is a handover. It wants a `closable` verdict newer than the activity
  (`verdict-missing`, `verdict-remaining`, `verdict-stale`) and a successor: a registered open session
  of the tool that is working, other than the session itself (`self`), on the same plan
  (`successor-not-found`, `plan-different`). A dirty worktree, unpushed commits and a plan that is not
  done are admitted: nothing is deleted and the successor goes on in the same worktree. The `closed`
  line has `mode: relieved` and `relievedBy`.
- `--force --reason <text>` lifts, for this one call, exactly the three refusals that are judgment
  calls about work that stays in place: `worktree-dirty`, `other-work-not-integrated`,
  `attribution-doubtful`. The reason is mandatory (without it, or with `--reason` alone, a usage error).
  Anything else still refuses and then nothing is stopped and nothing is written as forced: an acting
  session, a missing or stale verdict, a plan that is not done, an open change, unpushed commits, the
  identity of the session. When something was lifted the tool stops the session, appends a
  `close-forced` line (`lifted`, `reason`), then the `closed` line (`mode: forced`). `forced-closures`
  lists them. A dirty worktree is never deleted: `--force` only lets the session be stopped.
  With `--check` the answer names what the force would lift (`lifted`, in `--json` and in the text),
  and nothing is written. The order is deliberate: the stop comes first, then `close-forced`, then
  `closed`, so that a stop that fails never leaves an audit line for a closure that did not happen; the
  limit is that a crash between the stop and the audit line leaves a stopped session with no
  `close-forced` line.
- Whatever the option, a session never stops itself: when the caller is the target (its
  `CLAUDE_CODE_SESSION_ID`), or when the process of the target is the running command or one of its
  ancestors, `close` (also `close-batch`) refuses `self`, and `--force` does not lift it.

### `close-batch`

`close-batch [--confirm] [--json]` judges every open registered session with the guard of `close` (the
orchestrator is never a candidate, nor the session that runs the command). Without `--confirm` it only
lists, and **nothing is written and nothing is stopped**; with `--confirm` it stops the closable ones
only and exits 1 while some are refused. Text: `<n> closable, <m> refused.` (`<n> closed, <m> refused.`)
then one `  Closable: <name> (<sessionId>)` / `  Closed:` / `  Refused: <name> (<sessionId>) - <reasons>`
line per session. `--json`: `{ confirmed, closable | closed: [{ name, sessionId }], refused: [{ name, sessionId, reasons }] }`.
It takes no argument and writes no `close-refused` line.

### `forced-closures`

`forced-closures [--since <date>] [--json]` lists the `close-forced` lines, oldest first, with what was
lifted and why. `--since` takes `YYYY-MM-DD` (UTC) or a full ISO instant with its zone; anything else is
a usage error. Read only. `--json`: `{ forcedClosures: [{ ts, name, lifted, reason }] }`.

### `fix`

```
node scripts/sessions.mjs fix --change <n> [--repo <path>] [--dry-run] [--json]
```

A session stopped by `close --work-pushed` left its worktree on the branch of its change. When the
pipeline at the head of that change is red, `fix` starts a correction session in that worktree. It
reads the change from the forge, finds the `closed` line of mode `work-pushed` for the branch of the
change, and reads the last event of the change in the stream of the forge watcher
(`<state folder>/forge-watch/events.jsonl`). It refuses (exit 1, `Fix refused:` then one
`  - <reason>: <advice>` line per reason; `--json`: `{ ok: false, reasons }`) unless all of these hold:
the change is readable and open (`change-unreadable`, `change-not-open`), its branch is valid and not a
protected one (`branch-invalid`), a session stopped by `--work-pushed` left a worktree on it
(`session-not-found`), that worktree still exists (`worktree-absent`), is on the branch
(`worktree-different`), is clean (`worktree-dirty`), is at the head of the change (`head-differs`), is not
used by an open session (`worktree-occupied`), and the last event of the change is `ci.failed` at that
head (`no-red-ci`). With `--dry-run` nothing is written or launched: it prints the brief that the
session would get (the change, the head, the red job and the cleaned tail of its trace). Otherwise it
writes the brief under `<state folder>/corrections/` (a folder forced to 0700, in a new file `<name>-<12 hex>.md`
created with `O_EXCL`, never through a link) and launches a session named
`FIX-<change>-<short sha>` (tier `standard`, the plan of the stopped session) with the guards of `launch`.
It only reads from the forge.

### `close-and-clean`

```
node scripts/sessions.mjs close-and-clean <name> [--session-id S] [--confirm] [--json] [--base B] [--forge gh|glab|none]
```

`close-and-clean` takes its base the same way as `close` (`--base`, else `baseBranch` of the repository file, else
`main`). It stops a session of the registry and then removes **its** worktree and **its** local
branch, in one gesture. It is a guard of its own, **not** a layer on `close`: it asks for no verdict
and no `done` plan, and it lets an `idle` session through, because it is meant for work that is
already integrated, where only the tidying is left. It is the only command of the tool that deletes
anything, and what it deletes is limited to the two things below. Without `--confirm` it only says
what it would do: nothing is stopped, written or removed. The one thing it always does is
`git -C <repository> fetch origin`, which updates remote-tracking refs and nothing else; a fetch that
fails is `facts-unreadable`.

**Which session.** Only a session of the registry (the journal) is found: a live session the journal
does not know is `session-not-found`, as is a name that is nowhere. Sessions already closed are left
out. Two open sessions of one name are `session-ambiguous`, told apart by `--session-id`.

**Never itself.** The target is refused with exactly `self` when it is the orchestrator whose address
was set (same session id, name or process id), or when it is the current process or one of its
ancestors (the chain of parent process ids is read from `/proc`). A chain that cannot be read gives
exactly `facts-unreadable`, a refusal: the guard fails closed. Where there is no `/proc`, the command
therefore cleans nothing, and the human closes by hand.

**The guard.** The reasons, each judged from facts collected at that moment (a fact that is missing
or of the wrong kind is `facts-unreadable`, never a default), printed all together in a fixed order:

| Reason | Condition |
|---|---|
| `session-active` | the state is `working` or `blocked`; `idle`, `done` and `stopped` are accepted |
| `not-linked-worktree` | the launch worktree is gone, is the main worktree, or is not a linked worktree of the repository of the launch; the facts below are then not judged |
| `worktree-shared` | another live session has that worktree, or a folder inside it, as its working folder |
| `worktree-dirty` | uncommitted changes (an untracked file counts) |
| `protected-branch` | the branch is `main`, `master` or the base branch |
| `change-open` | a merge or pull request of the branch is open |
| `change-not-merged` | no merged change with a merge commit (40 hexadecimal digits) |
| `not-integrated` | the tip of the branch is neither an ancestor of `origin/<base>` nor the tip of the merged change |
| `other-work-not-integrated` | a linked worktree of the repository made since the launch (other than the launch worktree) is dirty or on a branch that is not integrated, or a local branch whose tip is later than the launch is not integrated. Every worktree and branch born since the launch counts, even one that belongs to another session: this is stricter on purpose (fail closed), so closing session A is refused while a newer worktree of session B is dirty or not integrated |
| `cost-unreadable` | the transcript of the session cannot be read (a model with no price is **not** a refusal: the cost is then a lower bound) |
| `facts-unreadable` | any fact is missing: fetch, git, forge, list of the harness (a session it does not list included), a detached head, or a session that occupies the worktree (`working`, `blocked`, `idle`, `done`, `failed`) with no usable `pid` (the check against this very session cannot be made) |

The cost is read only when nothing else refuses.

**With a forge**, a change counts as merging the branch when it was merged with a merge commit, and
the branch is integrated when its tip is an ancestor of `origin/<base>` or is the tip of that merged
change (which covers a squash merge). A change merged into another branch, by a fork, or with
another tip is not the integration of this branch.

**With `--forge none`** (accepted only for a local remote, and implied by one when no `--forge` is
given) there is no forge to ask, so `change-open` and `change-not-merged` are **not judged**, and
the output says so. `not-integrated` is **always judged**, on git alone: the tip of the branch must
be an ancestor of `origin/<base>` after the fetch. A **squash merge is therefore never recognized**
there, because its commit is not the branch tip: the guard refuses, and that is deliberate.

**The gestures** (`--confirm` and a green guard; in this order, one after the other, never in
parallel):

1. the stop command of the harness adapter, when the session occupies the worktree (`working`,
   `blocked`, `idle`, and also `done` and `failed`: a finished session may still hold it; only a
   `stopped` session is not stopped again); then the list of the
   harness is read again until the session is gone or in a terminal state (`stopped`, `done`,
   `failed`, `closed`), for at most about 15 seconds. A session still listed after that, a list that
   cannot be read, or a stop command that fails is `stop-failed`: nothing is written and nothing is
   removed. There is no stop by signal;
2. a `closed` line in the journal;
3. `git -C <repository> worktree remove <worktree>`, never with `--force`;
4. `git -C <repository> branch -d -- <branch>`, never `-D`, never a remote branch (the branch name is
   checked first, and a name that git could take for an option is refused);
5. a `cleaned` line in the journal, always written once `closed` is, with only the gestures that
   worked.

A refused removal is `partial-cleanup` (exit `1`): the session is stopped and `closed` is written, the
output lists the gestures done and those left, and a worktree that cannot be removed stops there (the
branch is not tried). The usual cause for a refused `branch -d` is a local base branch that is behind
the remote: bring it up to date, then run `git branch -d` again.

**Output.** At most 8 lines, on standard output for exit `0` and on the error output otherwise:
a header (`closable`, `done`, `refused` or `partial`), the reasons, the line that says what was not
judged (under `--forge none`), the cost (duration and price, with `lower bound` when a model has no
price), the gestures (`planned`, `done` or `remaining`) and one line of advice for the first reason,
or the command to proceed. With `--json`, an object on standard output (two-space indent, even for a
refusal) with `closable`, `confirmed`, `reasons`, `cost` (`{ durationMs, costUsd, lowerBound }` or
`null`), `gestures` (a list of `{ gesture, target, done }`, the gesture being `stop`,
`worktree-remove` or `branch-d`; empty until the guard is green) and `notJudged`. Exit codes: `0`
closable or done, `1` refused or partial, `2` invalid usage.

```console
$ node scripts/sessions.mjs close-and-clean PLAN-B --forge none
close-and-clean PLAN-B: closable
not judged: change-open, change-not-merged (no forge)
cost: 840 s, $0.0041
planned: stop 5678ef01
planned: worktree-remove /work/wt-b
planned: branch-d feat/plan-b
to proceed: close-and-clean PLAN-B --confirm
```

```console
$ node scripts/sessions.mjs close-and-clean PLAN-B --forge none --confirm
close-and-clean PLAN-B: done
not judged: change-open, change-not-merged (no forge)
cost: 840 s, $0.0041
done: stop 5678ef01
done: worktree-remove /work/wt-b
done: branch-d feat/plan-b
```

### `close-after-merge`

```text
node scripts/sessions.mjs close-after-merge --change <n> [--repo <path>]
```

`--repo` defaults to the current checkout, including a linked worktree. The command uses the
primary checkout's [repository configuration](#forge-and-repository-configuration), or `origin`'s
remote `HEAD` if `baseBranch` is absent. It reads the numbered GitLab merge request or GitHub
pull request. The change must be merged into that base, from the same project.

The launch journal links the source branch to a worktree. With no matching session, the command
prints `nothing closed` and exits `0` without cleaning. Matching sessions must share one linked
worktree and at most one may still be open. It refuses to touch a worktree used by another open
session or to clean the caller or orchestrator, even when recorded closed.

After fetching `origin`, the worktree tip must be an ancestor of `origin/<base>` and the branch
must have no open change. Modified and untracked files refuse cleanup. The allowed ignored
directories are `node_modules/`, `target/`, `dist/` and `.turbo/` at any depth, and `tmp/`
at the root only. Other ignored data is reported by path. The command reuses the
`close-and-clean` guard, including the refusal to stop a working or blocked session. It waits
for an eligible live session to stop before removing anything; an already closed session needs
no stop. Worktree removal and local branch deletion are unforced; no remote branch is deleted.

The primary checkout is fast-forwarded only if clean and on the base branch. A skipped or failed
fast-forward produces a warning. Success prints `closed ... worktree=removed branch=deleted`
and exits `0`; a refusal exits `1`. If local branch deletion fails, the journal and error record
that the worktree was removed.

## Forge watcher

`scripts/forge-watch.mjs` watches merge requests and pull requests so that nobody has to poll them.
Node 24 or later, no dependency. It is a deterministic daemon with **no model call**: it asks the
forge for each tracked change (a forge, a host, a project and a change number) once per round,
sharing the read across subscribers. It also reads jobs or check-runs for the event stream and
verdict details. It writes one **verdict** per subscription. By default it only reads the forge.
With opt-in, it executes a human approval of one SHA; it never decides what to merge.
Exit codes: `0` OK (`merged` for `wait`), `1` a refusal or a negative verdict, `2` silent watcher, `3`
unknown id, `4` invalid usage (a `forge-watch: <message>` line and the usage on the error output,
nothing on standard output).

### Commands

| Command | Effect |
|---|---|
| `serve [--interval <seconds>] [--rounds <n>] [--config <path>]` | the daemon, **in the foreground**: one round every `--interval` seconds (30 by default); `--rounds` stops after that many rounds (it is there for tests); a heartbeat after every round |
| `subscribe (--repo <path> \| --forge gh\|glab --host <host> --project <path>) --change <n> --until merged --subscriber <name>` | records a subscription and prints its id |
| `approve (--repo <path> \| --forge glab --host <host> --project <path>) --change <n> --sha <sha> [--subscriber <name>] [--config <path>]` | records approval of one full SHA for the daemon |
| `arm (--repo <path> \| --forge glab --host <host> --project <path>) --change <n> [--subscriber <name>] [--config <path>]` | arms a running pipeline on the head read from the forge, then subscribes to the outcome |
| `wait <id> [--json]` | reads the **local files only**, never runs a program, and prints the verdict once there is one |
| `list [--json]` | the active subscriptions, the heartbeat and the 20 latest verdicts |
| `remove <id>` | removes a subscription (an unknown id is exit `3`) |
| `unit --print` | prints a systemd user unit to stdout |

`subscribe`:

- `--repo` takes the forge, the host and the project from the `origin` remote of that repository
  (a linked worktree is as good as the main one). A **local remote** (a path or a file URL) has no
  forge to ask: the command is refused (exit `4`) and nothing is written. So is `--forge none`.
  `--repo` and `--forge` are exclusive.
- With `--forge`, the host is given by `--host`. `glab` has **no default host**, and none is ever
  built in. For `gh` the host is that of GitHub unless `--host` names another one (an enterprise
  instance).
- `--project` is a path of at least two segments (`group/subgroup/project`; for `gh`, exactly
  `owner/repository`), with no dot segment. `--change` is a whole number of 1 or more. `--until` has
  one value, `merged`. `--subscriber` is 1 to 64 characters with no control character.
- The id is `w-` and 8 hexadecimal digits. One subscription is one line, and the **same
  subscription gives the same id**: subscribing twice costs nothing. After a verdict, or a `remove`,
  the same subscription gets a **new** id: that is how a session subscribes again after a `failed`.
- Two subscribers of one change share the same polling requests.

### Verdicts

Ordinary subscriptions can end in `merged`, `failed`, `closed`, `not-found`, `expired` or
`conflict`. The cause of `failed` is `job-failed | canceled | skipped | manual`. Approval subscriptions
can also produce the verdicts in the [approval verdict table](#approval-verdicts). A value outside a table is
**dropped with a `warning:` line and never cast**; the line, or the signal, stays harmless.
`watcher-silent` is a verdict of the **client** only, never written to the journal, with the cause
`absent`, `stale` or `auth` (below).

**GitLab** (`glab api --hostname <host> -i projects/<url-encoded path>/merge_requests/<n>`, then the
jobs and the bridges of the head pipeline, 100 per page). First line that applies:

| What the forge says | Verdict |
|---|---|
| merged, with a merge commit of 40 hexadecimal digits | `merged` (the commit and the address) |
| merged without a usable merge commit | no verdict yet: asked again; the 24 hours of expiry decide |
| closed, not merged | `closed` |
| not found (404) | `not-found` |
| open, pipeline of the head commit `failed` | `failed`, cause `job-failed`: the red job (or bridge) with the lowest id that is not allowed to fail |
| open, pipeline of the head commit `canceled`, `skipped` or `manual` | `failed`, with that cause |
| open with no failing CI verdict, and either `has_conflicts` is true or `detailed_merge_status` is `conflict` or `need_rebase` | `conflict`, cause `rebase-required` for `need_rebase`, otherwise `conflict` |
| open, with no pipeline for the head commit, or one that is going, or `success`, or a merge under way (`locked`) | no verdict: the merge is awaited |
| a state or a status outside the table | no verdict, with a `warning:` |

The jobs and bridges are paged up to **10 pages**; past
that, the verdict is judged on what was read, with a `warning:`.

**GitHub** (`gh api -i repos/<owner>/<repo>/pulls/<n>`, then, for an open pull request only,
`gh api -i "repos/<owner>/<repo>/commits/<sha>/check-runs?per_page=100&page=<k>"` for the head
commit, following the `Link` header with `rel="next"`, at most 10 pages). The host name is passed
(`--hostname`) only for an instance other than GitHub's own.

| What the forge says | Verdict |
|---|---|
| a merge time (`merged_at`) is set and the merge commit is usable | `merged` (the merge commit and the address) |
| closed with no merge time | `closed` |
| not found (404, whether the program exits `1`, as `gh` does, or `0`) | `not-found` |
| open, and **every** check-run of the head commit is `completed`, with a `failure` or `timed_out` conclusion | `failed`, cause `job-failed` (the first failing check-run is named) |
| the same, with a `cancelled` conclusion | `failed`, cause `canceled` |
| the same, with an `action_required` conclusion | `failed`, cause `manual` |
| open, no failing CI verdict, and `mergeable` is `CONFLICTING` or `false` | `conflict`, cause `conflict` |
| open, and a check-run is not `completed`, or no check-run, or only `success`, `neutral` and `skipped` | no verdict |
| a state or a conclusion outside the table | no verdict, with a `warning:` (never a failure) |

So a check-run that is **skipped** never fails a pull request, and a failure is only judged once all
the checks of the head commit have finished: a red check next to one that is still running gives no
verdict yet. This adapter has been written from the documentation of the GitHub API and tested only
with fake programs, like the GitLab one: neither is tested against a live forge by the test suite.

**Expiry.** A subscription that is 24 hours old, or older, with no verdict from the forge is
`expired`, written even when the forge is in backoff or refuses the token. The forge speaks first: a
change that is merged is `merged`, however old the subscription.

### Approval and immediate arming

Review the change and its target first. `approve` compares `--sha` (40 hexadecimal digits) with
the open change's head and records an idempotent approval subscription for that SHA. It prints
`!<n> approved sha=<sha8> watch=<id>`. The subscription adds `action: "arm"`, `sha` and
`approvedBy` (the caller's session id or `null`); the verdict line adds `action: "arm"`. The
orchestrator's current address is the default subscriber for both commands.

`arm` runs without the daemon. It reads the head and requires a pipeline `running` at that SHA,
with no known conflict and no draft. If not already armed, it sends a SHA-bound GitLab `PUT` and
checks the state again. It then records an ordinary merge subscription and prints
`!<n> armed sha=<sha8> watch=<id>`. It does not create an approval subscription or a daemon action log.

Both require the GitLab host to be opted in. This is an accident guardrail, not a security boundary.
Until the sessions registry is drained at the public side, a session of a fleet that calls the vendored
`forge-watch.mjs approve` directly is not refused, because the guard reads the caller from its own
registry journal.
The SHA is sent to GitLab as a write precondition; the target branch is not enforced by approval or
arming. With `--repo`, a mismatch against a known `baseBranch` produces a warning; with explicit
forge coordinates there is no repository configuration to compare. GitHub has no arming adapter.
`approve` also warns if the heartbeat identifies watcher files modified after daemon startup;
the warning does not veto approval.

#### Approval refusals

These are exit `1`, with the reason on stderr and no subscription written. `arm` can already have
sent a `PUT` if its read-back could not confirm arming.

| Reason | Meaning |
|---|---|
| `stale-head` | `approve` was given a SHA other than the current head |
| `approval-by-session` | the caller is a launched worker outside the recorded orchestrator lineage |
| `registry-unreadable` | the journal could not be read or any of its lines is invalid (fail closed) |
| `change-not-open` | the forge reports a known state other than open |
| `change-unreadable` | the change, its state, or its head could not be read |
| `arming-disabled` | the host is not in `forge.arming.hosts` |
| `arming-not-supported` | the forge does not implement arming (`gh`) |
| `subscriber-missing` | no explicit subscriber and no usable orchestrator address |
| `precondition-not-met` | `arm` has no running pipeline on the head, sees a draft or conflict, or could not confirm the write |

#### Approval verdicts

The daemon compares an open change's head with the approved SHA before judging CI. It checks the
arming allow-list again before deciding whether to write. It arms only while the pipeline is
`running` on that SHA, and can request the merge when that pipeline is `success`. Each GitLab
`PUT` carries the approved SHA and is followed by a read-back. Drafts are not written to.
Ordinary CI, conflict and terminal verdicts also apply. The following additional verdicts are
approval-only, return `1` from `wait`, and repeat the verdict name in `cause`:

| Verdict | Meaning |
|---|---|
| `head-changed` | the open change no longer has the approved head |
| `arming-failed` | the budget of two failed or interrupted arm attempts has been exhausted |
| `merge-failed` | the budget of two failed or interrupted merge attempts has been exhausted |
| `no-pipeline` | the daemon saw no current pipeline three times in a row |
| `arming-disabled` | allow-list permission was removed or cannot be read, or the adapter cannot arm |

Notes on these verdicts:

- The retry budget of two `PUT`s is counted per subscription id, so a new `approve` after a terminal
  failure creates a new subscription and gets a fresh budget.
- `arming-disabled` after a successful arm (the host was removed from `arming.hosts`) is terminal, and
  the change may still merge on the forge.
- Order matters. An approval retires the plain subscription of the same change and subscriber, so
  the merge gives one verdict. A plain subscription made after an approval is a separate
  subscription and also gets its own verdict.

`forge-watch/actions.jsonl` is append-only and is not compacted. Lines carry `v: 1, ts, id, gesture, result, sha, http`
(`http` is the response status or `null`). An `attempted` line is flushed before the write so a
restart can count an interrupted attempt; the outcome is appended after read-back. The vocabulary is:

| Gesture | Results |
|---|---|
| `arm`, `merge` | `attempted`, `ok`, `unconfirmed`, `refused`, `draft`, `conflict` |
| `no-pipeline` | `absent` |
| `pipeline-seen` | `seen` |

### Change event stream v1

The daemon appends changed observations to `forge-watch/events.jsonl`. It keeps polling a previously
observed nonterminal change for up to 24 hours after its last observation even with no active
subscription. `tracking.jsonl` is an internal checkpoint; `events.jsonl` is compacted at 1 MiB,
keeping approximately the newest quarter on line boundaries.

Every event has `schema: 1, ts, project, change, sha, kind, pipeline, stage, done, total, job, url, cause`.
The kinds are `ci.waiting`, `ci.running`, `ci.failed`, `ci.canceled`, `ci.success`, `change.armed`,
`change.merged`, `change.closed` and `ci.other`. Missing details are `null`; URLs have credentials,
query strings and fragments stripped. `cause` is `job-failed` for `ci.failed`, `canceled`, `skipped`
or `manual` for `ci.canceled`, and `null` otherwise. The pure `readEventLine` export validates the
closed tables and warns and drops invalid lines.

GitLab reads the current pipeline's jobs for progress, including the current `stage` and
finished/total counts, and jobs and bridges for a failing pipeline. GitHub reads check-runs:
`pipeline` and `stage` are `null`, `done` and `total` count completed and total check-runs, and
`job` names the first failing check when failure is settled. A non-null `autoMergeRequest` (or
`auto_merge`) can produce `change.armed`; it reports forge state and does not enable writes from `gh`.

### Forge and repository configuration

`serve`, `approve` and `arm` read `forge.json` via `--config <path>`, then `MAGCC_FORGE_CONFIG`,
then `$XDG_CONFIG_HOME/jbr-orchestrator/forge.json` (or `~/.config/jbr-orchestrator/forge.json`).
For example:

```json
{"schemaVersion": 1, "arming": {"hosts": ["git.example.com"]}}
```

`arming.hosts` is an array of host names, matched without regard to case. Its absence means no arming.
The repository file is `<repo>/.orchestrator/repository.json`; its only optional key this release is
`baseBranch`, a Git branch name. `installCommand` is reserved for a later release and is an unknown
key here. Example: `{"schemaVersion": 1, "baseBranch": "release/stable"}`.

Both files are UTF-8 JSON objects, require `schemaVersion: 1`, and refuse unknown keys or invalid
values. A missing default file is neutral; a missing explicitly designated file is refused.
Refusals take the form `config-refused: <file>: <key path>: <reason>`. The closed
`FORGE_CONFIG_SCHEMA` and `REPOSITORY_CONFIG_SCHEMA` are exported by `scripts/lib/config-core.mjs`.

### The client side: `wait`

`wait <id>` polls the local files every 5 seconds and exits with the code of the verdict. It prints one
line, with the fields in this order, `<sha8 | cause | ->` being the first 8 characters of the merge
commit for `merged`, the cause when present and a dash otherwise, and `<url | ->` the address of the
change or of the pipeline:

```
WATCHER <verdict> <project> !<change> <sha8 | cause | -> <url | ->
WATCHER watcher-silent <project> !<change> <absent | stale | auth> -
```

`--json` prints the line of the journal instead (or an object with the verdict `watcher-silent`, the
id, the project, the change and the cause). A verdict that is in the journal **wins over** a silent
watcher. An unknown, malformed or removed id is exit `3` with nothing on standard output.

The watcher is **silent** (exit `2`) when there is no readable heartbeat (`absent`), when the next
beat is more than **90 seconds** late (`stale`), or when the daemon itself says its token is refused
(`auth`; it wins over `stale`). A heartbeat that is late by less than 90 seconds still counts as a
live watcher: `wait` goes on waiting for the verdict. A `wait` started before the first heartbeat of
the daemon is `absent`: the session then falls back on the bounded wait of its prompt suffix.

```console
$ node scripts/forge-watch.mjs wait w-1a2b3c4d
WATCHER merged team/tool !7 f0e1d2c3 https://git.example.com/team/tool/-/merge_requests/7
```

```console
$ node scripts/forge-watch.mjs list
heartbeat: ok 2026-12-14T23:42:33.833Z (next 2026-12-14T23:43:03.833Z, pid 4242)
active: 1
  w-9c0d1e2f team/tool !9 merged ORCH-MAIN since 2026-12-14T23:42:33.754Z
last verdicts: 2
  2026-12-14T23:42:33.799Z w-1a2b3c4d team/tool !7 merged -
  2026-12-14T23:42:33.817Z w-5e6f7a8b team/tool !8 merged -
```

### The daemon: rhythm, heartbeat and lock

- **Rhythm.** A round every 30 seconds. After an error (a 5xx, a 429, a program that fails, an
  answer that cannot be read) the state is `backoff` and the interval **doubles**, up to 300 seconds;
  it goes back to 30 seconds after a good round. A `Retry-After` header is honored, capped at **600
  seconds**. A 401 or a 403 (a refused token, and also a refusal for a rate limit) is state `auth`: a
  warning, a delay of 300 seconds, and a client sees a silent watcher. A change that cannot be read
  does not stop the others of the round.
- **Heartbeat.** After every round, even when there is nothing to watch, `heartbeat.json` is replaced
  with `v`, `ts`, `next` (the time of the next round, one delay after `ts`), `state` (`ok`, `backoff`
  or `auth`), `pid`, `startedAt` (daemon startup time) and `codeRoot` (the directory of the daemon script).
- **Lock.** While it runs, the daemon holds a pid file (below). A **second daemon is refused**. A pid
  file that names a dead process is taken over, with a warning; so is one that names a live process
  that is not a daemon (a reused process id), **where `/proc` can tell**. Without `/proc`, the identity
  of the process cannot be checked and the pid file and the heartbeat decide alone. The file is
  released when the daemon is asked to stop.
- **A subscription outside the tables** (an unknown `until`, a forge `none`) is dropped with a
  warning; the others are served. A line of more than 4 KiB is dropped with a warning too.

### State

The state folder is, in this order, `MAGCC_STATE_DIR`, then `$XDG_STATE_HOME/jbr-orchestrator/`
(when `XDG_STATE_HOME` is set and absolute), then `~/.local/state/jbr-orchestrator/`. It is separate
from the registry, which stays where it is. Folders are created `0700` and files `0600`. A file that is
**appended** is only ever appended to (one line is one write, at most 4 KiB), also through a link; a
file that is **replaced** is written to a temporary neighbor and renamed, and a link is replaced, its
target left alone.

| File (under the state folder) | Way | Content |
|---|---|---|
| `forge-watch/subscriptions.jsonl` | appended | `{ v: 1, evt: "subscribe", ts, id, forge, host, project, change, until, subscriber }`, or `{ v: 1, evt: "remove", ts, id }`; the active subscriptions are the subscribed minus the removed minus the judged |
| `forge-watch/journal.jsonl` | appended | one verdict per id, written once: `{ v: 1, ts, id, forge, host, project, change, until, subscriber, verdict, cause, sha, url, job }` |
| `forge-watch/heartbeat.json` | replaced | `{ v: 1, ts, next, state, pid, startedAt, codeRoot }` |
| `forge-watch/actions.jsonl` | appended | approval observations and write-ahead attempts and outcomes |
| `forge-watch/events.jsonl` | appended and compacted | change event stream v1 |
| `forge-watch/tracking.jsonl` | replaced | internal event tracking checkpoint |
| the pid file of the daemon, in the folder `forge-watch` | replaced | the process id of the running daemon, named `serve` with the extension `pid` |
| `monitor/cursor.json`, `monitor/batches.jsonl` | replaced, appended | see "Monitor" |
| `questions/asked.jsonl`, `questions/answered.jsonl` | appended (by the question hooks) | see "`questions`" |

A line that is malformed, or outside a vocabulary, is dropped with a `warning:`, never an exception.
A daemon that is restarted re-derives its active subscriptions from the files, without a duplicate
verdict. The subscription of a session that was closed stays active and its verdict is written with
nobody to read it: `remove` cleans it.

### Running the daemon

`serve` runs in the **foreground** and the user supervises it: a terminal multiplexer, or a user
service of the init system. `node scripts/forge-watch.mjs unit --print` prints a systemd user unit
with the current Node executable, the absolute script path, explicit `PATH` and
`WantedBy=default.target`. It does not call `systemctl` or install anything. Run it with the
desired `gh` and `glab` on `PATH`. If you use a custom state or config location, make it available
in the service environment as well. A unit can look like this:

```ini
[Unit]
Description=Forge watcher

[Service]
Environment=PATH=<folder of gh and glab>:/usr/bin:/bin
ExecStart=<node> <tool>/scripts/forge-watch.mjs serve
Restart=on-failure
```

The **`PATH` must be explicit**: a service does not get the one of an
interactive shell. Check the authentication in that minimal environment before relying on it, with
the program of the forge you use (the expected answer starts with `HTTP/` and ends with `200`):

```sh
env -i HOME="$HOME" PATH=<folder of glab>:/usr/bin:/bin glab api --hostname <host> -i "projects/<url-encoded path>" | head -1
```

## Monitor

An approval verdict with `action: "arm"` and `verdict: "merged"` is printed as
`MERGED <project> !<change> <sha8>` in place of `WATCHER`. It uses the same subscriber filter and
batch ordering as ordinary forge verdicts. `wait` still uses `WATCHER`.

`scripts/monitor.mjs [--once] [--threshold <tokens>] [--window <seconds>] [--harness claude-code|none]`
is what wakes the orchestrator for the things it would otherwise have to poll. Node 24 or later, no
dependency. The orchestrator starts it as a **background command**; it prints its **first batch** of
lines and **exits**, and that output wakes the orchestrator, which deals with the batch and **starts
the monitor again at once**: a monitor that is not started again stays off, silently. Exit codes:
`0`, `2` for a usage error (a `monitor: <message>` line on the error output, nothing on standard
output, nothing written).

| Option | Effect |
|---|---|
| `--once` | one pass now; the lines that are ready are printed, then it ends, even with no line; the window does not apply |
| `--window <seconds>` | 0 to 120, 45 by default: a batch is printed that long after its first line, so that what comes together leaves together |
| `--threshold <tokens>` | the context size above which a `CONTEXT` line is added, `200000` by default; "above" is strict |
| `--harness claude-code\|none` | where the list of sessions comes from: the adapter of the repository, or `none` (no program is ever run, and there is no `OPENED` or `CLOSED` line; the `WATCHER` verdicts remain, and the `CONTEXT` line too, but only in a batch that has other lines, when the context is above the threshold and the transcript of the orchestrator can be read) |

**What it reads, and what it leaves out.**

| Source | Line | Left out when |
|---|---|---|
| the journal of the forge watcher (only the complete lines added since the last pass) | `WATCHER <project> !<change> <verdict> <sha8 \| cause \| -> <url \| ->` (the commit only for `merged`) | the subscriber of the verdict is not the orchestrator. If the registry cannot be read (a bad line, or no registry) every verdict is **kept**, with a `warning:` for a bad line: a lost verdict costs more than a wake |
| the list of the harness (`claude agents --json --all`, read every 20 seconds in background mode and once with `--once`) | `OPENED <name>` for a session that came into the list, `CLOSED <name>` for one that left it | `OPENED` for a session the registry says it launched; `CLOSED` for a session the registry closed less than 60 seconds ago. A list that cannot be read is a `warning:`, not an empty list: nobody is said to be closed |
| the questions of the sessions (`questions/asked.jsonl`, only the lines added since the last pass) | `QUESTION <name> — <header>` | the question has an answer later than it; the session is closed, is the orchestrator or was not launched by the tool; the question is older than 24 hours. Questions of OpenCode sessions are not read (see `questions`) |
| the thread (only the lines added since the last pass) | `MESSAGE <from> (<name>) <id> — <text>` for a `MESSAGE` whose recipients include `S0`; `SIGNAL <kind> <from> (<name>) <id>` for a `BLOCKED` or `ERROR` that a model wrote (`writer: model`) | the line is older than 24 hours; a `BLOCKED` written by a report is not a signal |
| the deliveries to OpenCode sessions | `DELIVERY-FAILED <address> <id>` | the delivery succeeded, or 30 minutes have not passed since the message |
| the transcript of the orchestrator (the session of its last `orchestrator` line) | `CONTEXT <n>k (threshold <s>k)`, last | the context is not above the threshold |

**When to expect silence.** The monitor compares session IDs between list reads. A worker that
finishes or goes idle while it is still listed produces no `CLOSED` line. The monitor does not emit a
line for registry `report` entries or `closable` verdicts, nor for the state lines of the thread
(`DONE`, `WAITING_CI`, a `BLOCKED` that a report wrote). For example, a tool-launched worker can finish
on a local remote and write its report while the monitor keeps waiting: there is no forge verdict, its
launch is filtered, and a recent close by the tool is filtered too. A `MESSAGE` addressed to `S0`, a
question and a `BLOCKED` or `ERROR` that a model wrote do wake it.

**The messages sources print each entry once.** With no cursor they replay the **last 24 hours** and
nothing older. What a batch printed is remembered by key (member `seen` of its line in
`monitor/batches.jsonl`), so an entry is not printed again after a restart or when the cursor was lost.
Texts are shown on one line, without control characters, and a text longer than 240 characters is cut.

**Delivery to OpenCode sessions.** For each `MESSAGE` addressed to an open, numbered OpenCode session the
monitor runs `scripts/sessions.mjs deliver --id <id> --json`, at most once every 30 seconds, until it
exits `0` or 30 minutes have passed since the message. Then it prints one `DELIVERY-FAILED <address> <id>`
line for each address that was not reached and tries no more. The deliveries still being tried are kept
in the cursor. While no turn can be started (`harness-not-supported`, or `invalid-turn` for the adapter of
OpenCode, which needs a model that `deliver` does not pass yet), `deliver` refuses and the line appears after
30 minutes.

The context is the input, the cache read and the cache written of the **last call of the main
conversation**; a sub-agent call and a `<synthetic>` message are not calls, and the output tokens
are not part of it (one reader of transcripts is shared by the monitor, the overview and the task
cost: see "Task cost"). `<n>` is the number of tokens over 1000 with at most 3 decimals, a dot, no
grouping and no trailing zero: `250k`, `200.001k`. A `CONTEXT` line only **rides on a batch**: a high
context with nothing else to say is not a batch, and `/overview` is the way to check it at any time.
A transcript that cannot be read gives the batch without the line, with a `warning:`.

**Closure on a `pushed` verdict.** When the newest verdict of an open session that the orchestrator
launched (its `launcherSessionId` is in the lineage of the orchestrator) is `pushed`, the monitor runs
`sessions.mjs close <name> --session-id <id> --work-pushed --json`, once per verdict. Everything fails
closed: the verdict must be recorded by the session under its own name, after its launch, within the last
24 hours; no `closed` line of the session may be as new as it; **no `state` line `working` or `blocked`,
and no `report` line, of the session may be newer than it** (a session that worked again since has said
nothing about what it did after); and a registry with a line that cannot be read closes nothing. Only a
`pushed` verdict closes: a report, even a clean one, never does.

A session records its verdict during its turn, so the first try often meets `session-active`. A refusal
whose reasons are **all transient** (`session-active`, `state-unreadable`, `facts-unreadable`) does not
consume the closure: it is tried again every 30 seconds for 10 minutes after the first try, with no
line. A success, a durable refusal (any other reason, or an answer that is not a refusal with reasons)
or the end of the 10 minutes consumes it, and a refusal prints one `CLOSE-REFUSED <name> — <reasons>`
line, once. The try is reserved by creating the folder `monitor/closures/<sha256 of "<session id>|<ts of
the verdict line>">` (`mkdir`, atomic), so two monitors never run it twice; a transient refusal releases
the folder and keeps `monitor/closures/<same hash>.retry` (`{ first, last }`, in milliseconds), which is
removed when the closure is consumed or the session is no longer a candidate. The files and the
folder are 0700 / 0600; a replay of the registry does not run a consumed closure again.
A session that was not launched through the `claude --bg` path of `launch` has no `launcherSessionId`
on its `launched` line: the sessions launched through the tmux runner or an OpenCode session
supervised by the tool are never selected by this closure (fail closed); close them by hand.

**State.** `monitor/cursor.json` (replaced) says where the last pass stopped. If it is missing or
invalid, the monitor starts at the current end of the watcher journal and takes the current session
list as its baseline. That snapshot produces no output: a session already on the list does not
produce `OPENED`, and existing watcher verdicts are not replayed (the messages sources replay their
last 24 hours, once each). An invalid cursor also gives a `warning:`. The cursor also holds the position
in `questions/asked.jsonl` and in the thread, and the deliveries being tried.
`monitor/batches.jsonl` (appended) records `{ ts, emitted, retained, dropped, seen? }` when a
batch is printed or a `--once` pass only filters events. A background monitor with only filtered
events keeps waiting; it records those counts if it later prints a batch. For tests,
`MAGCC_MONITOR_TEST_POLL_MS` replaces the pause between two passes and the time between two reads of
the list of the harness, `MAGCC_MONITOR_TEST_NOW` (an ISO instant) is the clock of the messages sources,
and `MAGCC_MONITOR_TEST_DELIVER` (a program) is run as `<program> --id <id> --json` in place of
`sessions.mjs deliver`.

```console
$ node scripts/monitor.mjs --once
WATCHER team/tool !8 merged 3b4c5d6e https://git.example.com/team/tool/-/merge_requests/8
OPENED EXPERIMENT
CLOSED PLAN-B
QUESTION EXPERIMENT — Scope
MESSAGE S2 (PLAN-C) f-0123456789abcdef — need a decision on the branch
SIGNAL BLOCKED S1 (PLAN-A) f-0123456789abcde0
DELIVERY-FAILED S3 f-0123456789abcde1
CONTEXT 248k (threshold 200k)
```

## Overview and the handover threshold

`scripts/overview.mjs [--json] [--threshold <tokens>] [--base <branch>]` prints one page for the
orchestrator to read before it acts, and checks the context of its own conversation. It is what the
`/overview` command runs. Node 24 or later, no dependency. It **only reads**: the registry, the list
of the harness (through the adapter), git (it does **not** fetch) and the transcript of the
orchestrator. `--threshold` is a whole number of tokens, `200000` by default; `--base` is the branch
the plans are read on, `main` by default. Exit codes: `0`, `2` for a usage error. A problem (a bad
journal line, a list of the harness that cannot be read, a plan outside the vocabularies, no
repository, no `origin/<base>`) is a `warning:` line on the error output: it never changes the exit
code and never stops the page.

The page, in this order:

- **Orchestrator**: the address set by `orchestrator --set` (name and ref), or `address not set`.
- **Context**: the size of the context of the orchestrator, in thousands of tokens, with the
  threshold; **`handover due` is added when the context is strictly above the threshold**. That is
  the measure that tells the orchestrator to run `/handover`, instead of a judgment: the same figure,
  with the same threshold, as the `CONTEXT` line of the monitor. When the transcript cannot be read
  the figure is `unknown`.
- **Sessions**: the sessions of the snapshot of the registry (the orchestrator itself left out): those
  the journal knows, in the order of their first line, then the live sessions it does not know,
  marked `unmanaged`.
- **Worktrees**: the **linked** worktrees of the repository (not the main one), with their branch
  (`(detached)` when there is none), `dirty` or `clean`, and the commits ahead of `origin/<base>`
  (`ahead ?` when that branch does not exist).
- **Plans**: the human views `plan-*.md` that sit directly in `docs/plans` on `origin/<base>` (what
  the working folder holds is not read), with the status of the frontmatter and the phases done out of
  the phases of the summary table. A status or a phase status outside its vocabulary is a `warning:`
  and is ignored.
- **To close**: the sessions that are not closed and whose **last verdict** in the journal is
  `closable`. It is a fact of the journal, not a decision: closing goes through the guards of
  `close` or `close-and-clean`.

An empty section prints `(none)`. A control character in a name is printed as `?`. With `--json`, an
object with `schema` (1), `generatedAt`, `base`, `orchestrator` (`{ name, ref, sessionId }` or `null`),
`context` (`{ tokens, threshold, handoverDue }`, `tokens` being `null` when unknown), `sessions`
(`{ name, ref, sessionId, state, plan, unmanaged }`), `worktrees` (`{ path, branch, dirty, ahead }`),
`plans` (`{ id, status, phases: { todo, inProgress, done } }`) and `toClose` (`{ name, sessionId }`).

```console
$ node scripts/overview.mjs
Orchestrator: ORCH-MAIN (0f0f0f0f)
Context: 248k (threshold 200k) - handover due
Sessions:
  working  1234abcd  PLAN-A - plan-a.agent.md
  idle     5678ef01  PLAN-B - plan-b.agent.md
  working  9abc0def  EXPERIMENT [unmanaged - never closable]
Worktrees:
  feat/plan-a  /work/wt-a  dirty  ahead 1
  feat/plan-b  /work/wt-b  clean  ahead 0
Plans (origin/main):
  plan-a  in-progress  1/3 phases done
  plan-b  done  2/2 phases done
To close:
  PLAN-B
```

## Task cost

`scripts/task-cost.mjs <session-id> [--json] [--prices <file>]` says what one task cost: the main
transcript of the session and those of its sub-agents, read by the shared reader of transcripts
(`scripts/lib/harness/claude-code-transcript.mjs`, kept apart from the harness adapter). Node 24 or
later, no dependency. It reads the transcripts under `~/.claude/projects/<folder>/<session id>.jsonl`
and `<session id>/subagents/`, from the home folder of the process. The cost is the **price of the
tokens at the public API rate**: a figure to compare tasks with, not a bill. A session id that does
not match `^[\w-]+$` is a usage error. The table of prices does not carry the long-prompt rates: a
call above the length at which a model is priced higher (the table says it for the fast-tier model,
100000 tokens) is under-valued, so the cost stays a lower bound.

It reports the duration, the number of calls, the models, the tokens (input, output, cache read,
cache written) and the cost. A call that appears in several files counts once (the copy with the
earliest time). The cost of one call, in dollars, with the prices per million tokens, is
`input * price.input + cacheWrite5m * price.input * ttl_5m + cacheWrite1h * price.input * ttl_1h
+ cacheRead * price.cache_read + output * price.output`.

**The table of prices** is a JSON file, `scripts/task-cost-prices.json` (the tool has no dependency,
so no reader of another format): `as_of` (a date), `cache_write_multiplier` (`ttl_5m`, `ttl_1h`) and
`models`, a map from a model id to `{ input, output, cache_read }`; a key that ends with `*` is a
prefix, the exact id wins, then the longest prefix. It holds at least the model of each tier of
`setup/model-policy.toml`. These are public prices recorded at a date: they will age, so read `as_of`,
and replace the table for one run with `--prices <file>`. A field outside the table is ignored with a
`warning:`; a malformed price is ignored with a `warning:`.

**A model with no price is never guessed.** The cost is computed on the models that are known, the
result is marked `lowerBound: true`, and a `warning:` names the model. The text names it too:
`$0.0000 (lower bound: no price for <model>, ...)` is a missing price, not a free session.
A transcript that cannot be read gives no result: exit `1`, with `task-cost: no readable transcript
for session <id>`. Exit codes: `0` done, `1` not found or unreadable (a table that cannot be read
included), `2` usage error. `--json` prints `id`, `startedAt`, `endedAt`, `durationMs`, `calls`,
`tokens`, `models` (the same figures per model, with `costUsd` or `null`), `costUsd`, `lowerBound`
and `pricesAsOf`. `close-and-clean` quotes the same figure (its `cost` line and the `cost` of its
`cleaned` line), so that the cost is read **before** a session is closed.

```console
$ node scripts/task-cost.mjs 0f0f0f0f-0000-4000-8000-0000000000b2
Task cost for 0f0f0f0f-0000-4000-8000-0000000000b2
  duration: 7950 s
  calls:    7
  models:   claude-haiku-5-5, claude-sonnet-5-5
  tokens:   input 43, output 11030, cache read 426495, cache written 141000
  cost:     $0.4642 (API-equivalent price, prices as of 2026-12-14)
```
