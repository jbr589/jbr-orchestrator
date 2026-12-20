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
| `harness` | Adapter ID on `launched`: `claude-code` or `opencode`. Older entries and implicit Claude Code background launches can omit it. |
| `tmux` | On `window`: `{ socket, server_pid, server_started, window_id, pane_id }`. `socket` is the configured server name; PID and start time are positive integers; window and pane are tmux IDs such as `@7` and `%8`. |
| `state` | One of `working`, `blocked`, `idle`, `stopped`, `done`, `failed`, `closed`, `unknown`. |
| `branch` | Name of the local branch that was deleted, on `cleaned` only (absent when it was not deleted). |
| `cost` | `{ durationMs, costUsd, lowerBound }` of the task, on `cleaned` only: see "Task cost". |
| `partial` | `true` when a removal failed after the session was stopped, `false` otherwise, on `cleaned` only. |
| `reasons` | List of refusal reasons, on `close-refused` only. |
| `verdict` | `closable` or `remaining`, on `verdict` only. |
| `to` | Destination of a message, on `report` only. |
| `summary` | First line of the message, scrubbed, at most 200 characters, on `report` only. |

### Events and who writes them

| `event` | Written by | When |
|---|---|---|
| `launched` | `launch --confirm` | a managed session was launched |
| `window` | `open`, `launch --confirm`, `resume --confirm` | a tmux window was created for a registered session; both `name` and `sessionId` are required |
| `orchestrator` | `orchestrator --set` | the address that sessions report to was set or changed (`name`, `ref`, `sessionId`, `pid`) |
| `state` | `status` | the state of a launched session changed since the last line that recorded it |
| `verdict` | `verdict` | a plan session recorded that it can be closed (`closable`) or that something remains (`remaining`) |
| `close-refused` | `close` | the guard refused; `reasons` says why (not written by `--check`) |
| `closed` | `close`, `close-and-clean` | the session was stopped after the guard accepted |
| `cleaned` | `close-and-clean` | the worktree and the local branch of a closed session were removed (`worktree`, `branch`, `cost`, `partial`); written once `closed` is, with only the gestures that worked |
| `report` | the `report-detect` hook | a launched session sent a message to another session |

`list` writes nothing. `orchestrator --set` writes no `state` line.

### Closed vocabularies

`event`, `state`, `verdict` and the refusal `reasons` are closed. A value outside its table is
never kept as is: a line with an unknown `event` or `verdict` is dropped with a `warning:` line on
the error output, an unknown `state` is recorded as `unknown`, an unknown reason is dropped from
`reasons`. A reader ignores a line whose `event` it does not know, and a line that is not a JSON
object. On a `cleaned` line, a `cost` that is not `{ durationMs >= 0, costUsd >= 0, lowerBound: boolean }`
and a `partial` that is not a boolean are dropped from the line, with a `warning:`, never cast.

There are 24 reasons. The first twelve are the refusals of `close`; the twelve after them are
added by `close-and-clean` (its guard is a separate one, described under `close-and-clean`). The
vocabulary is one: any of the 24 is accepted in `reasons`, and a twenty-fifth is dropped.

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

The **forge** is read only by `close` and `close-and-clean` (and by the forge watcher, which has
adapters of its own), and is deduced from the `origin` remote of the repository: a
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

With `--confirm` it starts the session using the configured runner and appends a `launched` line. The
checks, each one a refusal when it fails:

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

### `verdict`

`verdict --name N --closable | --remaining` appends a `verdict` line for a session the tool
launched (`not-registered` otherwise). It is run by the **plan session itself** at the end of its
plan, after `/ask-can-close`. A verdict older than later activity of the session is stale and the
guard of `close` ignores it.

### `status`

