# Workspace guard

`workspace-guard` is a pre-tool hook that inspects the shell commands an agent is about to run and
refuses the git and forge mistakes that are hard to undo. It is a best-effort guard against agent
mistakes, **not a security boundary**: it reads common command forms, it does not run a shell, and
a deliberate bypass is out of its scope. Use branch protection on the forge for enforcement.

The hook is emitted for Claude Code only (`targets = ["claude-code"]` in
`setup/hooks/workspace-guard.toml`). On opencode and pi the same discipline is carried by the
`explicit-git-target` guardrail, as text, with nothing to enforce it.

If the hook cannot run (its script is missing, it crashes or it times out), Claude Code 2.1.295 or
later blocks the command (`on_failure = "block"`). An older version ignores that setting and lets the
command through.

## Rules

The first rule that blocks wins. Every block message names the way out.

| Rule | Active | Blocks |
|---|---|---|
| R5 | always | a force push: `git push` with `-f`, `--force`, `--force-with-lease`, `--force-if-includes`, `--mirror` (and any unique abbreviation of these long options), or a refspec starting with `+`; also `--all` and `--prune` |
| R6 | always | a `git commit` or `git push` aimed at `main` or `master`, by name or because HEAD is on it; a commit or push whose repository is redirected (`GIT_DIR`, `GIT_WORK_TREE`, `--git-dir`, `--work-tree`, `--namespace`); also, in any mode, a git command that runs an alias declared on the command line (`git -c alias.<name>=... <name>`), read-only ones included |
| R1 | shared checkout only | a git command that writes without an explicit target. The target is `git -C <absolute-path> ...`, or `cd <absolute-path> && ...` inside the same call. The directory inherited from an earlier call is not a target; `-C .`, a relative path, and a `cd` followed by `;`, `\|\|`, `&` or a new line do not count. Read-only sub-commands come from a closed table: an unknown sub-command counts as a write |
| R2 | shared checkout only | a `glab` or `gh` command that writes (merge, create, close, release, a mutating `api` call...) without `-R` or `--repo` |
| R3 | only when `worktreeRoot` is configured | a `git worktree add` whose path is not under `<home>/<worktreeRoot>/`, written in clear (absolute, `~`, `$HOME` or `${HOME}`); a relative path, another variable, a temporary directory or the harness's own `.claude/worktrees` folder is refused |

A **shared checkout** is a project directory whose `.git` is a directory: the main clone, that
several sessions may share. A linked worktree has a `.git` file, so R1 and R2 do not apply there.
The project directory is `CLAUDE_PROJECT_DIR`, else the directory of the tool call. If `.git`
cannot be inspected, the directory counts as a shared checkout.

A `git checkout` or `git switch` that the hook does not understand leaves the current branch
unknown; a later commit or push in the same call is then refused, because R6 cannot be checked.

## Configuration

The public guard runs without any configuration: the messages are neutral, R3 is off, and
the other shell rules stay armed. There is no built-in value for a host, a group or a folder.

To tune the guard, write a JSON file with these closed keys (all optional):

| Key | Use |
|---|---|
| `forgeHost` | host name of your forge, used to spell the `-R` hint of R2 |
| `forgeGroup` | group or namespace on that forge, same use |
| `sharedCheckout` | one line of text naming your shared checkout in the R1 message |
| `worktreeRoot` | folder under your home that holds the worktrees; setting it arms R3 |
| `blockEnterWorktree` | Boolean, defaults to `false`; `true` blocks the built-in worktree tool and directs the caller to `git worktree add` |

Example:

```json
{
  "forgeHost": "example.com",
  "forgeGroup": "acme",
  "sharedCheckout": "the main clone of the project",
  "worktreeRoot": "dev/wt"
}
```

The file is read from:

1. the path in the `WORKSPACE_GUARD_CONFIG` environment variable, if set;
2. else `$XDG_CONFIG_HOME/magcc/workspace-guard.json`, or `~/.config/magcc/workspace-guard.json`
   when `XDG_CONFIG_HOME` is not set.

A missing default file is not an error. An unknown key or a value of the wrong shape is refused:
`forgeHost` is a host name (letters, digits, hyphens, dots), `forgeGroup` is letters, digits, dots,
hyphens and underscores, `sharedCheckout` is one printable line of 1 to 200 characters, and
`worktreeRoot` is a path relative to the home, without empty, `.`, `..` or `.claude` parts and
without `~`, `$` or `\`.

## Fail-closed

The hook exits with code 2 (the command is refused) when:

- the tool input cannot be read, or an internal error occurs;
- `WORKSPACE_GUARD_CONFIG` names a file that does not exist;
- the configuration file cannot be read, is not valid JSON, or carries a refused key or value;
- a commit or push needs the current branch and the branch cannot be determined.

The error message never repeats a value read from the configuration file.
A setup can [require the default file](configuration.md#requiring-workspace-guard-configuration)
by overriding the entry point.

## Limits

Nothing below is silently let through by design; these are the forms the guard cannot read.

- **Interpreters and scripts are not inspected.** `python -c`, `node -e`, a script file, `make`,
  `npm run` may run git internally. A script that runs git follows the same rule of an explicit
  target, by convention.
- **Opaque forms are refused in a shared checkout** as soon as git, glab or gh appears as a word of
  the command: a computed command word (`$GIT commit`), `find -exec git ...`, a shell fed by a pipe
  or by `<`, `eval` with such a word. A command name taken from a variable with no literal git,
  glab or gh in the command passes.
- **Variables are not expanded**, and ANSI-C quoting (`$'...'`) is not decoded.
- **Heredocs and injected files are not read**: the body of a heredoc, even one fed to a shell, and
  a file run through `source` or `cat x | bash`.
- **glab and gh**: only the sub-commands listed as writes are checked; an unlisted group passes.
  Among the forge options that take a value, only `-R`, `--repo` and `--hostname` are skipped when
  the command is read.
- **Wrappers**: `env`, `sudo`, `nice`, `timeout`, `xargs` and similar wrappers are looked through,
  with their common options; an option the table does not know (such as `env -a` or `env -f`) is
  not followed.
- **Repository layout**: a `.git` that is a symbolic link, or a submodule, is judged by what
  `lstat` sees, not by what git resolves. `git worktree move` and `git worktree repair` are not
  checked by R3.
- **Branch state**: after a checkout of a branch that exists only on the remote, the hook does not
  follow the branch git creates.
- **`EnterWorktree`** is allowed unless `blockEnterWorktree` is `true`. If allowed, the guard
  has no path to check against `worktreeRoot`.
- **The hook does not guard itself**: editing the hook, its configuration or the harness settings
  is not a shell command it inspects.

## Contract

The hook body exports a pure function for tests and reuse:

- `evaluate(payload, ctx)` returns `{ block: false }` or `{ block: true, message }`, with no I/O.
  `payload` is `{ tool_name, tool_input: { command }, cwd }`; `ctx` is `{ sharedCheckout, home,
  currentBranch, hasBranch, redirected, config }`, where `config` is a validated object or
  `undefined`.
- `parseGuardConfig(text)` returns `{ ok: true, config }` or `{ ok: false, error }`.
- `resolveConfigPath(env, home)` returns `{ path, explicit }`.
- `runGuard({ requireConfig })` in the shared hook library reads stdin and returns the exit
  code. The public entry point passes `false`.
