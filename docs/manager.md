# The fleet manager

`scripts/manager.mjs` answers one question: across the repositories you care about, what needs
attention? It reads the repositories of a configured scope (git, and a forge when you ask), the
registry of sessions of this tool, and one configuration file. It prints a report with findings in
two roles and proposes actions in plain text. **It never changes anything.** `/manager` is the
command that presents the report and proposes, one action at a time, after your explicit agreement.

```bash
node scripts/manager.mjs                 # text report
node scripts/manager.mjs --json          # the same report as JSON (schemaVersion 1)
node scripts/manager.mjs --forge         # also ask the forge of each repository
node scripts/manager.mjs --config <path> # read another configuration file
node scripts/manager.mjs -h              # usage (--help)
```

Nothing else is a flag. In particular there is no `--out`: the command has no way to write a file.

## What it never does

- It never writes: no file, no branch, no worktree, no remote.
- Every git command it runs is `git --no-optional-locks -C <absolute path> <reading verb> ...`, with a
  verb from a short list of readers (`rev-parse`, `symbolic-ref`, `status`, `for-each-ref`,
  `rev-list`, `log`, `worktree list`, `config --get`). It never fetches, pulls, pushes, checks out,
  resets, removes or prunes.
- Every forge request is `api` with a GET: no field, no method, no input, no pagination flag. A
  forge CLI that is not installed or not logged in is a fact in the report (`forge-unavailable`),
  not an error.
- It runs nothing in a folder that is outside the scope (see below), whatever the registry of
  sessions says.
- The commands it proposes are text. A proposal is run, if at all, by you or by `/manager` after your
  agreement, and never by the script.

## Configuration

The configuration is one JSON file, found in this order:

1. `--config <path>`;
2. the environment variable `MAGCC_MANAGER_CONFIG`;
3. `<git root of the working folder>/.orchestrator/manager.json`.

With none of them, the scope is **the current repository alone** and a warning says so. Even then the
manager reads the current repository: it runs one git command in the working folder to find the git
root, before any scope exists. A file that is designated (by 1 or 2) but absent, unreadable, not JSON,
without `"schemaVersion": 1`, or whose `scope` block is refused ends with exit code 1 before anything
is collected. An existing `.orchestrator/manager.json` (case 3) is refused in the same way as a
designated file. The message never repeats a value read from the file.

```json
{
  "schemaVersion": 1,
  "scope": {
    "include": [
      { "id": "app", "path": "~/src/app" },
      { "id": "api", "path": "../api", "forge": "none" },
      { "id": "tools", "path": "/srv/git/tools", "remote": "https://example.com/acme/tools.git" }
    ],
    "exclude": ["secret-repo", "~/src/clients"]
  },
  "protect": { "paths": ["~/src/demo-stack"] },
  "thresholds": { "worktreeStaleDays": 14 },
  "detectors": { "disable": ["session-stale"] }
}
```

| Key | Form | Rule |
|---|---|---|
| `schemaVersion` | the number `1` | absent or any other value: the file is refused |
| `scope` | object with the keys `include` and `exclude` only | **strict**: any other key refuses the file, so that a typo on `exclude` can never open the scope |
| `scope.include[]` | `{ id?, path, remote?, forge? }` | `path` is absolute, `~` or `~/...`, or relative to the folder that holds `.orchestrator/` (for a file elsewhere, its own folder); `id` matches `[a-z0-9][a-z0-9._-]*` and defaults to the folder name; `forge` is `gh`, `glab` or `none` and is deduced from `remote` (else from the `origin` remote of the repository) when absent. An invalid entry is dropped with a warning that gives its rank, never its value; a repeated id or path is dropped with a warning |
| `scope.exclude[]` | strings | a word with no `/` and not starting with `~` or `.` is an **id**; anything else is a **path** (absolute, `~/...` or relative). A list that is not made of strings refuses the file |
| `protect.paths[]` | paths | a worktree equal to one of these paths, or under it, is protected (reason `configured`) |
| `thresholds.worktreeStaleDays` | whole number from 1 to 36500 | default 14. A worktree is idle when its last activity is **strictly** more than that many days old. The command reads it and gives it to `deriveReport` as its option `worktreeStaleDays` |
| `detectors.disable[]` | finding kinds | a kind that is not in the table is ignored with a warning |
| any other top-level key | | ignored, with a warning that names the key and never its value |

### The three laws of the scope

1. **Explicit inclusion.** Only a repository listed in `include` (and present on the disk) is read.
   Nothing is discovered from a root folder or a pattern.