`status [--json]` prints the snapshot: the orchestrator address, each launched session with its
state and its artifacts, and the live sessions the journal does not know, marked `unmanaged`, which
are never closable. It appends a `state` line for each launched session whose state changed.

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
```

The facts are collected **at the moment of closing**, never from an earlier reading, and the guard
**fails closed**: a fact that is missing or unreadable is a refusal. A session is closed only when
all of these hold:

- the session is in the journal (a session outside it is never closable) and is not working or
  waiting for input;
- its plan is `done` on `origin/<base>` (default `main`), after a `git fetch`;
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

### `close-and-clean`

```
node scripts/sessions.mjs close-and-clean <name> [--session-id S] [--confirm] [--json] [--base B] [--forge gh|glab|none]
```

`close-and-clean` stops a session of the registry and then removes **its** worktree and **its** local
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

## Forge watcher

`scripts/forge-watch.mjs` watches merge requests and pull requests so that nobody has to poll them.
Node 24 or later, no dependency. It is a deterministic daemon with **no model call**: it asks the
forge, once per round, **one request per change** (a forge, a host, a project and a change number)
whatever the number of subscribers, and writes one **verdict** per subscription. It **only reads**:
it never merges, never arms a merge and never writes to the forge. Exit codes of every command:
`0` OK (`merged`), `1` negative (`failed`, `closed`, `not-found`, `expired`), `2` silent watcher, `3`
unknown id, `4` invalid usage (a `forge-watch: <message>` line and the usage on the error output,
nothing on standard output).

### Commands

| Command | Effect |
|---|---|
| `serve [--interval <seconds>] [--rounds <n>]` | the daemon, **in the foreground**: one round every `--interval` seconds (30 by default); `--rounds` stops after that many rounds (it is there for tests); a heartbeat after every round |
| `subscribe (--repo <path> \| --forge gh\|glab --host <host> --project <path>) --change <n> --until merged --subscriber <name>` | records a subscription and prints its id |
| `wait <id> [--json]` | reads the **local files only**, never runs a program, and prints the verdict once there is one |
| `list [--json]` | the active subscriptions, the heartbeat and the 20 latest verdicts |
| `remove <id>` | removes a subscription (an unknown id is exit `3`) |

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
- Two subscribers of one change cost one request.

### Verdicts

The closed vocabularies are `merged | failed | closed | not-found | expired` for the verdict and
`job-failed | canceled | skipped | manual` for the cause of a `failed`. A value outside a table is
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
| open, with no pipeline for the head commit, or one that is going, or `success`, or a merge under way (`locked`) | no verdict: the merge is awaited |
| a state or a status outside the table | no verdict, with a `warning:` |

The detailed merge status never decides. The jobs and bridges are paged up to **10 pages**; past
that, the verdict is judged on what was read, with a `warning:`.

**GitHub** (`gh api -i repos/<owner>/<repo>/pulls/<n>`, then, for an open pull request only,
`gh api -i "repos/<owner>/<repo>/commits/<sha>/check-runs?per_page=100&page=<k>"` for the head
commit, following the `Link` header with `rel="next"`, at most 10 pages). The host name is passed
(`--hostname`) only for an instance other than GitHub's own.

| What the forge says | Verdict |
|---|---|
| a merge time (`merged_at`) is set | `merged` (the merge commit and the address) |
| closed with no merge time | `closed` |
| not found (404, whether the program exits `1`, as `gh` does, or `0`) | `not-found` |
| open, and **every** check-run of the head commit is `completed`, with a `failure` or `timed_out` conclusion | `failed`, cause `job-failed` (the first failing check-run is named) |
| the same, with a `cancelled` conclusion | `failed`, cause `canceled` |
| the same, with an `action_required` conclusion | `failed`, cause `manual` |
| open, and a check-run is not `completed`, or no check-run, or only `success`, `neutral` and `skipped` | no verdict |
| a state or a conclusion outside the table | no verdict, with a `warning:` (never a failure) |

So a check-run that is **skipped** never fails a pull request, and a failure is only judged once all
the checks of the head commit have finished: a red check next to one that is still running gives no
verdict yet. This adapter has been written from the documentation of the GitHub API and tested only
with fake programs, like the GitLab one: neither is tested against a live forge by the test suite.

**Expiry.** A subscription that is 24 hours old, or older, with no verdict from the forge is
`expired`, written even when the forge is in backoff or refuses the token. The forge speaks first: a
change that is merged is `merged`, however old the subscription.

**Read only, by test.** Every command line the adapters build is an `api` call that reads: none
carries a method flag (`-X`, `--method`), a field flag (`-f`, `-F`, `--field`, `--raw-field`), an
input (`--input`) or the word `merge`. The tests check that on every call of the fake programs.

### The client side: `wait`

`wait <id>` polls the local files every 5 seconds and exits with the code of the verdict. It prints one
line, with the fields in this order, `<sha8 | cause | ->` being the first 8 characters of the merge
commit for `merged`, the cause for `failed` and a dash otherwise, and `<url | ->` the address of the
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
  or `auth`) and `pid`.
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
| `forge-watch/heartbeat.json` | replaced | `{ v: 1, ts, next, state, pid }` |
| the pid file of the daemon, in the folder `forge-watch` | replaced | the process id of the running daemon, named `serve` with the extension `pid` |
| `monitor/cursor.json`, `monitor/batches.jsonl` | replaced, appended | see "Monitor" |

A line that is malformed, or outside a vocabulary, is dropped with a `warning:`, never an exception.
A daemon that is restarted re-derives its active subscriptions from the files, without a duplicate
verdict. The subscription of a session that was closed stays active and its verdict is written with
nobody to read it: `remove` cleans it.

### Running the daemon

`serve` runs in the **foreground** and the user supervises it: a terminal multiplexer, or a user
service of the init system. The tool ships no service file and installs nothing. As a text example
for a user service of systemd, saved by the user as `forge-watch.service` in their own units folder
(`<tool>` is the absolute path of this repository, `<node>` the absolute path of `node`, and the first
folder of `PATH` the one that holds the `gh` and `glab` programs):

```ini
[Unit]
Description=Forge watcher

