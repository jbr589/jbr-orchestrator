// Hook "workspace-guard" (event: pre-tool, tool `shell`): a best-effort guard against agent
// mistakes on git and on a code forge. It is not a security boundary.
//
// RULES (the first one that blocks wins; each message names the way out):
//   R5  a force push: `git push` with -f / --force / --force-with-lease (also
//       `--force-if-includes` and `--mirror`, and any abbreviation of them: git accepts a unique
//       prefix of a long option), or a refspec starting with `+`. `--force-with-lease` is blocked too:
//       the hook cannot judge whether a lease is safe, and rewriting remote history is a decision for
//       the human. `--all` (it pushes main) and `--prune` (it deletes remote branches), with their
//       abbreviations, are blocked as well. Always active.
//   R6  a `git commit` or `git push` aimed at `main` or `master`, by name or because HEAD is on
//       it. Always active. A redirected repository (GIT_DIR, GIT_WORK_TREE, --git-dir, --work-tree,
//       --namespace) blocks a push or a commit, since the branch cannot be trusted. A git command
//       that runs an alias declared on the command line is blocked in any mode, read-only ones too.
//   R1  in a SHARED CHECKOUT only: a git command that writes must name its target, as
//       `git -C <absolute-path> ...` or after `cd <absolute-path> &&` in the same call. The
//       directory inherited from an earlier call is not a target; `-C .`, `-C ./x`, `-C ""` and a
//       `cd` followed by `;`, `||`, `&` or a newline do not count. A later `cd`, `pushd` or `popd`
//       that is not itself an absolute target (`cd "$X"`, `cd -`, `cd ..`, `popd`) takes the arming away. Read-only sub-commands come
//       from a closed table; an unknown sub-command counts as a write.
//   R2  in a SHARED CHECKOUT only: a `glab` or `gh` command that writes (merge, create, close,
//       release, a mutating `api` call...) must carry `-R` or `--repo`.
//   R3  only when the configuration sets `worktreeRoot`: `git worktree add` must create the
//       worktree under `<home>/<worktreeRoot>/`, written in clear (absolute, `~`, `$HOME` or
//       `${HOME}`). A relative path, another variable or a `.claude/worktrees` path is blocked.
//   When blockEnterWorktree is set, the built-in worktree tool is blocked.
//
// CONTRACT
//   evaluate(payload, ctx) is pure: no I/O, no spawn.
//     payload: `{ tool_name, tool_input: { command }, cwd }`. `tool_name` is compared without case and
//       `bash` / `shell` and `enterworktree` are inspected. A payload with no `tool_name` but a
//       string command is treated as shell input.
//     ctx: `{ sharedCheckout, home, currentBranch, hasBranch, redirected, config }`, all optional.
//       sharedCheckout: boolean, true when R1 and R2 apply (absent means no).
//       home: the home directory, for `~`, `$HOME` and R3.
//       currentBranch: a string, or `(dir) => string | undefined` where `dir` is the directory the
//         git command runs in (the payload directory moved by earlier `cd <dir>` and `git -C <dir>`).
//         Undefined blocks the commands that need the branch.
//       hasBranch(dir, name): identifies a local branch for an ambiguous `git checkout <name>`.
//       redirected: an inherited GIT_DIR or GIT_WORK_TREE.
//       config: a validated configuration object, or undefined (see below).
//     returns `{ block: false }` or `{ block: true, message }`.
//   Configuration: a JSON file with closed keys, validated by parseGuardConfig(text):
//       forgeHost       host name of the forge, used to spell the `-R` hint of R2
//       forgeGroup      group or namespace of the forge, same use
//       sharedCheckout  one line of text naming the shared checkout in the R1 message
//       worktreeRoot    directory under the home that holds worktrees; arms R3
//       blockEnterWorktree  boolean; blocks the built-in worktree tool when true
//     The file is the path in WORKSPACE_GUARD_CONFIG, else `<XDG_CONFIG_HOME or ~/.config>/magcc/
//     workspace-guard.json` (resolveConfigPath). There is no built-in value: without a file the
//     messages are neutral, R3 is off and every other rule stays armed.
//   runGuard() reads the payload on stdin and is FAIL-CLOSED: an unreadable payload, an internal error,
//     an explicit configuration path that does not exist, an unreadable file, invalid JSON or a
//     refused value returns 2, with a message that never repeats a value from the file. A missing
//     default file is refused only with requireConfig. The shared checkout is `<project dir>/.git` being a directory
//     (a linked worktree has a `.git` file); the project directory is CLAUDE_PROJECT_DIR, else the
//     payload directory, and a `.git` that cannot be inspected counts as a shared checkout.
//
// PARSING is shell-aware but it is not a shell. One lexer reads quotes, backslashes, `$(...)`,
// backticks, process substitutions, redirections, comments and heredocs (the body of a heredoc is
// never read), splits on `&&`, `||`, `;`, `&`, `|` and newlines, follows `( ... )` groups and strips
// control words (`if`, `then`, `do`, `{`, `}`...), environment assignments and wrappers (`env`,
// `command`, `sudo`, `time`, `nohup`, `nice`, `timeout`, `xargs`...). Short options of a wrapper are
// read as a cluster (`env -iC/x`) and long ones may be abbreviated. The split string of `env -S` is
// cut by the same lexer and inspected as the command it stands for. Literal commands given to
// `bash -c` and similar forms are inspected recursively. Variables are not expanded.
// A `git checkout` or `git switch` that the hook does not understand (any option other than the
// branch-creating ones and `--detach`, `-`, `@{-1}`, a computed word) leaves the current branch
// unknown, which blocks a later commit or push. The forge options with a value (`-R`, `--repo`,
// `--hostname`) are skipped when `glab` or `gh` is read.
//
// LIMITS (nothing is silently bypassed; the message always names a way out):
//   - Interpreters and scripts are not inspected: `python -c`, `node -e`, a script file, `make`, `npm run`
//     may run git internally. The hook targets a working directory inherited by mistake, not a
//     deliberate bypass.
//   - Opaque forms are blocked in a shared checkout as soon as git, glab or gh appears as a word of
//     the command: a computed command word (`$GIT commit`), `find -exec git ...`, a shell fed by a
//     pipe or by `<` (`echo "git commit" | sh`), `git$IFS commit`, and `eval` with such a word. A
//     command name taken from a variable with no literal git, glab or gh in the command passes.
//   - A file injected into a shell (`cat x | bash`, `source x`) is not read; the body of a heredoc
//     is never scanned, even when the shell would expand it.
//   - glab and gh: only the sub-commands listed as writes are checked; an unlisted group passes.
//   - R4 (the `EnterWorktree` tool) is not part of this hook, see the rules above.
//   - The hook does not guard itself: editing the hook, its configuration or the harness settings
//     is not a shell command that it inspects.

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, posix, resolve } from 'node:path';

