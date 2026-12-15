// Generated from setup/hooks/impl/workspace-guard.mjs — do not edit by hand.
// Hook "workspace-guard" (event: pre-tool, tool `shell`): a deliberately small git guard.
//
// A best-effort guard against agent mistakes. Its primary rules are:
//   1. a force push: `git push` with -f / --force / --force-with-lease (also `--force-if-includes`),
//      or a refspec starting with `+`. `--force-with-lease` is blocked too: the hook cannot judge
//      whether the lease is a safe one, and rewriting remote history is a decision for the human.
//   2. a `git commit` or `git push` aimed directly at `main` or `master`.
//
// Contract: `evaluate(payload, opts)` is pure (no I/O, no spawn).
//   - payload: `{ tool_name, tool_input: { command }, cwd }`. `tool_name` is compared without
//     case and only `bash` / `shell` are inspected; a payload with no `tool_name` but a string
//     command is inspected too. Any other tool, or no command: `{ block: false }`.
//   - opts.currentBranch: string, or `(dir) => string | undefined` where `dir` is the directory
//     the git command runs in (payload.cwd, moved by `cd <dir>` and `git -C <dir>` earlier in the
//     command). Needed to catch an implicit target: `git commit` or a bare `git push` while
//     HEAD is on main/master. Unknown (undefined) blocks commands that need that branch.
//   - opts.hasBranch(dir, branch) identifies a local branch for ambiguous `git checkout <name>`.
//   - opts.redirected indicates an inherited GIT_DIR or GIT_WORK_TREE.
//   - returns `{ block: false }` or `{ block: true, message }`.
// `main()` supplies `currentBranch` by running `git rev-parse` and is FAIL-CLOSED: a crash
// or unreadable input exits 2.
//
// Parsing is shell-aware but not a shell: quotes are honoured, commands are split on
// shell separators, and literal commands passed with `bash -c` and similar forms are inspected
// recursively. Variables and command substitutions are not expanded.