[Service]
Environment=PATH=<folder of gh and glab>:/usr/bin:/bin
ExecStart=<node> <tool>/scripts/forge-watch.mjs serve
Restart=on-failure
```

Add an `[Install]` section that is wanted by the default target of the user manager if the service
must start with the session. The **`PATH` must be explicit**: a service does not get the one of an
interactive shell. Check the authentication in that minimal environment before relying on it, with
the program of the forge you use (the expected answer starts with `HTTP/` and ends with `200`):

```sh
env -i HOME="$HOME" PATH=<folder of glab>:/usr/bin:/bin glab api --hostname <host> -i "projects/<url-encoded path>" | head -1
```

## Monitor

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
| the transcript of the orchestrator (the session of its last `orchestrator` line) | `CONTEXT <n>k (threshold <s>k)`, last | the context is not above the threshold |

**When to expect silence.** The monitor compares session IDs between list reads. A worker that
finishes or goes idle while it is still listed produces no `CLOSED` line. The monitor does not relay
direct messages or emit a line for registry `report` entries or `closable` verdicts. For example, a
tool-launched worker can finish on a local remote and deliver its report directly while the monitor
keeps waiting: there is no forge verdict, its launch is filtered, and a recent close by the tool is
filtered too. Use the direct message channel for the report.

The context is the input, the cache read and the cache written of the **last call of the main
conversation**; a sub-agent call and a `<synthetic>` message are not calls, and the output tokens
are not part of it (one reader of transcripts is shared by the monitor, the overview and the task
cost: see "Task cost"). `<n>` is the number of tokens over 1000 with at most 3 decimals, a dot, no
grouping and no trailing zero: `250k`, `200.001k`. A `CONTEXT` line only **rides on a batch**: a high
context with nothing else to say is not a batch, and `/overview` is the way to check it at any time.
A transcript that cannot be read gives the batch without the line, with a `warning:`.

**State.** `monitor/cursor.json` (replaced) says where the last pass stopped. If it is missing or
invalid, the monitor starts at the current end of the watcher journal and takes the current session
list as its baseline. That snapshot produces no output: a session already on the list does not
produce `OPENED`, and existing watcher verdicts are not replayed. An invalid cursor also gives a
`warning:`. `monitor/batches.jsonl` (appended) records `{ ts, emitted, retained, dropped }` when a
batch is printed or a `--once` pass only filters events. A background monitor with only filtered
events keeps waiting; it records those counts if it later prints a batch. For tests,
`MAGCC_MONITOR_TEST_POLL_MS` replaces the pause between two passes and the time between two reads of
the list of the harness.

```console
$ node scripts/monitor.mjs --once
WATCHER team/tool !8 merged 3b4c5d6e https://git.example.com/team/tool/-/merge_requests/8
OPENED EXPERIMENT
CLOSED PLAN-B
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
result is marked `lowerBound: true` (the text says `lower bound`), and a `warning:` names the model.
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
