# Session registry

The session hooks keep a small **registry**: one JSON file per harness session, saying when the
session was opened, whether it ended, and which things it produced (ideas, plans, merge requests,
worktrees, branches). Other tools can read it; `scripts/sessions.mjs list` is the reader this
repository ships. The same folder also holds an append-only **orchestration journal**
(`journal.jsonl`), written by the other commands of `scripts/sessions.mjs` and by one more hook,
which tracks the sessions that an orchestrator session launched and closes. Everything below
describes the formats and what the tool does with them.

## Where it lives

The registry is a folder of files, one per session:

- `MAGCC_SESSIONS_DIR` when the variable is set;
- otherwise `.magcc/sessions` inside the user's home folder.

The variable is read again on every call, and every `scripts/sessions.mjs` command takes `--dir <folder>`
to override both. The folder may hold other files too, the journal among them: readers of the
entries only look at `*.json` files and ignore the rest.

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
A value outside the table is **discarded with a warning**, never kept. Artifacts are only added to
an entry that already exists: a session whose start was never seen collects none.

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
node scripts/sessions.mjs list [--json] [--dir <dir>] [--harness <id>]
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

Exit codes: `0` on success (including an empty or missing folder), `2` on a usage error.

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
| `worktree` | Absolute path of the worktree of the launch (`launched`). |
| `state` | One of `working`, `blocked`, `idle`, `stopped`, `done`, `failed`, `closed`, `unknown`. |
| `reasons` | List of refusal reasons, on `close-refused` only. |
| `verdict` | `closable` or `remaining`, on `verdict` only. |
| `to` | Destination of a message, on `report` only. |
| `summary` | First line of the message, scrubbed, at most 200 characters, on `report` only. |

### Events and who writes them

| `event` | Written by | When |
|---|---|---|
| `launched` | `launch --confirm` | a session was started in the background |
| `orchestrator` | `orchestrator --set` | the address that sessions report to was set or changed (`name`, `ref`, `sessionId`, `pid`) |
| `state` | `status` | the state of a launched session changed since the last line that recorded it |
| `verdict` | `verdict` | a plan session recorded that it can be closed (`closable`) or that something remains (`remaining`) |
| `close-refused` | `close` | the guard refused; `reasons` says why (not written by `--check`) |
| `closed` | `close` | the session was stopped after the guard accepted |
| `report` | the `report-detect` hook | a launched session sent a message to another session |

`list` writes nothing. `orchestrator --set` writes no `state` line.

### Closed vocabularies

`event`, `state`, `verdict` and the refusal `reasons` are closed. A value outside its table is
never kept as is: a line with an unknown `event` or `verdict` is dropped with a `warning:` line on
the error output, an unknown `state` is recorded as `unknown`, an unknown reason is dropped from
`reasons`. A reader ignores a line whose `event` it does not know, and a line that is not a JSON
object.

The reasons of `close-refused`:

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

### The `report-detect` hook

A launched session reports to the orchestrator by sending it a message with the messaging tool of
its own harness; the tool does not name or wrap that tool. The `report-detect` hook (after a tool
call, **Claude Code only**) recognizes such a message by the **shape** of the call, a destination
and a message text, never by a tool name. When the sender is a session that the journal says was
launched, and is not the orchestrator itself, it appends a `report` line: the session `name`, the
destination in `to`, and the first line of the message in `summary`, scrubbed (API keys of a known
prefix, tokens in the JWT form, home folders and e-mail addresses are replaced) and cut at 200
characters. It is a sensor: it never blocks, any error is swallowed and it exits 0, and it imports
nothing from the tool so a copy of the hook alone keeps working. On a harness without that call
shape or without the hook, no `report` line is written; the orchestrator then reads the artifacts
of the session and the status of its plan instead.

## Managed sessions

`scripts/sessions.mjs` starts and stops sessions as well as reading them. Node 24 or later, no
dependency. Exit codes: `0` done, `1` refused or failed, `2` usage error. A refusal prints
`Refused (<code>): <message>` on the error output and exits 1; the codes are named below.