const PH = '\u0001'; // stands for a substitution whose value is unknown
const MAX_DEPTH = 12;
const PROTECTED = new Set(['main', 'master']);
const WRAPPER_OPTIONS = new Map([
  ['command', new Set()], ['nohup', new Set()], ['setsid', new Set()], ['builtin', new Set()],
  ['time', new Set(['-f', '--format', '-o', '--output'])],
  ['exec', new Set(['-a'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['ionice', new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid'])],
  ['env', new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string'])],
  ['sudo', new Set(['-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir', '-p', '--prompt',
    '--host', '-R', '--chroot', '-T', '--command-timeout', '-U', '--other-user', '-r', '--role', '-t', '--type'])],
  ['timeout', new Set(['-k', '--kill-after', '-s', '--signal'])],
  ['stdbuf', new Set(['-i', '--input', '-o', '--output', '-e', '--error'])],
  ['xargs', new Set(['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-J', '-L', '-n', '-P', '-s',
    '--eof', '--replace', '--max-lines', '--max-args', '--max-procs', '--max-chars'])],
]);
const CONTROL = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '}']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--config-env', '--git-dir', '--work-tree', '--namespace',
  '--attr-source', '--super-prefix']);
const PUSH_OPTS_WITH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
// Long options of `git push` that force, push everything or delete remotely; git accepts any unique
// prefix of a long option, so every prefix of these names counts.
const PUSH_FORCING = ['--force', '--force-with-lease', '--force-if-includes', '--mirror'];
const FORGE_OPTS_WITH_VALUE = new Set(['-R', '--repo', '--hostname']);
const REDIRECT = /^(?:GIT_DIR|GIT_WORK_TREE)=/;
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const SHELL_COMMAND_FLAG = /^-[A-Za-z]*c[A-Za-z]*$/;

const DEFAULT_HINT = 'Work on a feature branch and push that branch; a history rewrite or a change of main is ' +
  'for the user to do (or to allow explicitly).\n';

/** A blocking finding: the reason, an optional rule tag, an optional hint replacing the default. */
const stop = (reason, rule, hint) => ({ reason, rule, hint });

// ---------------------------------------------------------------------------------------------
// Lexer

/** Index of the `)` that closes a substitution whose body starts at `from`, or `src.length`. */
function closingParen(src, from) {
  let depth = 1;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') i++;
    else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end === -1) return src.length;
      i = end;
    } else if (c === '"') {
      for (i++; i < src.length && src[i] !== '"'; i++) if (src[i] === '\\') i++;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return src.length;
}

/** Index of the backtick that closes a substitution whose body starts at `from`, or `src.length`. */
function closingTick(src, from) {
  for (let i = from; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '`') return i;
  }
  return src.length;
}

/**
 * Read a command line into units, in order:
 *   { kind: 'cmd', sep, words, subs, redirs, stdin }  a simple command; `sep` is the operator that
 *     precedes it ('start', '&&', '||', ';', '&', '|', '|&', '\n'); `words` hold `{ t, dyn, tilde }`
 *     (text, true when the shell expands part of it, true when it starts with an unquoted `~`);
 *     `subs` are the sources of its substitutions; `redirs` the targets of its redirections.
 *   { kind: 'open', sep } / { kind: 'close' }  a parenthesised group.
 */
