# Session registry

The session hooks keep a small **registry**: one JSON file per harness session, saying when the
session was opened, whether it ended, and which things it produced (ideas, plans, merge requests,
worktrees, branches). Other tools can read it; `scripts/sessions.mjs list` is the reader this
repository ships. Everything below describes the format those hooks write and that reader expects.

## Where it lives

The registry is a folder of files, one per session:

- `MAGCC_SESSIONS_DIR` when the variable is set;
- otherwise `.magcc/sessions` inside the user's home folder.

The variable is read again on every call. The folder may hold other files too: readers only look
at `*.json` files and ignore the rest.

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
node scripts/sessions.mjs list [--json] [--dir <dir>]
```

Node 24 or later, no dependency, **read-only**: it launches and closes nothing. `--dir` overrides
the folder described above. It reads every `*.json` file there and derives a `display` value:

| `display` | When |
|---|---|
| `ended` | `status` is `ended`. |
| `alive` | `status` is `open`, the recorded `pid` answers a liveness probe, and `startedAt` is at most 24 hours old. |
| `unknown` | anything else: `open` with a dead `pid` or an older start, or a `status` outside the vocabulary (with a warning). |

The `alive` value is a **best effort**: it relies on the recorded `pid`, which is the parent of
the hook process and is not guaranteed to be the process of the harness itself. On Claude Code it
is not: the harness starts each hook through a short-lived shell, so the recorded `pid` is gone a
moment later and an open session is shown as `unknown`, not `alive` (measured on a real session).
Read `unknown` with `status: open` as "open, liveness not known"; do not treat `alive` or its
absence as a proof that the session is or is not running.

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