2. **Hard exclusion.** `exclude` always wins over `include`. An excluded entry is never probed on the
   disk, never receives a command, and its id and path appear in no output and no warning. A path
   excludes itself and what is under it (the `/` boundary: a sibling that only shares a prefix is not
   excluded). The match is lexical: no `realpath` is taken, so a path reached through a symbolic link,
   or a second checkout of an excluded repository, is **not** recognised as excluded. List the real path
   in `exclude` as well (and every checkout you want left out). An excluded entry appears in no output,
   whatever the way it is reached: a plan cited through an absolute path, a `~/` path or a relative path
   with a `..` segment is counted and never named, and a worktree under an excluded path is never named as
   the holder of a branch (the finding falls back to the main checkout of the repository). One thing
   stays visible: the name of a branch that was read from an excluded worktree can still appear in
   `branch-never-pushed` and `branch-ahead`, because the branch belongs to the included repository and no
   path of the excluded worktree leaks.
3. **The unknown is out.** Any fact whose repository is not an included one (a session whose folder is
   in no included repository, a worktree under an excluded path, a plan reference outside every
   included repository or under an excluded path, in its absolute, `~/` or relative form) is dropped. It is only counted, in
   `scope.outOfScope`; it is not in a finding and not in a warning that names it. Dropped
   repositories and worktrees raise one anonymous warning with a count; live sessions of other projects
   are counted silently, because they are normal.

One exception goes the other way: a session that is open with a live process **protects** a worktree
that holds its folder even when that session is out of the scope, without being named.

## The collection

`scripts/lib/manager-collect.mjs` turns the scope into facts. Its dependencies (`exec`, `readText`,
`listDir`, `mtime`, `exists`, `pidAlive`, `displayOf`, `env`) are injected; the defaults read the real
disk and start real programs without a shell, and none of them writes. The working folder of every
command is the home folder and `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE` are never passed on.

Per included repository it reads: the checkout (branch, short HEAD, default branch from
`origin/HEAD`, `status`), each local branch (upstream, whether the upstream is gone, whether
`origin/<branch>` exists, commits ahead, commits no remote branch holds), and each linked worktree
(status, last commit date, and the modification times of its `logs/HEAD` and `index`: the activity is
the latest of them). A worktree whose directory is gone is marked `prunable` and no command runs in it.

With `--forge`, for a repository whose forge is `gh` or `glab` (the forge `none`, and a remote that is a
local path, are never asked):

| Fact | `glab` (GitLab-style, `api --hostname <host>`) | `gh` (`api`) |
|---|---|---|
| open changes | `projects/<project>/merge_requests?state=opened&per_page=100` | `repos/<owner>/<repo>/pulls?state=open&per_page=100` |
| proof of a merge, per branch of a linked worktree | `projects/<project>/merge_requests?state=merged&source_branch=<b>&target_branch=<default>&per_page=1` | `repos/<owner>/<repo>/pulls?state=closed&head=<owner>:<b>&per_page=100`; merged when `merged_at` is set, the head is in the same repository (a fork is ignored) and the base is the default branch |
| pipeline of a branch | `projects/<project>/pipelines?ref=<b>&per_page=1`; an open change carries its own | `repos/<owner>/<repo>/commits/<b>/check-runs?per_page=100`; failed when a run concluded in failure |

When `origin/HEAD` is not set, the default branch is unknown: the merge proof is then not filtered by
target and the report warns that `main` is assumed. A forge that fails (a non-zero exit, an answer that
is not JSON) gives `forgeFacts.ok = false` for that repository and the facts stop there.

The registry of sessions is read from `MAGCC_SESSIONS_DIR`, else `~/.magcc/sessions`: every
`<sessionId>.json` file, one entry each; an entry that is not valid is ignored with a warning that
names nothing. A session is joined to the included repository, linked worktree and branch that hold its
folder; a worktree artifact is resolved to the linked worktree that holds it. A registry folder that
cannot be read is a fact: its protection source is unreadable, a `protections-unreadable` finding says
so, and no removal is proposed.

## The report

```json
{
  "schemaVersion": 1,
  "collectedAt": "2026-12-17T12:00:00.000Z",
  "forge": true,
  "scope": { "included": ["api", "app"], "excluded": 1, "outOfScope": 2 },
  "protections": { "readable": true },
  "findings": [],
  "warnings": []
}
```

The order of the keys is part of the contract. `scope.excluded` counts the included entries that the
exclusion removed; `scope.outOfScope` counts the facts that were left out. Paths are abbreviated to `~`
(the home folder itself, or the home folder and a `/`). `warnings` are lines `warning: manager: ...`,
sorted in code unit order, and also printed on the error output. A collection whose `schemaVersion` is
not 1 gives an empty report and a warning, never an exception.

A finding:

```json
{
  "role": "hygiene",
  "kind": "worktree-removable",
  "severity": "attention",
  "repo": "app",
  "source": { "path": "~/wt/app-x", "origin": "repo" },
  "summary": "idle for 46 days, branch feat/x merged (forge), no protection",
  "proposal": "After approval: git -C ~/src/app worktree remove ~/wt/app-x, then git -C ~/src/app branch -d feat/x.",
  "params": { "ageDays": 46, "branch": "feat/x", "mainPath": "~/src/app", "worktreePath": "~/wt/app-x" }
}
```

