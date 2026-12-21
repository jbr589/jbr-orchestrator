# The thread

The **thread** is one append-only file that every session of the tool writes to and reads from. It
carries three things: the **state** of a session (running, waiting for its CI, blocked...), the
**messages** that sessions send each other, and the **CI lines** for a change. The format of the CI
lines is **reserved**: the forge watcher does not write them yet. One file, one format, so that a
session, the orchestrator and any viewer read the same facts. `scripts/thread.mjs` is the command line; `scripts/lib/thread-core.mjs` (pure) and
`scripts/lib/thread-io.mjs` (the files) are the code. Node 24 or later, no dependency.

The thread is **private**: it holds message bodies, paths and change names. It lives in the state
folder of the user, never in a repository.

## Where it lives

The **state folder** is, in this order:

1. `MAGCC_STATE_DIR`, an absolute path, used as it is;
2. `$XDG_STATE_HOME/jbr-orchestrator`, when `XDG_STATE_HOME` is an absolute path;
3. `~/.local/state/jbr-orchestrator`.

The thread is under `<state folder>/thread/`:

| Path | What |
|---|---|
| `thread.jsonl` | the thread: one JSON object per line, appended |
| `thread.jsonl.1` | the previous generation (see "Rotation") |
| `thread.lock` | the append lock, present for a few milliseconds while a line is written |
| `cursors/<address>.json` | where a subscriber stopped reading (`S1.json`, ...) |
| `presence/<address>.json` | the armed wait of an address, present while `wait` runs |
| `deliveries.jsonl` | the delivery of a message to a session that cannot read the thread itself (see "Deliveries") |

The folders are `0700` and the files `0600`: the modes are imposed every time they are opened, even
on a folder or a file that exists with other modes. A symbolic link in place of any of these files
is refused (the files are opened with `O_NOFOLLOW`), and the target of the link is left alone.

## A line

One line is one JSON object ended by a newline, **strictly shorter than 4096 bytes** in UTF-8 (the
escaping of the JSON and the newline count). A longer line is refused **before** anything is
written. Every key is **always present**; a key that does not apply is `null`, so that a reader
checks one fixed shape.

| Key | Type | Meaning |
|---|---|---|
| `schema` | `1` | version of the format |
| `id` | `f-<16 hex digits>` | the id of the line |
| `ts` | ISO-8601 UTC with milliseconds | when the line was written |
| `from` | `S<n>` or `S0` | the sender |
| `session_id` | text | the real session id of the sender (for `S0`, the one of the orchestrator session that wrote) |
| `harness` | `claude` or `opencode` | the harness of the sender |
| `writer` | `command`, `watcher`, `hook` or `model` | who wrote the line: a command of the tool, the forge watcher, a hook, or a model through `thread.mjs` |
| `kind` | one of the 21 kinds below | what the line says |
| `to` | list of addresses, or `null` | the recipients, 1 to 8 distinct addresses, on a `MESSAGE` only |
| `mr` | `{ "project": ..., "number": ... }` or `null` | the change (merge request or pull request) the line is about |
| `sha` | text or `null` | a commit: 7 to 40 hex digits, exactly 40 on a CI line |
| `ci` | `{ stage, done, total, job, cause, url }` or `null` | the detail of a CI line; every key present |
| `child` | `S<n>` or `null` | the session launched, on a lineage line |
| `proposal` | `p-<8 hex digits>` or `null` | the proposal a lineage line belongs to |
| `relation` | `launch`, `relay` or `null` | how a child relates to its parent, on a lineage line |
| `body` | text or `null` | at most **2000 bytes**, cleaned (see below) |

**The body is cleaned before it is stored.** Known secret tokens (access tokens of the common code
hosts and cloud providers, bearer tokens, `KEY=value` style assignments, private key blocks) are
replaced by `[secret]`, and control characters are removed (the newline stays). A body of 2000
bytes or less may still make a line of 4096 bytes or more once escaped (a body of 2000 double quotes
is 4000 bytes escaped): that line is refused too.

### The 21 kinds