function lex(src) {
  const units = [];
  const heredocs = [];
  const n = src.length;
  let cmd = null;
  let word = null;
  let sep = 'start';
  let skipNext = false;
  let i = 0;

  const current = () => (cmd ??= { kind: 'cmd', sep, words: [], subs: [], redirs: [], stdin: false });
  const grow = (tilde = false) => {
    current();
    return (word ??= { t: '', dyn: false, tilde });
  };
  const endWord = () => {
    if (!word) return;
    if (skipNext) {
      skipNext = false;
      cmd.redirs.push(word.t);
    } else cmd.words.push(word);
    word = null;
  };
  const flush = () => {
    endWord();
    skipNext = false;
    const pushed = Boolean(cmd && (cmd.words.length || cmd.subs.length));
    if (pushed) {
      units.push(cmd);
      sep = 'start';
    }
    cmd = null;
    return pushed;
  };
  const separator = (next) => {
    const pushed = flush();
    // A newline after an operator continues the line: `a &&\n b`.
    if (pushed || next !== '\n') sep = next;
  };
  const substitute = (body, target) => {
    current().subs.push(body);
    target.t += PH;
    target.dyn = true;
  };
  const redirect = () => {
    // A descriptor number in front of the operator belongs to the operator (`2>&1`).
    if (word && /^\d+$/.test(word.t)) word = null;
    else endWord();
    if (src[i] === '<') current().stdin = true;
    i++;
    if (i < n && '>&|<'.includes(src[i])) i++;
    skipNext = true;
  };

  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '\\') {
      if (next !== '\n' && i + 1 < n) grow().t += next;
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      const stopAt = end === -1 ? n : end;
      grow().t += src.slice(i + 1, stopAt);
      i = stopAt + 1;
    } else if (c === '"') {
      const w = grow();
      let j = i + 1;
      while (j < n && src[j] !== '"') {
        const d = src[j];
        const after = src[j + 1];
        if (d === '\\' && j + 1 < n) {
          if (after === '"' || after === '\\' || after === '$' || after === '`') w.t += after;
          else if (after !== '\n') w.t += d + after;
          j += 2;
        } else if (d === '$' && after === '(') {
          const end = closingParen(src, j + 2);
          substitute(src.slice(j + 2, end), w);
          j = end + 1;
        } else if (d === '`') {
          const end = closingTick(src, j + 1);
          substitute(src.slice(j + 1, end), w);
          j = end + 1;
        } else {
          if (d === '$') w.dyn = true;
          w.t += d;
          j++;
        }
      }
      i = j + 1;
    } else if (c === '$' && next === '(') {
      const end = closingParen(src, i + 2);
      substitute(src.slice(i + 2, end), grow());
      i = end + 1;
    } else if (c === '`') {
      const end = closingTick(src, i + 1);
      substitute(src.slice(i + 1, end), grow());
      i = end + 1;
    } else if (c === '<' && next === '<' && src[i + 2] === '<') {
      endWord();
      current().stdin = true;
      skipNext = true;
      i += 3;
    } else if (c === '<' && next === '<') {
      endWord();
      let j = i + 2;
      const strip = src[j] === '-';
      if (strip) j++;
      while (src[j] === ' ' || src[j] === '\t') j++;
      let tag = '';
      if (src[j] === "'" || src[j] === '"') {
        const end = src.indexOf(src[j], j + 1);
        const stopAt = end === -1 ? n : end;
        tag = src.slice(j + 1, stopAt);
        j = stopAt + 1;
      } else {
        while (j < n && !/[\s;&|()<>]/.test(src[j])) {
          if (src[j] === '\\') j++;
          tag += src[j] ?? '';
          j++;
        }
      }
      heredocs.push({ tag, strip });
      i = j;
    } else if ((c === '<' || c === '>') && next === '(') {
      const end = closingParen(src, i + 2);
      substitute(src.slice(i + 2, end), grow());
      i = end + 1;
    } else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      redirect();
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
    } else if (c === '\n') {
      endWord();
      i++;
      // The bodies of the heredocs opened on this line are skipped, never read as commands.
      while (heredocs.length) {
        const { tag, strip } = heredocs.shift();
        while (i < n) {
          let end = src.indexOf('\n', i);
          if (end === -1) end = n;
          const line = strip ? src.slice(i, end).replace(/^\t+/, '') : src.slice(i, end);
          i = Math.min(end + 1, n);
          if (line === tag) break;
        }
      }
      separator('\n');
    } else if (c === ';') {
      i += next === ';' ? 2 : 1;
      separator(';');
    } else if (c === '&') {
      i += next === '&' ? 2 : 1;
      separator(next === '&' ? '&&' : '&');
    } else if (c === '|') {
      i += next === '|' || next === '&' ? 2 : 1;
      separator(next === '|' ? '||' : next === '&' ? '|&' : '|');
    } else if (c === '(') {
      flush();
      units.push({ kind: 'open', sep });
      sep = 'start';
      i++;
    } else if (c === ')') {
      flush();
      units.push({ kind: 'close' });
      i++;
    } else if (c === '#' && !word) {
      while (i < n && src[i] !== '\n') i++;
    } else {
      const w = grow(c === '~');
      if (c === '$') w.dyn = true;
      w.t += c;
      i++;
    }
  }
  flush();
  return units;
}

// ---------------------------------------------------------------------------------------------
// Paths

const stripSlash = (path) => (path.length > 1 ? path.replace(/\/+$/, '') : path);

/** Length of a leading `~`, `$HOME` or `${HOME}` that the shell expands to the home directory, else 0. */
function homePrefixLength(word) {
  const pattern = word.tilde ? /^~(?=\/|$)/ : word.dyn ? /^\$(?:HOME|\{HOME\})(?=\/|$)/ : null;
  const match = pattern?.exec(word.t);
  return match ? match[0].length : 0;
}

/** A target written in clear as absolute: `/x`, `~`, `~/x`, `$HOME`, `${HOME}/x`. */
function isExplicitTarget(word) {
  return word.t.startsWith('/') || (homePrefixLength(word) > 0 && !word.t.includes(PH));
}

/** The normalised absolute path of a word, or null when it is relative or depends on an expansion. */
function resolveAbsolute(word, home) {
  if (word.t.includes(PH)) return null;
  let text = word.t;
  const prefix = homePrefixLength(word);
  if (prefix) {
    if (!home) return null;
    text = stripSlash(home) + text.slice(prefix);
  }
  if (!text.startsWith('/') || text.includes('$')) return null;
  return stripSlash(posix.normalize(text));
}

/** The directory a `-C` or `cd` word designates, from `base`; null when it cannot be known. */
function resolveDir(word, base, home) {
  const absolute = resolveAbsolute(word, home);
  if (absolute !== null) return resolve(absolute);
  if (word.dyn || word.t.includes('$') || word.t.startsWith('~') || !base) return null;
  return resolve(base, word.t);
}

// ---------------------------------------------------------------------------------------------
// Wrappers, push targets

/** The long option of `options` that a (possibly abbreviated) `--name` designates; the name itself if none. */
function longOption(name, options) {
  if (options.has(name) || name.length < 3) return name;
  const matches = [...options].filter((option) => option.startsWith('--') && option.startsWith(name));
  return matches.length === 1 ? matches[0] : name;
}

/**
 * Read one option word of a wrapper: the value-taking option it carries (`key`) and the value glued
 * to it, if any. A short word is a cluster (`-iC/x`): the first value-taking letter ends it.
 */
function parseWrapperOption(option, options) {
  if (option.startsWith('--')) {
    const [name, attached] = option.split(/=(.*)/s, 2);
    const key = longOption(name, options);
    return options.has(key) ? { key, attached } : {};
  }
  for (let c = 1; c < option.length; c++) {
    const key = `-${option[c]}`;
    if (options.has(key)) return { key, attached: option.slice(c + 1) || undefined };
  }
  return {};
}