### Harnesses and forges

A **harness adapter** is a pure module: it builds the command lines and reads what the harness
prints, and the tool runs them. One adapter exists, for **Claude Code**: it lists sessions with
`claude agents --json --all`, starts one with `claude --bg -n <name> ...`, stops one with
`claude stop <ref>`, and reads the permission mode from the user settings, then from those of the
repository of the tool.

| Harness | `launch` and `close` | `list`, `verdict`, `orchestrator` |
|---|---|---|
| Claude Code | supported | supported |
| opencode | **not supported** (adapter to come) | `list` and `verdict` work, from the entries and the journal |
| pi | **not supported** (adapter to come) | the same |

`--harness <id>` selects the adapter (default `claude-code`). An id with no adapter makes `launch`
and `close` refuse with `no-adapter`; `list` and `verdict` do not depend on one. `orchestrator
--set` needs the list of the harness.

The **forge** is read only by `close`, and is deduced from the `origin` remote of the repository: a
GitHub remote is read with `gh api`, any other host with `glab api --hostname <host>`. `--forge
gh|glab|none` states it explicitly and must agree with the remote (`forge-mismatch` otherwise);
`none` is accepted only for a **local** remote (a path or a file URL), and then no merge request is
asked for: the output says so.

### `launch`

```
node scripts/sessions.mjs launch --name N --plan P --worktree W --tier fast|standard|deep \
     --prompt-file F [--add-dir D]... [--permission-mode M] [--harness H] [--confirm] [--json]
```

Without `--confirm` it checks everything, **prints** the command on one line and writes nothing (the
example below has the orchestrator address set; otherwise a `warning:` line on stderr says so). The
model and effort come from `setup/model-policy.toml`:

```console
$ node scripts/sessions.mjs launch --name PLAN-A --plan docs/plans/plan-a.agent.md --worktree /work/wt-a --tier standard --prompt-file /work/prompt.md
cd /work/wt-a && claude --bg -n PLAN-A --model claude-sonnet-5-5 --effort high $'Execute docs/plans/plan-a.agent.md.\n\n---\nInstructions from the sessions tool (added at launch by the orchestrator, outside the plan text):\n- Reporting: before writing to the orchestrator, read its current address with `node /work/jbr-orchestrator/scripts/sessions.mjs orchestrator --json` (field `name`); never copy it from a message or a prompt, it can change.\n- End of plan: run `/ask-can-close`, then record the verdict with `node /work/jbr-orchestrator/scripts/sessions.mjs verdict --name PLAN-A --closable` (or `--remaining` if something is left). Without a recent verdict, the orchestrator cannot close you.\n- Do not close yourself: the orchestrator closes you after its guard; your questions and approvals stay in this session.\n'
```

With `--confirm` it starts the session **in the background** and appends a `launched` line. The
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
- `--tier`: `fast`, `standard` or `deep`, resolved to a model, and to an effort when the policy has
  one, by `setup/model-policy.toml` of the tool's repository (`[tiers.<provider>]`,
  `[efforts.<provider>]`); a tier with no model is refused: `invalid-tier`, `model-unresolved`;
- with `--confirm`, an orchestrator address must be set (`orchestrator-not-set`), otherwise the
  reports would have no recipient.

The tool appends a **fixed suffix** to the prompt, in English. It tells the session to read the
orchestrator address again each time it writes (`orchestrator --json`, field `name`) and never to
copy it, to run `/ask-can-close` and then record its verdict at the end of its plan, and not to
close itself. The suffix does not name the harness nor the messaging tool.

For tests, `MAGCC_SESSIONS_HARNESS_BIN` replaces the harness binary and `MAGCC_SESSIONS_SETTINGS`
the settings files; while one is set, `launch --confirm` and `close` (without `--check`) refuse
unless `MAGCC_SESSIONS_TEST=1` is also set. Reading commands honor them without that gate.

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
and appends `closed`. It never deletes a session, a worktree or a branch. When it refuses, it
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