| Family | Kind | Written by (`writer`) | What it says |
|---|---|---|---|
| state | `RUNNING`, `IDLE`, `SHELL`, `TEST` | `hook` | what the session is doing now |
| state | `QUESTION` | `command`, `hook` | the session asks the orchestrator something |
| state | `WAITING_CI` | `command` | the session reported a change and waits for its CI (`mr` required) |
| state | `DONE` | `command` | the session reported a result with nothing to wait for |
| state | `CLOSABLE` | `command` | the session can be closed |
| state | `BLOCKED` | `command`, `model` | the session cannot go on |
| state | `ERROR` | `model` | the session met an error it cannot solve |
| comm | `MESSAGE` | `model`, `command` | a message to 1 to 8 sessions (`to` and `body` required) |
| comm | `POP_SUBAGENT` | `hook` | a sub-agent was started |
| comm | `POP_SUBSESSION`, `POPED_SUBSESSION` | `command` | a session proposed or started a child session (`proposal`, `child`, `relation`) |
| ci | `CI_STARTED`, `CI_GREEN`, `CI_RED`, `CI_CANCELED`, `MR_ARMED`, `MERGED`, `MR_CLOSED` | `watcher` (reserved, not written yet) | the CI of a change, and what became of the change (`mr` required) |

`from: S0` is only for `MESSAGE` and the two lineage kinds. The `cause` of a `CI_RED` line is
`job-failed`, the one of a `CI_CANCELED` line is `canceled`, `skipped` or `manual`, and it is `null`
elsewhere; `ci` itself may be `null` on a CI line.

### What each state line does

A session is folded on **two** dimensions, so that a CI line never hides a session state and the
other way round:

- **its own state** is the last state line it wrote (`RUNNING`, `IDLE`, `QUESTION`, `SHELL`, `TEST`,
  `WAITING_CI`, `DONE`, `CLOSABLE`, `BLOCKED`, `ERROR`);
- **the state of each of its changes** is, per change, the last line among `WAITING_CI` and the seven
  CI kinds. `WAITING_CI` opens (or reopens, after a fix) the change; a CI line never touches the
  session state, and `CLOSABLE` never touches a change.

A change **belongs to** the sender of its last `WAITING_CI` line. A CI line, once the watcher
writes them, is written only on a **transition**: the same kind at the same head is not written twice.

## Closed vocabularies: a value outside a table is never cast

`kind`, `writer`, `harness` and `relation` are closed tables. A line that is built with a value
outside a table is **refused** (`kind-unknown`, `writer-unknown`, `harness-unknown`), and so is a
line whose writer may not write its kind (`kind-not-allowed`). A line that is **read** with a value
outside a table, with a writer that may not write its kind, with another `schema`, that is not JSON,
or that reaches 4096 bytes, is **discarded with a warning** on the error output, in the form
`WARN thread: <reason>; discarded line`. It is never cast into another value, and the reading goes on
with the next line.

## Rotation

Under the append lock, when the size of `thread.jsonl` plus the new line would pass **2 MiB**, the
file is renamed `thread.jsonl.1` (an older `thread.jsonl.1` is replaced) and the line opens a new
`thread.jsonl`. The thread therefore keeps between 2 and 4 MiB of lines, and nothing is copied or
replayed. A reader reads `thread.jsonl.1` and then `thread.jsonl`.

A reader that follows the thread keeps a **cursor** `{ identity, offset }`: the `dev:ino` of the file
and the offset of the next byte to read. It follows the rotation: if its file became
`thread.jsonl.1`, it finishes that file from its offset, then reads the new file from the start. A
cursor that matches neither generation means the reader is more than one generation behind: it warns
`WARN thread: cursor older than the retained generations`, then reads both generations from their
start (the lines that were rotated out are lost, and the warning says so). Only **complete** lines
are read: a line still being written is left for the next read.

## The append lock

`thread.lock` holds `{ "pid": ..., "ts": ... }` and is created with `O_EXCL`. A writer that finds it
taken retries every 25 ms for up to **2 seconds**, then refuses with `thread-busy`; nothing is
written. A lock whose process is dead, or whose `ts` is older than **30 seconds**, is taken over: the
taker first creates `thread.lock.takeover` and removes the lock only if its content is still the one
that was judged orphan. The release removes the lock only when it is still the writer's own. The
lock is a **leaf lock**: nothing else is taken while it is held.

## Addresses and session numbers

An address is `S0` or `S<n>` (`n` of 1 to 9 digits, no leading zero).

- **`S<n>`** is the session that `sessions.mjs launch --confirm` numbered `n`. Numbers start at 1,
  are never given twice, and are written on the `launched` line of the registry journal as
  `sessionNumber`. The rules of the numbering are in `docs/session-registry.md`.
- **`S0`** is a **role**: the orchestrator. Every session whose id is on any `orchestrator` line of
  the journal (the lineage: a session that took over the role keeps it, and an older orchestrator
  still signs `S0`) writes as `S0`, even when it also has a number.

## Who is writing

The sender is **never typed**. `--from`, `--de` and `--name` are usage errors on every command. It is
found from the registry journal (`journal.jsonl` of the registry folder):