import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROTECTED = new Set(['main', 'master']);
const WRAPPER_OPTIONS = new Map([
  ['command', new Set()], ['nohup', new Set()], ['setsid', new Set()],
  ['time', new Set(['-f', '--format', '-o', '--output'])],
  ['exec', new Set(['-a'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['ionice', new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid'])],
  ['env', new Set(['-u', '--unset', '-C', '--chdir'])],
  ['sudo', new Set(['-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir', '-p', '--prompt'])],
  ['timeout', new Set(['-k', '--kill-after', '-s', '--signal'])],
  ['stdbuf', new Set(['-i', '--input', '-o', '--output', '-e', '--error'])],
  ['xargs', new Set(['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-L', '-n', '-P', '-s',
    '--eof', '--replace', '--max-lines', '--max-args', '--max-procs', '--max-chars'])],
]);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--config-env', '--git-dir', '--work-tree', '--namespace']);
const PUSH_OPTS_WITH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
const REDIRECT = /^(?:GIT_DIR|GIT_WORK_TREE)=/;
const SEPARATORS = new Set(['&', '|', ';', '\n', '(', ')']);

/** Split a command line into simple commands (arrays of words), honouring quotes. */
function tokenize(cmd) {
  const segments = [];
  let words = [];
  let dynamic = new Set();
  let word = null;
  let expands = false;
  let quote = null;
  const endWord = () => {
    if (word !== null) {
      if (expands) dynamic.add(words.length);
      words.push(word);
    }
    word = null;
    expands = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length) segments.push({ words, dynamic });
    words = [];
    dynamic = new Set();
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < cmd.length) word += cmd[++i];
      else {
        if (quote === '"' && (c === '$' || c === '`')) expands = true;
        word += c;
      }
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (c === '\\' && i + 1 < cmd.length) {
      if (cmd[++i] !== '\n') word = (word ?? '') + cmd[i];
    }
    else if (SEPARATORS.has(c)) {
      endSegment();
      if (c === '(' || c === ')') segments.push(c);
    }
    else if (/\s/.test(c)) endWord();
    else {
      if (c === '$' || c === '`') expands = true;
      word = (word ?? '') + c;
    }
  }
  endSegment();
  return segments;
}

function refspecTarget(spec) {
  const dst = spec.slice(spec.lastIndexOf(':') + 1).replace(/^\+/, '');
  return dst.replace(/^refs\/heads\//, '');
}

function unwrap(words, dynamic, initialDir) {
  let dir = initialDir;
  let redirected = false;
  let i = 0;
  while (i < words.length) {
    if (/^\w+=/.test(words[i])) {
      redirected ||= REDIRECT.test(words[i]);
      i++;
      continue;
    }
    const wrapper = basename(words[i]);
    const options = WRAPPER_OPTIONS.get(wrapper);
    if (!options) break;
    i++;
    // `command -v/-V` and `env` without a program are observations, not command execution.
    if (wrapper === 'command' && /^-[vV]$/.test(words[i] ?? '')) return { i: words.length };
    while (words[i]?.startsWith('-')) {
      const option = words[i++];
      if (option === '--') break;
      const [name, attached] = option.split(/=(.*)/s, 2);
      const changesDir = (wrapper === 'env' && ['-C', '--chdir'].includes(name))
        || (wrapper === 'sudo' && ['-D', '--chdir'].includes(name));
      if (options.has(name)) {
        const valueIndex = attached === undefined ? i++ : i - 1;
        if (changesDir) {
          const value = attached ?? words[valueIndex];
          dir = dir && value && !dynamic.has(valueIndex) ? resolve(dir, value) : null;
        }
      }
    }
    if (wrapper === 'timeout') i++; // duration
  }
  return { i, dir, redirected };
}

function pushTarget(args, dynamic, start) {
  const positional = [];
  let remoteOption = false;
  let flags = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (dynamic.has(start + i)) return { unknown: true };
    if (flags && arg === '--') { flags = false; continue; }
    if (!flags || arg === '-' || !arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    const name = arg.split('=', 1)[0];
    if (name === '--mirror' || /^--force(?:-with-lease|-if-includes)?$/.test(name)) {
      return { forced: true };
    }
    if (name === '--repo') remoteOption = true;
    const separateValue = PUSH_OPTS_WITH_VALUE.has(name) && arg === name;
    // -o takes a value, even inside a group; only letters before it are short options.
    if (!arg.startsWith('--')) {
      const short = arg.slice(1).split('o', 1)[0];
      if (/^[A-Za-z]+$/.test(short) && short.includes('f')) return { forced: true };
      if (arg === `-${short}o`) {
        i++;
        continue;
      }
    }
    if (separateValue && name === '--repo' && dynamic.has(start + i + 1)) return { unknown: true };
    if (separateValue) i++;
  }
  const refspecs = positional.slice(remoteOption ? 0 : 1);
  return { refspecs, forced: refspecs.some((arg) => arg.startsWith('+')) };
}

function inspect(cmd, state, opts, depth) {
  const branchOf = (dir) => (typeof opts.currentBranch === 'function' ? opts.currentBranch(dir) : opts.currentBranch);
  const scopes = [];
  for (const segment of tokenize(cmd)) {
    if (segment === '(') { scopes.push(state.dir); continue; }
    if (segment === ')') {
      if (scopes.length) state.dir = scopes.pop();
      continue;
    }
    const { words, dynamic } = segment;
    let { i, dir, redirected } = unwrap(words, dynamic, state.dir);
    redirected ||= opts.redirected || state.redirected;
    const prog = basename(words[i] ?? '');
    if (prog === 'cd') {
      const pathIndex = words[i + 1] === '--' ? i + 2 : i + 1;
      const path = words[pathIndex];
      if (dynamic.has(pathIndex) && (path === '$PWD' || path === '${PWD}')) continue;
      state.dir = dir && path && path !== '-' && !path.startsWith('~') && !dynamic.has(pathIndex)
        ? resolve(dir, path) : null;
      continue;
    }
    if (SHELLS.has(prog)) {
      for (let k = i + 1; words[k]?.startsWith('-') && words[k] !== '--'; k++) {
        if (words[k] === '-o' || words[k] === '-O') { k++; continue; }
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(words[k]) && words[k + 1]) {
          if (depth >= 12) return 'nested shell command is too deep to inspect';
          const reason = inspect(words[k + 1], { ...state, dir, redirected }, opts, depth + 1);
          if (reason) return reason;
          break;
        }
      }
      continue;
    }
    if (prog !== 'git') continue;
    const aliases = new Set();
    let j = i + 1;
    while (j < words.length && words[j].startsWith('-')) {
      const arg = words[j];
      const [name, attached] = arg.split(/=(.*)/s, 2);
      const separate = attached === undefined && GIT_OPTS_WITH_VALUE.has(name);
      const value = separate ? words[j + 1] : attached;
      if (name === '-C' && value) dir = dir && !dynamic.has(j + 1) ? resolve(dir, value) : null;
      if (name === '--git-dir' || name === '--work-tree' || name === '--namespace') redirected = true;
      if (name === '-c' || name === '--config-env') {
        const alias = value?.match(/^alias\.([^=]+)=/i)?.[1].toLowerCase();
        if (alias) aliases.add(alias);
      }
      j += separate ? 2 : 1;
    }
    const sub = words[j];
    const args = words.slice(j + 1);
    if (aliases.has(sub?.toLowerCase())) return 'git alias declared on the command line cannot be checked';
    if ((sub === 'push' || sub === 'commit') && (redirected || !dir)) {
      return 'git mutation has an unknown or redirected repository or worktree';
    }
    const currentBranch = () => state.branches.has(dir) ? state.branches.get(dir) : branchOf(dir);
    if (sub === 'checkout' || sub === 'switch') {
      if (!dir || redirected || args.includes('--')) continue;
      if (args.includes('--detach') || (sub === 'switch' && args.includes('-d'))) {
        state.branches.set(dir, undefined);
        continue;
      }
      const create = sub === 'checkout' ? /^-[bB]$/ : /^-[cC]$/;
      const createsBranch = create.test(args[0]);
      const namesBranch = args.length === 1 && !args[0].startsWith('-')
        && (sub === 'switch' || opts.hasBranch?.(dir, args[0]));
      if (createsBranch || namesBranch) {
        const index = createsBranch ? 1 : 0;
        state.branches.set(dir, dynamic.has(j + 1 + index) ? undefined : args[index]);
      }
    } else if (sub === 'push') {
      const { forced, unknown, refspecs } = pushTarget(args, dynamic, j + 1);
      if (unknown) return 'git push has a target that cannot be determined without shell expansion';
      if (forced) return 'git push --force is blocked (also --mirror, --force-with-lease and "+" refspecs)';
      const targets = refspecs.map(refspecTarget);
      if (targets.some((target) => PROTECTED.has(target))) return 'git push directly to main or master is blocked';
      if (targets.length && !targets.includes('HEAD')) continue;
      const branch = currentBranch();
      if (!branch) return 'git push has no known current branch';
      if (PROTECTED.has(branch)) return 'git push directly to main or master is blocked';
    } else if (sub === 'commit') {
      const branch = currentBranch();
      if (!branch) return 'git commit has no known current branch';
      if (PROTECTED.has(branch)) return 'git commit directly on main or master is blocked';
    }
  }
  return null;
}

export function evaluate(payload, opts = {}) {
  const command = payload?.tool_input?.command;
  if (typeof command !== 'string' || !command) return { block: false };
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name.toLowerCase() : null;
  if (tool !== null && tool !== 'bash' && tool !== 'shell') return { block: false };
  const reason = inspect(command, { dir: payload.cwd || process.cwd(), branches: new Map() }, opts, 0);
  if (!reason) return { block: false };
  return {
    block: true,
    message:
      `WORKSPACE GUARD: ${reason}.\n` +
      'Work on a feature branch and push that branch; a history rewrite or a change of main is ' +
      'for the user to do (or to allow explicitly). Command: ' + command + '\n',
  };
}

function gitRead(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    }).trim();
  } catch {
    return undefined;
  }
}

function gitBranch(dir) {
  // Unlike rev-parse, symbolic-ref also identifies the branch of an unborn HEAD.
  const ref = gitRead(dir, ['symbolic-ref', '--quiet', 'HEAD']);
  const prefix = 'refs/heads/';
  return ref?.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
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

export async function main() {
  try {
    const verdict = evaluate(await readStdinJson(), {
      currentBranch: gitBranch,
      hasBranch: (dir, branch) => gitRead(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) !== undefined,
      redirected: Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE),
    });
    if (verdict.block) {
      process.stderr.write(verdict.message);
      process.exit(2);
    }
    process.exit(0);
  } catch (e) {
    process.stderr.write(`WORKSPACE GUARD: internal error, blocking for safety: ${e?.message ?? e}\n`);
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