- `role` is `hygiene` or `conflicts`; `severity` is `attention` or `info`; `source.origin` is `repo`,
  `machine` or `forge`. These vocabularies are closed: a value outside them is never cast, it is
  dropped with a warning (`validateFinding`).
- `repo` is the id of the repository, or `null` for a fact of the machine.
- `source.path` is a path, an address (a change or a pipeline) or a label.
- `summary` is cut at 200 code units with an ellipsis, never inside a surrogate pair.
- `proposal` is a text or `null`; `params` carries every value the texts need.
- The findings are sorted by role, severity, repository (`null` first), source path, kind and summary,
  in code unit order. The same collection gives the same bytes whatever the order of its arrays, the
  time zone, or whether it is frozen.

## The detectors

Fourteen kinds, in two roles. `detectors.disable` leaves any of them out.

| Role | Kind | Raised when | Severity |
|---|---|---|---|
| hygiene | `worktree-removable` | a linked worktree is idle, no protection covers it, the protections were readable, the forge was asked and answered, its branch is proved merged and no open change has that branch | attention |
| hygiene | `worktree-to-check` | a worktree is idle or gone and not protected, but something is missing: `missing-directory`, `protections-unreadable`, `no-forge`, `forge-unavailable`, `detached-head` (`params.reason`) | info |
| hygiene | `worktree-protected` | a worktree is idle or gone and protected; `params.reasons` lists why, in the order `referenced`, `configured`, `live-session`, `uncommitted` | info |
| hygiene | `branch-never-pushed` | a local branch has commits and neither a valid upstream nor a copy on `origin` | attention |
| hygiene | `branch-ahead` | a branch with an upstream (or a copy on `origin`) is ahead of it | attention |
| hygiene | `uncommitted` | the main checkout has changes (counts, and at most five names) | info |
| hygiene | `change-open` | `--forge`: one per open change; the source is its address | info |
| hygiene | `pipeline-failed` | `--forge`: the pipeline of an open change, or of the default branch, failed | attention |
| hygiene | `forge-unavailable` | `--forge`: the forge did not answer (`params.rateLimited` flags a 429) | info |
| hygiene | `protections-unreadable` | a protection source (the registry of sessions) could not be read; `repo` is `null` | attention |
| hygiene | `session-stale` | a registry entry is `open` but its process is gone, in an included repository | info |
| conflicts | `same-plan` | two or more live sessions of the scope cite the same `plan` artifact (the session ids are sorted) | attention |
| conflicts | `same-branch` | two or more live sessions hold the same linked worktree, claim the same local branch, or cite the same change address (main checkouts shared by several sessions are not a conflict) | attention |
| conflicts | `checkout-off-default` | the main checkout is not on the default branch (a detached HEAD counts; an unknown default falls back to `main` with a warning) | attention |

Rules that hold for every detector: bounds are strict (14 days exactly is not idle); a missing activity
date is not idle and an unreadable one warns; a status that cannot be read is a warning and, for
a worktree, a protection; a session is **live** when its display is `alive`; it **protects** when it
is open and its process answers; a plan cited twice by one session is one citation; an artifact of an
unknown type is tolerated and has no effect.

A protected worktree is reported as protected alone, whether or not its merge could be proved; a
worktree that nothing protects and whose merge cannot be proved (no `--forge`, or the forge did not
answer) is reported as to check.

The proof of a merge is carried by the name of the branch, not by its head commit: a branch reused
after it was merged counts as merged. This is why the worktree is only proposed for removal, and the
proposed `git worktree remove` still refuses a worktree with uncommitted changes and `git branch -d`
still refuses a branch that is not integrated.

### Protections

A worktree is protected by any of these, listed in `params.reasons` in this order:

| Reason | Covers the worktree `W` when |
|---|---|
| `referenced` | a referenced path is `W` or under it (a seam: the collection has no source for it by default) |
| `configured` | `W` is one of the `protect.paths` or under one of them |
| `live-session` | an open session with a live process has its folder in `W`, or a resolved worktree equal to `W` |
| `uncommitted` | the status of `W` is not empty, or could not be read |

`referenced` and `configured` have opposite directions of inclusion on purpose: a referenced path
protects the worktree that contains it, a configured path protects the worktree that lies inside it.

## The texts

Every human text (summaries, proposals, warnings, the labels of the text output) comes from a table
that a caller can inject: `MESSAGES_EN` is the default. A table changes the words, never the ids, the
params or the order, and an entry that is missing falls back to the default text, never to an empty one.
`deriveReport(collect, now, { messages, disable, worktreeStaleDays, warnings })` is pure: no disk, no
clock, no output.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | a report was produced, even with findings |
| 1 | the configuration is refused, or there is no configuration and the working folder is not in a git repository |
| 2 | usage error (an unknown flag, a flag without its value, a stray argument, `--out`) |

Warnings never change the exit code. On exit 1 and 2 nothing is printed on the standard output.

## Not in this version

There is no queue of decisions, no reading of plans, ideas or memory, no snapshot file, no web view and
no service unit. The manager reports and proposes; deciding is yours.