/** The words that a split string (`env -S`) stands for, read by the same lexer. */
function splitStringWords(text) {
  return lex(text).flatMap((unit) => (unit.kind === 'cmd'
    ? unit.words.map((w) => (w.t.includes(PH) ? { ...w, dyn: true } : w)) : []));
}

/**
 * Skip leading environment assignments and wrappers; follow the directory changes they make. The
 * words come back too: an `env -S` split string is spliced in place of its option.
 */
function unwrap(wordsIn, startDir, home) {
  const words = wordsIn.slice();
  let dir = startDir;
  let redirected = false;
  let i = 0;
  while (i < words.length) {
    const text = words[i].t;
    if (/^\w+=/.test(text)) {
      redirected ||= REDIRECT.test(text);
      i++;
      continue;
    }
    const wrapper = basename(text);
    const options = WRAPPER_OPTIONS.get(wrapper);
    if (!options) break;
    i++;
    // `command -v/-V` and `env` without a program are observations, not command execution.
    if (wrapper === 'command' && /^-[vV]$/.test(words[i]?.t ?? '')) return { i: words.length, words };
    while (words[i]?.t.startsWith('-')) {
      const option = words[i++].t;
      if (option === '--') break;
      const { key, attached } = parseWrapperOption(option, options);
      if (key === undefined) continue;
      const value = attached === undefined ? words[i++] : { ...words[i - 1], t: attached, tilde: false };
      if ((wrapper === 'env' && (key === '-C' || key === '--chdir'))
        || (wrapper === 'sudo' && (key === '-D' || key === '--chdir'))) {
        dir = value?.t ? resolveDir(value, dir, home) : null;
      } else if (wrapper === 'env' && (key === '-S' || key === '--split-string') && value?.t) {
        words.splice(i, 0, ...splitStringWords(value.t));
      }
    }
    if (wrapper === 'timeout') i++; // duration
  }
  return { i, dir, redirected, words };
}

function refspecTarget(spec) {
  const dst = spec.slice(spec.lastIndexOf(':') + 1).replace(/^\+/, '');
  return dst.replace(/^refs\/heads\//, '');
}

/** True when `name` (`--xyz`) is a proper or full prefix of the long option `full`. */
const abbreviates = (name, full) => name.length >= 3 && full.startsWith(name);

/** The value-taking long option of `git push` that an abbreviated `--name` designates, else the name. */
function pushOption(name) {
  if (PUSH_OPTS_WITH_VALUE.has(name) || !name.startsWith('--') || name.length < 3) return name;
  const matches = [...PUSH_OPTS_WITH_VALUE].filter((option) => option.startsWith(name));
  return matches.length === 1 ? matches[0] : name;
}

function pushTarget(args) {
  const positional = [];
  let remoteOption = false;
  let flags = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i].t;
    if (args[i].dyn) return { unknown: true };
    if (flags && arg === '--') { flags = false; continue; }
    if (!flags || arg === '-' || !arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    const given = arg.split('=', 1)[0];
    if (arg.startsWith('--')) {
      if (PUSH_FORCING.some((full) => abbreviates(given, full))) return { forced: true };
      if (abbreviates(given, '--all')) return { wide: 'all' };
      if (abbreviates(given, '--prune')) return { wide: 'prune' };
    }
    const name = pushOption(given);
    if (name === '--repo') remoteOption = true;
    const separateValue = PUSH_OPTS_WITH_VALUE.has(name) && !arg.includes('=');
    // -o takes a value, even inside a group; only letters before it are short options.
    if (!arg.startsWith('--')) {
      const short = arg.slice(1).split('o', 1)[0];
      if (/^[A-Za-z]+$/.test(short) && short.includes('f')) return { forced: true };
      if (arg === `-${short}o`) {
        i++;
        continue;
      }
    }
    if (separateValue && name === '--repo' && args[i + 1]?.dyn) return { unknown: true };
    if (separateValue) i++;
  }
  const refspecs = positional.slice(remoteOption ? 0 : 1);
  return { refspecs, forced: refspecs.some((arg) => arg.startsWith('+')) };
}

// ---------------------------------------------------------------------------------------------
// R1: sub-commands that only read

const GIT_READ_ONLY = new Set(['status', 'log', 'diff', 'show', 'blame', 'rev-parse', 'rev-list', 'describe',
  'ls-files', 'ls-tree', 'ls-remote', 'cat-file', 'shortlog', 'name-rev', 'merge-base', 'var', 'version',
  'help', 'fetch']);
const BRANCH_READ_FLAGS = new Set(['-a', '-r', '-v', '-vv', '--list', '-l', '--show-current', '--contains',
  '--merged', '--no-merged', '--all', '--remotes', '--verbose', '--no-color', '--color', '-q', '--quiet']);
const BRANCH_REF_FLAGS = new Set(['--contains', '--merged', '--no-merged']);

