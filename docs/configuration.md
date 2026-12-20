# Sessions configuration

The sessions CLI reads `--config <file>` first, then `MAGCC_SESSIONS_CONFIG`, then
`$XDG_CONFIG_HOME/<package-name>/sessions.json`. The subdirectory name is the package name in
[`package.json`](../package.json). If `XDG_CONFIG_HOME` is unset, the base is `~/.config`.
A missing default file means all optional settings are absent. An explicitly designated file
must exist. This file is separate from the [session registry](session-registry.md).

Use UTF-8 JSON with one object and `"schemaVersion": 1`. All other keys below are optional.
Keys are closed at every level. User paths are absolute or start with `~/`, except where
indicated. `$` and `%` are not expanded. A refused file stops the command before any write
(exit 1): `config-refused: <file>: <key path>: <reason>`. The diagnostic does not print the value.

| Key | Accepted value | When absent |
|---|---|---|
| `modelPolicyOverlay` | Path to a model policy file. Its section keys override the shipped policy one at a time; a malformed overlay is refused. | Shipped policy only. |
| `settingsRoot` | Path to an existing repository folder, used as the source of repository settings for the reference permission mode. | The tool's repository. |
| `worktreeRoot` | A home-relative folder using the [guard syntax](workspace-guard.md#configuration). A launch worktree must resolve strictly below that folder. | No configured root check. |
| `runner` | `background` or `tmux`. | `background`. |
| `harnesses` | Object with keys `claude-code` and `opencode`. | Built-in adapter defaults. |
| `harnesses.<id>.bin` | Absolute path to a checked executable (see below). | The adapter's program is resolved on `PATH`. |
| `harnesses.<id>.deniedTools` | Array of non-empty tool names. | No extra tools are denied. |
| `harnesses.opencode.titles` | Array of non-empty approved session titles. | No titles are approved. |
| `tmux.server`, `tmux.session` | Names matching `[A-Za-z0-9._-]{1,64}`. | No server or session name is inferred. |
| `tmux.envAllow`, `tmux.envStrip` | Arrays of names or prefixes matching `[A-Z_][A-Z0-9_]*`. | The runner's base environment rules. |
| `tmux.style.stateOption` | A tmux user option, `@` followed by letters, digits, underscores or hyphens. | `@orchestrator_state`. |
| `terminal` → `open` | Argument array with a checked executable first. `{title}` and `{attach}` are supported as whole arguments only. | No terminal is opened. |
| `promptSuffixFile` | Path to a UTF-8 text file of at most 16 KiB, appended after the public launch instructions. | Public instructions only. |

`launch --harness <id>` defaults to `claude-code`. `--harness-option` is repeatable and has a
closed vocabulary per harness; Claude Code accepts `chrome`. `apex` is available only when the
selected provider's policy defines a model for it. OpenCode requires an `openai` model policy
entry. Interactive OpenCode windows require a version in the adapter's `testedVersions` list
and tmux requires explicit `tmux.server` and `tmux.session` values.

Configured executables must be regular files owned by the current user, executable, and
neither group- nor world-writable. The CLI uses `lstat` and refuses symbolic links, missing
files and other unsafe commands. Argument arrays are passed without a shell. The terminal
opener is intended to receive only names and attach arguments, and `{attach}` expands to
several arguments.

## Requiring workspace guard configuration

The [public workspace guard](workspace-guard.md) allows a missing default file. A setup that
overrides the hook can require configuration by supplying a thin entry point, with the
compiler-emitted library in `lib/` next to it:

```js
import { runGuard } from './lib/workspace-guard-core.mjs';
process.exitCode = await runGuard({ requireConfig: true });
```

Keep the `shell` and `enter-worktree` match selectors. The strict entry exits with code 2
if the default file is missing. `requireConfig` is an entry-point option, while
`blockEnterWorktree` is an optional Boolean in the guard file.