| Caller | Found by |
|---|---|
| a Claude Code session | `CLAUDE_CODE_SESSION_ID`, matched to the `sessionId` of a `launched` line |
| an OpenCode session | the real top folder of the git worktree of the current folder, matched to the `worktree` of **exactly one open** OpenCode session |
| the orchestrator | a session id that is on any `orchestrator` line |

A session launched before the harness listed it has no recorded session id yet; how it is found is
in `docs/session-registry.md`.

**The identity of the sender is not an authentication.** It tells honest sessions apart, and nothing
more. Any process of the same user can read and write the state folder, set `CLAUDE_CODE_SESSION_ID`,
or run in a worktree, and so write a line under another name. Do not rely on `from` to decide
anything that needs a proof of who wrote.

Two levers of the orchestrator role are worth knowing. `sessions.mjs orchestrator --set --name N` has
no check on its caller, and any session id that an `orchestrator` line ever carried signs `S0`: that
is the hand-over gesture, so it is not refused. And the lineage is never revoked: an older
orchestrator keeps the role (and `reply`) for as long as its line stays in the journal. A turn that
the tool starts for an OpenCode session does not inherit `CLAUDE_CODE_SESSION_ID`, so that it is found
by its worktree and does not sign as the orchestrator that woke it.

## Who writes which line

The `writer` of a line says which part of the tool wrote it. A line whose `writer` is not allowed for its `kind`
is never written (`kind-not-allowed`), and one found in the file is discarded with a `WARN`.

| `writer` | What it is | Lines it writes |
|---|---|---|
| `command` | a verb of `scripts/sessions.mjs`, run deterministically | `report` writes the state line of the sender (`WAITING_CI`, `DONE`, `BLOCKED` or `QUESTION`); `reply` writes a `MESSAGE` from `S0`; the lineage verbs write `POP_SUBSESSION` and `POPED_SUBSESSION` |
| `model` | the model of a session, through `scripts/thread.mjs` | `say` writes a `MESSAGE`; `signal` writes `BLOCKED` or `ERROR` |
| `hook` | a hook of the harness | the activity states (`RUNNING`, `IDLE`, `SHELL`, `TEST`), `QUESTION` and `POP_SUBAGENT` |
| `watcher` | the forge watcher | reserved, not written yet: the CI lines and what became of the change (`CI_STARTED` ... `MR_CLOSED`), meant to be written at the name of the session that owns the change |

Who sends a line is found, never typed (see "Who is writing"); the verbs of `sessions.mjs` find it
the same way. `report` and `reply` are described in `docs/session-registry.md`. `deliver` writes no
line of the thread: it starts the turn of an OpenCode session and records the outcome in
`deliveries.jsonl` (see "Deliveries").

## The command line

```
node scripts/thread.mjs say <S..> [<S..>...] --file F [--json]
node scripts/thread.mjs signal BLOCKED|ERROR [--file F] [--json]
node scripts/thread.mjs read [--me] [--owned] [--kind K]... [--from S..] [--to S..] [--mr project!n] [--since ISO] [--limit n] [--json]
node scripts/thread.mjs wait [--me] [--owned] [--kind K]... [--timeout s] [--json]
node scripts/thread.mjs whoami [--json]
```

| Command | Effect | Output |
|---|---|---|
| `say` | writes a `MESSAGE` (`writer: model`) to 1 to 8 distinct, existing recipients, open (`S0` is always open), other than the sender. The text is the content of `--file` | the id; with `--json`, `{ "id": ..., "recipients": [{ "address", "harness", "waiting" }] }` |
| `signal` | writes `BLOCKED` or `ERROR` (`writer: model`); `--file` is an optional body | the id; with `--json`, `{ "id": ... }` |
| `read` | prints the lines that match, the **last** `--limit` of them (1 to 1000, default 50), oldest first; moves no cursor; `--me` and `--owned` need an identity | one text line per record (below); with `--json`, one stored JSON record per line |
| `wait` | blocks until a line matches, then prints **all** the matching lines available and saves the cursor | same as `read` |
| `whoami` | tells who the caller is | `<address> <name> <harness> <session_id>`; with `--json`, `{ address, number, name, session_id, harness, role }` (`role` is `session` or `orchestrator`) |

**Selecting lines.** `--me` selects the `MESSAGE` lines addressed to the caller; `--owned` selects the
CI lines written under the caller's address (the CI of the changes it reported; reserved, so none is
written yet). The two are alternatives; with `wait`, `--me` is the default when `--owned` is not given. `--kind` (repeatable),
`--from`, `--to`, `--mr` (`group/project!n`) and `--since` (ISO-8601) all apply on top.

