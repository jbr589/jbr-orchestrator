# Getting started on a new workstation

This guide takes a clean machine to a first orchestrated session on a repository that is not this one.
Follow it from top to bottom. It does not repeat the reference documents: it links to them for every
table of keys, every refusal code and every format.

Run the commands from the folder of your clone. Every example uses neutral values (host `git.example.org`,
folders under `~/src`, the name `orchestrator`): replace them with yours.

## 1. Prerequisites and installation

- Linux or WSL (Windows Subsystem for Linux). Nothing else is exercised.
- Node 24 or later (`node --version`), git, and tmux only if you set `runner` to `tmux` (section 3).
- A forge client, `glab` or `gh`, if you want the forge watcher (section 4).

Clone from the public repository on `github.com`. The license is the `LICENSE` file of your clone.

```sh
git clone https://github.com/jbr589/jbr-orchestrator.git ~/src/jbr-orchestrator
cd ~/src/jbr-orchestrator
npm ci
npm exec --no -- magcc build
npm exec --no -- magcc check
git status --short
```

`npm ci` installs the pinned compiler (`@jbr589/magcc`) and nothing else. `build` regenerates the outputs
for Claude Code, opencode and pi from `setup/` and prints one `WARN` line per feature a target cannot
express: declared losses, not errors (see "What each target loses" in the [README](../README.md)). `check`
must end with `check: parity OK`; on a fresh clone `git status --short` prints nothing, the build having
reproduced the committed files bit for bit.

**Read `.claude/` before you trust the project in a harness.** Its hooks (`.claude/settings.json`,
`.claude/hooks/`) are programs that run on your machine when a session starts, when you submit a prompt
and before a shell command; so do `.pi/` extensions. Read them, then accept the trust prompt.

## 2. Harnesses

- **Claude Code** is the primary harness. It is the only one that runs the guard hooks (the plan gate,
  the workspace guard, the sub-agent budget guard) and the hooks that record reports and questions.
  Install it as its own documentation says, then start the orchestrator session with a name:
  `claude -n orchestrator`. Managed sessions (`launch`, `close`) use the `claude` program found on your
  `PATH` by default.
- **OpenCode** reads `.opencode/`. Its commands and agents are compiled, but the guard hooks are not
  emitted for it: the rules are text only. A managed OpenCode launch needs an **`openai`** entry in a
  model policy, and the shipped `setup/model-policy.toml` has none. Without it,
  `launch --harness opencode` stops with `model-unresolved: the model policy does not know the provider
  "openai"`. Put the entry in a policy overlay (a file of your own, pointed to by `modelPolicyOverlay`
  in `sessions.json`, section 3):

  ```toml
  [tiers.openai]
  standard = "<model id from your OpenCode>"
  ```

  The tool passes it as `openai/<model id>`. Interactive OpenCode windows also need an OpenCode version
  from the adapter's `testedVersions` list (see [the configuration reference](configuration.md)).
- **pi** is compiled and checked, but it has no launch adapter: this guide does not cover it.

**Check the model ids.** `setup/model-policy.toml` is the only file that names real models, and its ids
were recorded on 2026-12-06. Models are renamed and retired: compare each id with the list your harness
shows, edit the file, run `npm exec --no -- magcc build`, and commit the regenerated outputs together
with the policy (the parity check fails otherwise).

## 3. Configuration

Four small JSON files hold your workstation settings. All are UTF-8, hold one object, require
`"schemaVersion": 1`, and have **closed keys**: an unknown key or a value of the wrong shape is
refused with `config-refused: <file>: <key path>: <reason>` (the value is never printed), and the command
stops before it writes anything. A missing default file is not an error; a file you designate
explicitly must exist.