function gitReadsOnly(sub, args) {
  const text = args.map((w) => w.t);
  if (GIT_READ_ONLY.has(sub)) return true;
  switch (sub) {
    case 'reflog':
      return !['expire', 'delete'].includes(text[0]);
    case 'config':
      return text.some((x) => ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(x));
    case 'remote':
      return text.length === 0 || ['-v', 'show', 'get-url'].includes(text[0]);
    case 'stash':
      return text[0] === 'list' || text[0] === 'show';
    case 'worktree':
      return text[0] === 'list';
    case 'tag': {
      const listing = text.includes('-l') || text.includes('--list');
      return text.every((x) => x === '-l' || x === '--list' || /^-n\d*$/.test(x) || (listing && !x.startsWith('-')));
    }
    case 'branch': {
      const listing = text.includes('-l') || text.includes('--list');
      for (let k = 0; k < text.length; k++) {
        const x = text[k];
        if (x.startsWith('-')) {
          const flag = x.split('=')[0];
          const withValue = x.startsWith('--sort=') || x.startsWith('--format=') || x.startsWith('--color=')
            || x.startsWith('--abbrev');
          if (!BRANCH_READ_FLAGS.has(flag) && !withValue) return false;
          if (BRANCH_REF_FLAGS.has(x) && k + 1 < text.length && !text[k + 1].startsWith('-')) k++;
        } else if (!listing) {
          return false;
        }
      }
      return true;
    }
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Messages

const sharedText = (config) => config?.sharedCheckout ?? 'a shared checkout';

const r1Message = (sub, config) => stop(
  `git ${sub} has no explicit target in ${sharedText(config)}`,
  'R1',
  'Run it as `git -C <absolute-path> ...`, or start the command with `cd <absolute-path> &&`. The directory ' +
  'inherited from an earlier call is not a target, and neither is `-C .`.\n',
);

const r1Redirect = (config) => stop(
  `a git write redirected by GIT_DIR, GIT_WORK_TREE, --git-dir, --work-tree or --namespace is blocked in ${sharedText(config)}`,
  'R1',
  'The branch of the target cannot be checked from the current directory. Drop the redirection and use ' +
  '`git -C <absolute-path>`.\n',
);

function r2Message(tool, what, config) {
  const { forgeHost, forgeGroup } = config ?? {};
  const repository = forgeHost || forgeGroup
    ? `${forgeHost ?? '<host>'}/${forgeGroup ?? '<group>'}/<project>` : '<repository>';
  return stop(
    `\`${tool} ${what}\` writes to a forge without -R or --repo in ${sharedText(config)}`,
    'R2',
    `Name the repository: \`-R ${repository}\` (host included when the forge is not the default one).\n`,
  );
}

const r3Root = (config) => `~/${config.worktreeRoot}/<name>`;

const r3Convention = (config) => stop(
  'git worktree add is outside the worktree convention',
  'R3',
  `Create worktrees under ${r3Root(config)}, never under .claude/worktrees, a temporary directory or a ` +
  'relative path:\n  git -C <repository> worktree add --no-track ' + r3Root(config) + ' -b <branch> origin/main\n',
);

const r3Unresolved = (config) => stop(
  'the path of git worktree add cannot be resolved',
  'R3',
  `A relative path, or one that carries a variable other than the home directory, cannot be checked: write ` +
  `it in clear as ${r3Root(config)}.\n`,
);

const OPAQUE = stop(
  'an opaque form that contains git, glab or gh is blocked in a shared checkout (fail-closed)',
  undefined,
  'A computed command, `find -exec`, a shell fed by stdin or `$IFS` glued to the name cannot be inspected. ' +
  'Write the command in clear: `git -C <absolute-path> ...`, `cd <absolute-path> && ...` or `-R <repository>`.\n',
);

const OPAQUE_EVAL = stop(
  '`eval` with git, glab or gh is blocked in a shared checkout (fail-closed)',
  undefined,
  'Write the command without `eval`: `git -C <absolute-path> ...`, `cd <absolute-path> && ...` or `-R <repository>`.\n',
);

const TOO_DEEP = stop('nested shell command is too deep to inspect', undefined, 'Flatten the command.\n');

// ---------------------------------------------------------------------------------------------
// R2: forge writes

const GLAB_WRITES = {
  mr: ['create', 'merge', 'update', 'close', 'approve', 'revoke', 'reopen', 'note', 'delete', 'rebase', 'todo',
    'subscribe', 'unsubscribe', 'checkout'],
  issue: ['create', 'update', 'close', 'delete', 'note', 'reopen', 'subscribe', 'unsubscribe'],
  repo: ['*'],
  release: ['create', 'delete', 'upload'],
  ci: ['run', 'retry', 'cancel', 'delete', 'trigger'],
  label: ['create', 'delete'],
  variable: ['set', 'delete'],
};
const GH_WRITES = {
  pr: ['create', 'merge', 'close', 'edit', 'comment', 'review', 'ready', 'reopen', 'checkout', 'lock', 'unlock'],
  issue: ['create', 'edit', 'close', 'comment', 'delete', 'reopen', 'pin', 'transfer'],
  repo: ['*'],
  release: ['create', 'delete', 'upload', 'edit'],
  workflow: ['run', 'enable', 'disable'],
  run: ['rerun', 'cancel', 'delete'],
  label: ['*'],
  secret: ['*'],
  variable: ['*'],
};

function apiWrites(args) {
  for (let k = 0; k < args.length; k++) {
    const x = args[k].t;
    if (x === '-X' || x === '--method') {
      if ((args[k + 1]?.t ?? '').toUpperCase() !== 'GET') return true;
    } else if (x.startsWith('-X') && x.length > 2) {
      if (x.slice(2).toUpperCase() !== 'GET') return true;
    } else if (x.startsWith('--method=')) {
      if (x.slice(9).toUpperCase() !== 'GET') return true;
    } else if (['-f', '-F', '--field', '--raw-field', '--input'].includes(x)
      || x.startsWith('--field=') || x.startsWith('--raw-field=') || x.startsWith('--input=')
      || /^-[fF]./.test(x)) {
      return true;
    }
  }
  return false;
}

function inspectForge(tool, args, config) {
  const explicit = args.some((w) => w.t === '-R' || w.t === '--repo' || w.t.startsWith('--repo=')
    || (w.t.startsWith('-R') && w.t.length > 2));
  if (explicit) return null;
  const positional = [];
  for (let k = 0; k < args.length; k++) {
    const x = args[k].t;
    if (FORGE_OPTS_WITH_VALUE.has(x)) { k++; continue; }
    if (!x.startsWith('-')) positional.push(x);
  }
  if (positional.length === 0) return null;
  const [group, verb = ''] = positional;
  if (group === 'api') return apiWrites(args) ? r2Message(tool, 'api', config) : null;
  const verbs = (tool === 'gh' ? GH_WRITES : GLAB_WRITES)[group];
  if (!verbs) return null;
  if (verbs[0] === '*') return r2Message(tool, `${group} ${verb}`.trim(), config);
  return verbs.includes(verb) ? r2Message(tool, `${group} ${verb}`, config) : null;
}

// ---------------------------------------------------------------------------------------------
// R3: worktree convention

const WORKTREE_VALUE_FLAGS = new Set(['-b', '-B', '--reason']);

function inspectWorktreeAdd(args, ctx) {
  const { config, home } = ctx;
  let target = null;
  for (let k = 1; k < args.length; k++) {
    if (WORKTREE_VALUE_FLAGS.has(args[k].t)) { k++; continue; }
    if (args[k].t.startsWith('-')) continue;
    target = args[k];
    break;
  }
  if (!target) return null;
  if (target.t.includes('.claude/worktrees')) return r3Convention(config);
  const path = home ? resolveAbsolute(target, home) : null;
  if (path === null) return r3Unresolved(config);
  const prefix = `${stripSlash(home)}/${config.worktreeRoot}/`;
  if (!path.startsWith(prefix) || path.length === prefix.length || path.includes('.claude/worktrees')) {
    return r3Convention(config);
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Git commands

function inspectGit(args, startDir, redirectedIn, ctx, state) {
  const { config, home } = ctx;
  const shared = ctx.sharedCheckout === true;
  const branchOf = (dir) => (typeof ctx.currentBranch === 'function' ? ctx.currentBranch(dir) : ctx.currentBranch);
  let dir = startDir;
  let redirected = redirectedIn;
  let explicit = state.armed;
  const aliases = new Set();
  let j = 0;
  while (j < args.length && args[j].t.startsWith('-')) {
    const arg = args[j].t;
    const [name, attached] = arg.split(/=(.*)/s, 2);
    const separate = attached === undefined && GIT_OPTS_WITH_VALUE.has(name);
    const value = separate ? args[j + 1]?.t : attached;
    if (name === '-C') {
      const target = separate ? args[j + 1] : (attached === undefined ? undefined : { ...args[j], t: attached, tilde: false });
      if (target) {
        if (isExplicitTarget(target)) explicit = true;
        dir = resolveDir(target, dir, home);
      }
    }
    if (name === '--git-dir' || name === '--work-tree' || name === '--namespace') redirected = true;
    if (name === '-c' || name === '--config-env') {
      const alias = value?.match(/^alias\.([^=]+)=/i)?.[1].toLowerCase();
      if (alias) aliases.add(alias);
    }
    j += separate ? 2 : 1;
  }
  const sub = args[j]?.t;
  const rest = args.slice(j + 1);
  if (sub === undefined) return null;
  if (aliases.has(sub.toLowerCase())) return stop('git alias declared on the command line cannot be checked');

  if (sub === 'worktree' && rest[0]?.t === 'add' && config?.worktreeRoot) {
    const found = inspectWorktreeAdd(rest, ctx);
    if (found) return found;
  }
  const reads = gitReadsOnly(sub, rest);
  if (shared && redirected && !reads) return r1Redirect(config);
  if ((sub === 'push' || sub === 'commit') && (redirected || !dir)) {
    return stop('git mutation has an unknown or redirected repository or worktree');
  }
  const currentBranch = () => (state.branches.has(dir) ? state.branches.get(dir) : branchOf(dir));
  if (sub === 'checkout' || sub === 'switch') {
    if (dir && !redirected && !rest.some((w) => w.t === '--')) {
      // Only the forms below are understood; any other one leaves the branch unknown (fail-closed).
      const [first] = rest;
      const create = sub === 'checkout' ? /^-[bB]$/ : /^-[cC]$/;
      const named = (word) => (!word || word.dyn || word.t.includes(PH) ? undefined : word.t);
      if (rest.some((w) => w.t === '--detach') || (sub === 'switch' && rest.some((w) => w.t === '-d'))) {
        state.branches.set(dir, undefined);
      } else if (create.test(first?.t ?? '')) {
        state.branches.set(dir, named(rest[1]));
      } else if (rest.length === 1 && !first.t.startsWith('-')) {
        // A single word is a branch, or a path for `checkout` when no such branch exists.
        if (first.dyn || first.t.includes('@{')) state.branches.set(dir, undefined);
        else if (sub === 'switch' || ctx.hasBranch?.(dir, first.t)) state.branches.set(dir, first.t);
      } else if (rest.length > 0) {
        state.branches.set(dir, undefined);
      }
    }
  } else if (sub === 'push') {
    const { forced, unknown, wide, refspecs } = pushTarget(rest);
    if (unknown) return stop('git push has a target that cannot be determined without shell expansion');
    if (forced) return stop('git push --force is blocked (also --mirror, --force-with-lease and "+" refspecs)');
    if (wide === 'all') return stop('git push --all pushes main and master too, and is blocked');
    if (wide === 'prune') return stop('git push --prune deletes remote branches, and is blocked');
    const targets = refspecs.map(refspecTarget);
    if (targets.some((target) => PROTECTED.has(target))) return stop('git push directly to main or master is blocked');
    if (!targets.length || targets.includes('HEAD')) {
      const branch = currentBranch();
      if (!branch) return stop('git push has no known current branch');
      if (PROTECTED.has(branch)) return stop('git push directly to main or master is blocked');
    }
  } else if (sub === 'commit') {
    const branch = currentBranch();
    if (!branch) return stop('git commit has no known current branch');
    if (PROTECTED.has(branch)) return stop('git commit directly on main or master is blocked');
  }
  if (shared && !explicit && !reads) return r1Message(sub, config);
  return null;
}

// ---------------------------------------------------------------------------------------------
// Commands and command lines

const forgeToken = (text) => text.split(/[^A-Za-z0-9_-]+/).some((x) => x === 'git' || x === 'glab' || x === 'gh');

/** A form that hides the command word from the inspection, in a shared checkout. */
function isOpaque(head, prog, rest, unit, hasForge) {
  if (/^(?:git|glab|gh)\$\{?IFS\}?/.test(head.t)) return true;
  if (hasForge && (head.t.includes('$') || head.t.includes(PH))) return true;
  if (prog === 'find' && rest.some((w) => FIND_EXEC.has(w.t)) && rest.some((w) => forgeToken(w.t))) return true;
  return SHELLS.has(prog) && hasForge && (unit.stdin || unit.sep === '|' || unit.sep === '|&')
    && !rest.some((w) => SHELL_COMMAND_FLAG.test(w.t));
}

/** Inspect one simple command. Returns `{ found }` to block, `{ armsTarget }` after `cd <absolute>`, or `{}`. */
function inspectCommand(unit, hasForge, ctx, state, depth) {
  const { home } = ctx;
  for (const source of unit.subs) {
    const found = analyze(source, ctx, { ...state }, depth + 1);
    if (found) return { found };
  }
  let skip = 0;
  while (skip < unit.words.length && CONTROL.has(unit.words[skip].t)) skip++;
  const lead = unwrap(unit.words.slice(skip), state.dir, home);
  const { words } = lead;
  if (lead.i >= words.length) return {};
  const redirected = lead.redirected || Boolean(ctx.redirected) || state.redirected;
  const head = words[lead.i];
  const prog = basename(head.t);
  const rest = words.slice(lead.i + 1);
  const shared = ctx.sharedCheckout === true;

  if (shared && !state.armed && isOpaque(head, prog, rest, unit, hasForge)) return { found: OPAQUE };

  if (SHELLS.has(prog)) {
    for (let k = 0; k < rest.length && rest[k].t.startsWith('-') && rest[k].t !== '--'; k++) {
      if (['-o', '-O', '+o', '+O'].includes(rest[k].t)) { k++; continue; }
      if (SHELL_COMMAND_FLAG.test(rest[k].t) && rest[k + 1]) {
        const found = analyze(rest[k + 1].t, ctx, { ...state, dir: lead.dir, redirected }, depth + 1);
        return found ? { found } : {};
      }
    }
    return {};
  }
  if (prog === 'eval') {
    const flat = rest.map((w) => w.t).join(' ');
    return shared && flat.split(/[\s;&|(){}`$"']+/).some((x) => x === 'git' || x === 'glab' || x === 'gh')
      ? { found: OPAQUE_EVAL } : {};
  }
  if (prog === 'popd') { // back to a directory that is not known
    state.dir = null;
    state.armed = false;
    return {};
  }
  if (prog === 'cd' || prog === 'pushd') {
    let k = 0;
    while (k < rest.length && /^-[LPe@]$/.test(rest[k].t)) k++;
    if (rest[k]?.t === '--') k++;
    const target = rest[k];
    if (target?.dyn && /^\$\{?PWD\}?$/.test(target.t)) return {}; // `cd $PWD` changes nothing
    if (!target) state.dir = home ? stripSlash(home) : null;
    else state.dir = target.t === '-' ? null : resolveDir(target, lead.dir, home);
    // A directory change that is not itself explicit takes the arming away.
    const armsTarget = Boolean(target) && isExplicitTarget(target);
    if (!armsTarget) state.armed = false;
    return { armsTarget };
  }
  if (prog === 'git') {
    const found = inspectGit(rest, lead.dir, redirected, ctx, state);
    return found ? { found } : {};
  }
  if ((prog === 'glab' || prog === 'gh') && shared) {
    const found = inspectForge(prog, rest, ctx.config);
    return found ? { found } : {};
  }
  return {};
}

/**
 * Inspect a command line. `state` holds the directory (null when unknown), `armed` (an absolute
 * `cd` is chained by `&&` up to the current command), `redirected` and the branches that earlier
 * `checkout` or `switch` commands set. Returns a finding or null.
 */
function analyze(src, ctx, state, depth) {
  if (depth > MAX_DEPTH) return TOO_DEEP;
  const units = lex(src);
  const hasForge = units.some((u) => u.kind === 'cmd' && (u.words.some((w) => forgeToken(w.t))
    || u.subs.some(forgeToken) || u.redirs.some(forgeToken)));
  const scopes = [];
  let pendingCd = false;
  for (const unit of units) {
    if (unit.kind === 'close') {
      const saved = scopes.pop();
      if (saved) {
        state.dir = saved.dir;
        state.armed = saved.armed;
      }
      pendingCd = false;
      continue;
    }
    const piped = unit.sep === '|' || unit.sep === '|&';
    if (piped) pendingCd = false;
    else {
      // Only an unbroken chain of `&&` keeps an absolute `cd` armed: after `;`, `||`, `&` or a
      // newline git could run in the inherited directory (the `cd` may have failed).
      if (pendingCd) state.armed = true;
      pendingCd = false;
      if (unit.sep !== 'start' && unit.sep !== '&&') state.armed = false;
    }
    if (unit.kind === 'open') {
      scopes.push({ dir: state.dir, armed: state.armed });
      continue;
    }
    const outcome = inspectCommand(unit, hasForge, ctx, state, depth);
    if (outcome.found) return outcome.found;
    if (outcome.armsTarget && !piped) pendingCd = true;
  }
  return null;
}

export function evaluate(payload, ctx = {}) {
  const tool = typeof payload?.tool_name === 'string' ? payload.tool_name.toLowerCase() : null;
  if (tool === 'enterworktree' && ctx?.config?.blockEnterWorktree) {
    return {
      block: true,
      message: 'WORKSPACE GUARD: EnterWorktree is disabled by configuration. Use an explicit git worktree add target instead.\n',
    };
  }
  const command = payload?.tool_input?.command;
  if (typeof command !== 'string' || !command) return { block: false };
  if (tool !== null && tool !== 'bash' && tool !== 'shell') return { block: false };
  let found;
  try {
    const state = {
      dir: payload.cwd || process.cwd(),
      armed: false,
      redirected: false,
      branches: new Map(),
    };
    found = analyze(command, ctx ?? {}, state, 0);
  } catch (e) {
    found = stop(`internal error while inspecting the command (${e?.message ?? e})`);
  }
  if (!found) return { block: false };
  const tag = found.rule ? ` (${found.rule})` : '';
  return {
    block: true,
    message: `WORKSPACE GUARD${tag}: ${found.reason}.\n${found.hint ?? DEFAULT_HINT}Command: ${command}\n`,
  };
}

// ---------------------------------------------------------------------------------------------
// Configuration

const HOST_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;
const GROUP_PATTERN = /^[A-Za-z0-9._-]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const CONFIG_CHECKS = {
  forgeHost: (value) => typeof value === 'string' && value.length <= 253 && HOST_PATTERN.test(value)
    ? null : 'forgeHost must be a host name made of letters, digits, hyphens and dots',
  forgeGroup: (value) => typeof value === 'string' && GROUP_PATTERN.test(value)
    ? null : 'forgeGroup must be a non-empty text of letters, digits, dots, hyphens and underscores',
  sharedCheckout: (value) => typeof value === 'string' && value.length >= 1 && value.length <= 200
    && !CONTROL_CHARS.test(value)
    ? null : 'sharedCheckout must be one line of 1 to 200 printable characters',
  worktreeRoot: (value) => {
    const valid = typeof value === 'string' && value.length > 0 && !CONTROL_CHARS.test(value)
      && !/[~$\\]/.test(value) && !value.startsWith('/')
      && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part !== '.claude');
    return valid ? null : 'worktreeRoot must be a path relative to the home directory, without empty, ".", "..", "~", "$", "\\" or ".claude" parts';
  },
  blockEnterWorktree: (value) => typeof value === 'boolean' ? null : 'blockEnterWorktree must be a boolean',
};

/**
 * Validate the text of a configuration file. Returns `{ ok: true, config }` or `{ ok: false, error }`.
 * The error never repeats a value read from the file.
 */
export function parseGuardConfig(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: 'the file is not valid JSON' };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'the file must hold a JSON object' };
  }
  const config = {};
  for (const key of Object.keys(data)) {
    if (!Object.hasOwn(CONFIG_CHECKS, key)) {
      return { ok: false, error: `unknown key (allowed: ${Object.keys(CONFIG_CHECKS).join(', ')})` };
    }
    const problem = CONFIG_CHECKS[key](data[key]);
    if (problem) return { ok: false, error: problem };
    config[key] = data[key];
  }
  return { ok: true, config };
}

/** Where the configuration is read: the explicit WORKSPACE_GUARD_CONFIG, else the default file. */
export function resolveConfigPath(env, home) {
  const explicit = env?.WORKSPACE_GUARD_CONFIG;
  if (typeof explicit === 'string' && explicit) return { path: explicit, explicit: true };
  const base = env?.XDG_CONFIG_HOME || join(home, '.config');
  return { path: join(base, 'magcc', 'workspace-guard.json'), explicit: false };
}

class ConfigError extends Error {}

/** The validated configuration, or undefined when the default file does not exist. Throws ConfigError. */
function loadConfig(env, home, requireConfig) {
  const { path, explicit } = resolveConfigPath(env, home);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch (e) {
    if (e?.code === 'ENOENT' && !explicit && !requireConfig) return undefined;
    throw new ConfigError(e?.code === 'ENOENT'
      ? `the configuration file${explicit ? ' named by WORKSPACE_GUARD_CONFIG' : ''} does not exist (${path})`
      : `the configuration file cannot be read (${path})`);
  }
  const parsed = parseGuardConfig(text);
  if (!parsed.ok) throw new ConfigError(`the configuration file is refused (${path}): ${parsed.error}`);
  return parsed.config;
}

// ---------------------------------------------------------------------------------------------
// Entry point

function gitRead(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    }).trim();
  } catch {
    return undefined;
  }
}

/** Branch of `dir`; symbolic-ref also names the branch of an unborn HEAD. Detached or unreadable: undefined. */
const gitBranch = (dir) => gitRead(dir, ['symbolic-ref', '--short', '-q', 'HEAD']) || undefined;

const gitHasBranch = (dir, branch) => gitRead(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) !== undefined;

/** A linked worktree has a `.git` file; a `.git` directory (or one that cannot be inspected) is a shared checkout. */
function isSharedCheckout(projectDir) {
  if (!projectDir) return true;
  try {
    return lstatSync(join(projectDir, '.git')).isDirectory();
  } catch {
    return true;
  }
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('expected a hook input object');
  }
  const tool = payload.tool_name;
  if ((tool !== undefined && typeof tool !== 'string')
      || (payload.cwd !== undefined && typeof payload.cwd !== 'string')
      || ((tool === undefined || /^(bash|shell)$/i.test(tool))
        && (typeof payload.tool_input?.command !== 'string' || !payload.tool_input.command.trim()))) {
    throw new Error('expected a shell command in the hook input');
  }
  return payload;
}

export async function runGuard({ requireConfig = false } = {}) {
  try {
    const payload = await readStdinJson();
    const home = homedir();
    const config = loadConfig(process.env, home, requireConfig);
    const projectDir = process.env.CLAUDE_PROJECT_DIR ?? payload.cwd;
    const verdict = evaluate(payload, {
      sharedCheckout: isSharedCheckout(projectDir),
      home,
      currentBranch: gitBranch,
      hasBranch: gitHasBranch,
      redirected: Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE),
      config,
    });
    if (verdict.block) {
      process.stderr.write(verdict.message);
      return 2;
    }
    return 0;
  } catch (e) {
    process.stderr.write(e instanceof ConfigError
      ? `WORKSPACE GUARD: ${e.message}. ${requireConfig ? 'Provide a valid file' : 'Fix the file or unset WORKSPACE_GUARD_CONFIG'}; blocking for safety.\n`
      : `WORKSPACE GUARD: internal error, blocking for safety: ${e?.message ?? e}\n`);
    return 2;
  }
}
