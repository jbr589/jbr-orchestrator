// Generated from setup/hooks/impl/workspace-guard.mjs — do not edit by hand.
// Hook "workspace-guard" (event: pre-tool, tool `shell`): a deliberately small git guard.
//
// It blocks exactly two things, and nothing else (a worktree or branch convention is personal;
// add your own rules here):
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
//     HEAD is on main/master. Unknown (undefined) means such a command is not blocked.
//     `git checkout|switch <branch>` earlier in the same command line updates the assumed branch.
//   - returns `{ block: false }` or `{ block: true, message }`.
// `main()` supplies `currentBranch` by running `git rev-parse` and is FAIL-CLOSED: a crash
// exits 2. An unreadable payload carries no command, so it is let through.
//
// Parsing is shell-aware but not a shell: quotes are honoured, commands are split on
// `&&  ||  ;  |  &`, newlines and parentheses, and `sh|bash|zsh|dash -c '<cmd>'` is inspected
// recursively. Variables and command substitutions are not expanded.

import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROTECTED = new Set(['main', 'master']);
const WRAPPERS = new Set(['env', 'command', 'sudo', 'nohup', 'time', 'exec', 'nice', 'ionice']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const SEPARATORS = new Set(['&', '|', ';', '\n', '(', ')']);

/** Split a command line into simple commands (arrays of words), honouring quotes. */
function tokenize(cmd) {
  const segments = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = () => { if (word !== null) words.push(word); word = null; };
  const endSegment = () => { endWord(); if (words.length) segments.push(words); words = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < cmd.length) word += cmd[++i];
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (c === '\\' && i + 1 < cmd.length) { word = (word ?? '') + cmd[++i]; }
    else if (SEPARATORS.has(c)) endSegment();
    else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  endSegment();
  return segments;
}

function refspecTarget(spec) {
  const dst = spec.slice(spec.lastIndexOf(':') + 1).replace(/^\+/, '');
  return dst.replace(/^refs\/heads\//, '');
}

function inspect(cmd, state, opts, depth) {
  const branchOf = (dir) => (typeof opts.currentBranch === 'function' ? opts.currentBranch(dir) : opts.currentBranch);
  for (const words of tokenize(cmd)) {
    // Skip leading VAR=value words and wrappers (with their options and numeric values).
    let i = 0;
    let wrapped = false;
    while (i < words.length) {
      const w = words[i];
      if (WRAPPERS.has(basename(w))) wrapped = true;
      else if (!(/^\w+=/.test(w) || (wrapped && (w.startsWith('-') || /^\d+$/.test(w))))) break;
      i++;
    }
    const prog = basename(words[i] ?? '');
    if (prog === 'cd' && words[i + 1]) { state.dir = resolve(state.dir, words[i + 1]); continue; }
    if (SHELLS.has(prog) && depth < 3) {
      const c = words.indexOf('-c', i);
      if (c !== -1 && words[c + 1]) { const v = inspect(words[c + 1], state, opts, depth + 1); if (v) return v; }
      continue;
    }
    if (prog !== 'git') continue;
    let dir = state.dir;
    let j = i + 1;
    while (j < words.length && words[j].startsWith('-')) {
      if (words[j] === '-C' && words[j + 1]) dir = resolve(dir, words[j + 1]);
      j += GIT_OPTS_WITH_VALUE.has(words[j]) ? 2 : 1;
    }
    const sub = words[j];
    const args = words.slice(j + 1);
    const positional = args.filter((a) => !a.startsWith('-'));
    if (sub === 'checkout' || sub === 'switch') {
      const k = args.findIndex((a) => /^-[bBcC]$/.test(a));
      const target = k !== -1 ? args[k + 1] : positional[0];
      if (target) state.branch = target;
    } else if (sub === 'push') {
      const forced = args.some((a) => a === '-f' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || /^--force(-with-lease|-if-includes)?(=|$)/.test(a)) || positional.slice(1).some((a) => a.startsWith('+'));
      if (forced) return 'git push --force is blocked (also --force-with-lease and "+" refspecs)';
      const refspecs = positional.slice(1);
      const branch = state.branch ?? branchOf(dir);
      const target = (s) => { const t = refspecTarget(s); return t === 'HEAD' ? branch : t; };
      const direct = refspecs.length ? refspecs.some((s) => PROTECTED.has(target(s))) : PROTECTED.has(branch);
      if (direct) return 'git push directly to main or master is blocked';
    } else if (sub === 'commit') {
      if (PROTECTED.has(state.branch ?? branchOf(dir))) return 'git commit directly on main or master is blocked';
    }
  }
  return null;
}

export function evaluate(payload, opts = {}) {
  const command = payload?.tool_input?.command;
  if (typeof command !== 'string' || !command) return { block: false };
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name.toLowerCase() : null;
  if (tool !== null && tool !== 'bash' && tool !== 'shell') return { block: false };
  const reason = inspect(command, { dir: payload.cwd || process.cwd(), branch: undefined }, opts, 0);
  if (!reason) return { block: false };
  return {
    block: true,
    message:
      `WORKSPACE GUARD: ${reason}.\n` +
      'Work on a feature branch and push that branch; a history rewrite or a change of main is ' +
      'for the user to do (or to allow explicitly). Command: ' + command + '\n',
  };
}

function gitBranch(dir) {
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    }).trim();
    return out && out !== 'HEAD' ? out : undefined;
  } catch {
    return undefined;
  }
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export async function main() {
  try {
    const verdict = evaluate(await readStdinJson(), { currentBranch: gitBranch });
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