| File | Default path | Override | Key reference |
|---|---|---|---|
| `sessions.json` | `$XDG_CONFIG_HOME/jbr-orchestrator/` | `MAGCC_SESSIONS_CONFIG`, or `--config <file>` | [configuration.md](configuration.md) |
| `forge.json` | `$XDG_CONFIG_HOME/jbr-orchestrator/` | `MAGCC_FORGE_CONFIG`, or `--config <file>` | [session-registry.md](session-registry.md#forge-and-repository-configuration) |
| `workspace-guard.json` | `$XDG_CONFIG_HOME/magcc/` | `WORKSPACE_GUARD_CONFIG` | [workspace-guard.md](workspace-guard.md#configuration) |
| `.orchestrator/repository.json` | `<repository>/.orchestrator/` | none (fixed location) | [session-registry.md](session-registry.md#forge-and-repository-configuration) |

`XDG_CONFIG_HOME` falls back to `~/.config`. The registry of sessions lives apart, in `~/.magcc/sessions`
(`MAGCC_SESSIONS_DIR`); the state of the watcher and of the monitor in `~/.local/state/jbr-orchestrator`
(`MAGCC_STATE_DIR`, or `$XDG_STATE_HOME/jbr-orchestrator`).

**`sessions.json`** (`~/.config/jbr-orchestrator/sessions.json`). `runner` is `background` (the default)
or `tmux`. `worktreeRoot` is a folder under your home, here `~/src/wt` (written without `~/`): it must
exist, and a launched worktree must sit strictly below it, by real path: a symbolic link between the two
is refused (`invalid-worktree`).

```json
{
  "schemaVersion": 1,
  "runner": "background",
  "worktreeRoot": "src/wt"
}
```

For tmux windows, set `runner` to `tmux` and add `tmux.server` and `tmux.session` names (they have no
default). `modelPolicyOverlay`, the OpenCode policy file of section 2, is an absolute path or starts with
`~/`, and the file must exist.

**`forge.json`** (`~/.config/jbr-orchestrator/forge.json`). Optional. It opts in to one thing: the watcher
may arm and merge a change you approved by its exact head SHA, on the hosts listed. Without it the
watcher only reads the forge.

```json
{
  "schemaVersion": 1,
  "arming": { "hosts": ["git.example.org"] }
}
```

**`workspace-guard.json`** (`~/.config/magcc/workspace-guard.json`). Optional tuning of the workspace guard
hook: the forge host and group in its messages, and the folder under your home that must hold your
worktrees (it arms rule R3). The guard is a net against agent mistakes, not a security boundary.

```json
{
  "forgeHost": "git.example.org",
  "forgeGroup": "orchestrator",
  "worktreeRoot": "src/wt"
}
```

**`.orchestrator/repository.json`** (in the repository the sessions work on). Optional. It names the base
branch of that repository, which `close` and `close-and-clean` use when you do not pass `--base`.

```json
{
  "schemaVersion": 1,
  "baseBranch": "develop"
}
```

**Check a file.** A valid `sessions.json` lets any command through; a key that is not in the reference
makes the same command exit 1 and print `config-refused` with the file, the key and the reason:

```sh
node scripts/sessions.mjs list --harness none
```

Check `forge.json` and `repository.json` without a forge (`close` reads them too):

```sh
node --input-type=module -e "
import { readForgeConfig, readRepositoryConfig } from './scripts/lib/forge-config-io.mjs';
console.log(await readForgeConfig(undefined, process.env, process.env.HOME));
console.log(readRepositoryConfig('<repository>'));"
```

An accepted file prints `{ config: { ... } }`; a refused one prints `{ error: 'config-refused: ...' }` and
still exits 0: read the `error` line, not the exit code. The workspace guard is checked by the hook itself:
with a refused file it exits 2 and blocks the command.

## 4. Forge checklist

The forge is deduced from the `origin` remote of the repository: a GitHub remote is read with `gh`, any
other host with `glab` (`--forge gh|glab|none` states it; `none` is for a local remote only).
Not played in the rehearsal: needs a real forge.

1. Install `glab` or `gh` and authenticate it yourself, once: `glab auth login --hostname git.example.org`
   or `gh auth login`. The tool has no token setting: it calls `glab` or `gh`, which hold their own authentication.
2. **Check it in the minimal environment a service gets**, not in your interactive shell. A service has
   no login `PATH` and no exported variables. The expected first line starts with `HTTP/` and ends with
   `200`:

   ```sh
   env -i HOME="$HOME" PATH=<folder of glab>:/usr/bin:/bin glab api --hostname git.example.org -i "projects/<url-encoded path>" | head -1
   env -i HOME="$HOME" PATH=<folder of gh>:/usr/bin:/bin gh api -i repos/<owner>/<repository> | head -1
   ```
3. **A token never goes into a repository or into a configuration file of the project.** The four files
   above have no key for one and refuse an unknown key. Keep it in the store of the forge client, or in
   an environment file of your own outside every repository, readable by you only, that the service loads.
4. Under a service manager, export the same custom state or configuration variables in the service.

`gh` can watch a change but cannot arm it: arming and merging need a `glab` host in `arming.hosts`.

## 5. The forge watcher daemon

`forge-watch` reads the forge on your behalf and writes one verdict per subscription (`merged`, `failed`,
`closed`, ...). It runs in the **foreground**, supervised by you: a terminal multiplexer window, or a user
service of your init system. This tool installs nothing. Not played in the rehearsal: needs your user manager.

```sh
node scripts/forge-watch.mjs unit --print
```

prints a systemd user unit and does not call `systemctl`. **Read it before you install it:** it carries
the `PATH` of the shell that printed it, which is usually far longer than a service needs. Cut it to the
folders of `node`, `git` and your forge client, then install it yourself:

```sh
mkdir -p ~/.config/systemd/user
node scripts/forge-watch.mjs unit --print > ~/.config/systemd/user/forge-watch.service
vim ~/.config/systemd/user/forge-watch.service
systemctl --user daemon-reload
systemctl --user enable --now forge-watch.service
```

On WSL, user services need systemd enabled in the distribution; otherwise run
`node scripts/forge-watch.mjs serve` in a tmux window. `serve` validates `forge.json` before any call to the
forge: a refused file stops it at once. `node scripts/forge-watch.mjs list` prints the active
subscriptions. Contract and state: [session-registry.md](session-registry.md#forge-watcher).

## 6. The monitor

The orchestrator should not poll its sessions. `scripts/monitor.mjs` does it for them: it prints its
**first batch** of lines (forge verdicts addressed to the orchestrator, `OPENED` and `CLOSED` sessions,
`QUESTION`, `MESSAGE`, `SIGNAL`, `MERGED`) and **exits**. Start it as a **background command** of the
orchestrator session, handle what it printed, and **start it again after every batch**: a monitor that is
not restarted stays off, silently.

```sh
node scripts/monitor.mjs
```

`--once` makes one pass now and returns at once; without it, with no event yet, the monitor waits for the
first batch. `--harness none` starts no harness program (no `OPENED` or `CLOSED`
line). Lines and filters: [session-registry.md](session-registry.md#monitor).

## 7. First session on a third-party repository

This section needs a release **0.9.1 or newer** (its "Added" entry in the `CHANGELOG.md` of your clone
covers the provisioning of a repository that is not the tool's). Without it, a session launched in another
repository finds none of the tool's commands or hooks. A rehearsal on isolated clones (no forge, no harness session) played steps 1, 2 and 4 only;
steps 3 and 5-8 follow the reference documents and the code and were **not played**. Two limits remain:
the base branch was `main`, and no real forge was used.

1. **Name the orchestrator session and set its address.** Start `claude -n orchestrator` in a folder of
   your choice, then, from another shell:

   ```sh
   node scripts/sessions.mjs orchestrator --set --name orchestrator
   ```

   The command asks the harness (`claude agents`), so the session must already be open, or it refuses with
   `name-not-found`. `--harness none` is refused here and by `launch` (`no-adapter`). Every launched session
   reads this address when it reports. Run it again at every rename; it refuses a name that two open
   sessions carry.

2. **Prepare a linked worktree and a plan in the third-party repository.** The main worktree is refused.
   The plan is a `.agent.md` file inside the worktree ([plan format](plan-format.md)); the prompt is a file
   of your own.

   ```sh
   git -C ~/src/project worktree add --no-track -b feat/demo ~/src/wt/project-demo <base>
   mkdir -p ~/src/wt/project-demo/docs/plans
   ```

   ```markdown
   ---
   status: ready
   created: 2026-01-01
   ---

   # Plan (agent view) - Demo

   ## Phase 1 - Add a note
   <!-- meta: parallel-group=none, depends-on=none -->
   **Agent** : engineer (tier standard).
   **Prompt**
   > Create `NOTES.md` with one line and commit it.

   ## Starting prompt
   > Run everything.
   ```

   Save it as `docs/plans/plan-demo.agent.md` in the worktree, write the prompt (for example `Run the plan
   step by step.`) in `~/src/prompt-demo.md`, and validate the plan with
   `node scripts/plan-graph.mjs ~/src/wt/project-demo/docs/plans/plan-demo.agent.md`.

3. **Give the repository your trust, once.** Open `claude` in the **main checkout**
   (`~/src/project`), accept the trust prompt, and quit. Linked worktrees inherit it. A launch without
   trust is refused cleanly, naming what to do.

4. **Preview the launch.** Without `--confirm` nothing is written; the command prints the line it would
   run, and the standard error lists what it would provision and exclude:

   ```sh
   node scripts/sessions.mjs launch --name demo --plan docs/plans/plan-demo.agent.md \
     --worktree ~/src/wt/project-demo --tier standard --prompt-file ~/src/prompt-demo.md
   ```

   The lines `would provision:` and `would exclude:` are the whole effect: the tool's commands, agents
   and hooks, copied into the worktree and wired in its `.claude/settings.local.json` through
   `${CLAUDE_PROJECT_DIR}`, and one line per copied file in the common `.git/info/exclude`. A file the
   repository already has is never changed (a clash is skipped with a `warning:` line), and nothing is
   committed. The plan of step 2 stays untracked (`?? docs/`): that is not an effect of `launch`.

5. **Launch.** The go is yours. Run the same command with `--confirm`: the session starts in the
   background and a `launched` line is appended to the journal. Follow it with
   `node scripts/sessions.mjs status` and the monitor (section 6). `view`, `open` and `attach` need tmux:
   a background session's state is in the harness's own list (`claude agents`).

6. **Report.** When its change is open the session sends **one** report to the orchestrator: `Verdict`
   (`done`, `blocked` or `question`), `MR`, `SHA`, `Open points`, `Detail`. The journal gets a `report`
   line. `sessions.mjs report --file <file>` is the command behind it; it refuses a caller the tool did
   not launch (`not-registered`). A session that merged into a local branch gives `Integration:
   <old>..<merge>` instead of a change.

7. **Verdict.** At the end of its plan the session runs `/ask-can-close`, then records
   `node scripts/sessions.mjs verdict --name demo --closable` (or `--remaining`), never in its place.

8. **Integrate, then close.** Merge the branch into the base yourself. Ask the guard first (it writes and
   stops nothing), then close:

   ```sh
   node scripts/sessions.mjs close demo --check
   node scripts/sessions.mjs close demo
   ```

   `close` stops the session and deletes nothing. For a session whose work is merged, use
   `close-and-clean` **alone** (background sessions; a session in a tmux window is refused as
   `runner-not-supported`), not after `close` (a closed session is `session-not-found`). Without
   `--confirm` it only says what it would do:

   ```sh
   node scripts/sessions.mjs close-and-clean demo --forge <gh|glab|none> --confirm
   ```

   Both take the base branch from `baseBranch` of `.orchestrator/repository.json` when `--base` is not
   given, else `main`. A base with no `origin/<base>` is refused as `base-not-found`, naming it.

Limits you will meet:

- Provisioned copies are never refreshed. To provision a changed file again, delete the copy.
- The lines added to `.git/info/exclude` are shared by every worktree of the repository and stay after
  `close-and-clean`. They are harmless.
- The monitor can print `OPENED` and `CLOSED` lines for sessions that this tool did not launch, and it
  exits after each batch.
- The launch instructions tell the session to subscribe to the merge of its change. Without a forge there
  is no change: the session notes that the subscription is not armed.

## 8. What this repository does not provide

- **A local gate before a merge.** No `verify` of your project and no secret scan ships here: run your
  own checks and a secret scanner such as gitleaks before you push. The tool reads the forge's CI and never merges on its own word.
- **Quotas and a ceiling on live sessions.** There is no usage meter, no quota and no limit on sessions;
  a later release may add them, nothing is promised.
- **A filtered watch and automatic closing.** The monitor does not filter out sessions that are not the
  tool's, and nothing closes a session by itself after its verdict or its merge: you run `close`,
  `close-and-clean` or `close-after-merge`.
- **Your doctrine and your memory.** The five guardrails under `setup/memory/guardrails/` are generic.
  Your rules, your per-project conventions and what an agent should remember about you are yours to
  write: in `setup/`, in the `CLAUDE.md` of each repository, and in your own notes.

Next: the commands (`/plan-action`, `/plan-run`, `/sessions`, `/handover`) are in the
[README](../README.md); the formats are in [plan-format.md](plan-format.md),
[session-registry.md](session-registry.md) and [thread.md](thread.md).