**A message to a Claude session** that has no armed wait is written all the same, the exit code is 0,
and `NOT-WAITING: S<n> has no armed wait; the message stays in the thread` is printed on the error
output: the sender decides whether to escalate. An armed wait is a presence file whose process is
alive **and** whose `session_id` is the one of the recipient. For `S0` and for an OpenCode session,
`waiting` is `null` in the JSON answer: neither can hold a wait.

**The text form of a line**:

```
THREAD <id> <kind> <from> (<name>|?) -> <to,...|-> <project !n|-> <sha, 8 characters|-> <ts>
    <body, each line indented by four spaces>
```

### `wait`

`wait` writes `presence/<address>.json` (`{ schema, address, session_id, pid, since }`) while it runs
and removes it on exit, also on `SIGINT`, `SIGTERM` and `SIGHUP`. A second `wait` for the same
address while one is armed is refused (`already-waiting`); a presence whose process is dead is taken
over. The first `wait` of an address reads from the oldest retained line (a number is never reused,
so every message addressed to `S<n>` is for that session). The thread is polled every second. `--timeout` is
1 to 86400 seconds, 86400 by default.

### Exit codes

Every command but `wait`: `0` done, `1` refused, `2` usage error.

`wait`: `0` a batch was delivered, `1` the delay expired, `2` the thread cannot be read, `3` the
identity was refused (`sender-unresolved`, `sender-ambiguous`, `sender-unnumbered`), `4` usage error,
`5` a wait is already armed for that address.

A refusal prints `REFUSED <code>: <message>` on the error output; with `--json` it prints
`{"error":"<code>","message":"..."}` on the standard output instead. **A refusal writes nothing.**

### Refusals

| Code | When |
|---|---|
| `sender-unresolved` | no session of the journal matches the caller; the message names the repair (`sessions.mjs status`) |
| `sender-ambiguous` | two open sessions match the caller (the same worktree, or the same name for a late session) |
| `sender-unnumbered` | the session has no number (it was launched before numbers existed) |
| `orchestrator-not-allowed` | the caller is `S0`: the orchestrator answers with the reply verb of `sessions.mjs`, not with `say` or `signal` |
| `recipient-invalid` | an address is not `S0` or `S<n>`, or an address is given twice |
| `recipient-unknown` | no session is registered at that address |
| `recipient-closed` | the session is closed (`S0` never is) |
| `recipient-self` | the sender is a recipient |
| `too-many-recipients` | more than 8 recipients |
| `kind-unknown` | a kind outside the 21 |
| `kind-not-allowed` | a kind that the model may not write (`signal` writes `BLOCKED` and `ERROR`, `say` writes `MESSAGE`), or a writer that may not write the kind |
| `writer-unknown`, `harness-unknown` | a value outside its table |
| `message-format` | an empty body for a `MESSAGE`, or a field that is missing, unexpected or malformed |
| `message-too-long` | a body over 2000 bytes, or a line of 4096 bytes or more |
| `thread-busy` | the append lock stayed taken for 2 seconds |
| `already-waiting` | `wait`: a wait is armed for that address |
| `io-error` | the thread or a file of the state cannot be read or written |

## Deliveries

A `MESSAGE` addressed to an OpenCode session cannot wake it up: that session has no process between
two turns. A delivery starts a turn of that session with the message. `deliveries.jsonl` records
each attempt, one line `{ "schema": 1, "ts": ..., "id": ..., "to": ..., "session_id": ..., "state": ... }`
with `state` one of `attempted` (before the turn starts), `sent` (once started) and `failed`. The last
line for a message and a recipient is its state: `none` when there is no line. The delivery is never
recorded in the thread itself.

## Environment

| Variable | Role |
|---|---|
| `MAGCC_STATE_DIR` | the state folder (see "Where it lives") |
| `XDG_STATE_HOME`, `HOME` | the default state folder |
| `MAGCC_SESSIONS_DIR` | the registry folder, else `~/.magcc/sessions` |
| `CLAUDE_CODE_SESSION_ID` | the identity of a Claude Code session |
| `MAGCC_THREAD_TEST_ROTATE_BYTES` | rotation threshold, in bytes (tests only; default 2097152) |
| `MAGCC_THREAD_TEST_LOCK_WAIT_MS` | bounded wait of the append lock, in milliseconds (tests only; default 2000) |
| `MAGCC_THREAD_TEST_POLL_MS` | polling step of `wait`, in milliseconds (tests only; default 1000) |
| `MAGCC_SESSIONS_TEST_NUMBER_LOCK_WAIT_MS` | bounded wait of the session number lock (tests only, with `MAGCC_SESSIONS_TEST=1`; default 5000) |
