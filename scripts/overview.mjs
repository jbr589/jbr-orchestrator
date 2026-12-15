#!/usr/bin/env node
// overview: one page for the orchestrator to read before it acts, and the check of the context of its own conversation.
// Zero dependency, Node only.
//
//   node scripts/overview.mjs [--json] [--threshold <tokens>] [--base <branch>]
//
// What the page holds
//   the address of the orchestrator and the size of its context (`handover due` above the threshold, 200000 by default),
//   the sessions (the registry joined with the list of the harness), the linked worktrees of the repository of the working
//   folder, the plans of `docs/plans` on `origin/<base>` (`main` by default), and the sessions to close (their last
//   verdict in the journal is `closable`).
//
// It only reads: the registry, the list of the harness, git (no fetch: `origin/<base>` is what the last fetch left), the
// transcript of the orchestrator. It writes nothing. A problem (a bad line of the journal, a list of the harness that
// cannot be read, a plan outside its vocabularies, no repository, no `origin/<base>`) is a `warning: ...` line on stderr:
// it never changes the exit code and never stops the page.
//
// The registry is MAGCC_SESSIONS_DIR, else ~/.magcc/sessions. The list of the harness comes from the adapter of the
// harness; MAGCC_SESSIONS_HARNESS_BIN replaces its binary.
// Exit codes: 0 done, 2 usage error (`overview: <message>` on stderr, nothing on stdout).

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { adapterFor } from './lib/harness/index.mjs';
import { readContext } from './lib/harness/claude-code-transcript.mjs';
import { buildReport, parsePlan, renderOverview } from './lib/overview-core.mjs';
import { journalPath, parseJournal, parseWorktreesPorcelain, snapshot } from './lib/sessions-core.mjs';

const DEFAULT_HARNESS = 'claude-code';
const DEFAULT_THRESHOLD = 200_000;
const BASE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const PLAN_FILE_RE = /^docs\/plans\/(plan-[^/]*)\.md$/;
const CONTROL_G = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]', 'g');

class Usage extends Error {}

// ---------------------------------------------------------------------------------------------
// Environment: read here and nowhere else.

function readEnvironment() {
  const { env } = process;
  const { MAGCC_SESSIONS_DIR: dir, MAGCC_SESSIONS_HARNESS_BIN: harnessBin } = env;
  return { dir: dir || join(homedir(), '.magcc', 'sessions'), harnessBin: harnessBin || null, home: homedir() };
}

// ---------------------------------------------------------------------------------------------
// Output

const shown = (text) => String(text).replace(CONTROL_G, '?');
const warn = (message) => process.stderr.write(`warning: ${shown(message)}\n`);
const warnLine = (line) => process.stderr.write(`${shown(line)}\n`);

// ---------------------------------------------------------------------------------------------
// Sub-processes: ONE call point, an argv array, never a shell.

function execute(argv, { cwd } = {}) {
  const { env: inherited } = process;
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...inherited, GIT_TERMINAL_PROMPT: '0' },
  });
  return { code: r.status ?? -1, out: r.stdout ?? '' };
}

const git = (repo, args) => execute(['git', '-C', repo, ...args]);

// ---------------------------------------------------------------------------------------------
// The sources

function readJournal(dir) {
  let text = '';
  try {
    text = readFileSync(journalPath(dir), 'utf8');
  } catch {
    // No journal yet: nothing was recorded.
  }
  const { entries, warnings } = parseJournal(text);
  for (const line of warnings) warnLine(line);
  return entries;
}

/** The sessions the harness lists, or `[]` with a warning when its list cannot be read. */
function readLive(adapter, harnessBin) {
  const argv = adapter.listArgv();
  const words = harnessBin ? [harnessBin, ...argv.slice(1)] : argv;
  const r = execute(words);
  if (r.code !== 0) {
    warn(`the session list of the harness cannot be read (exit ${r.code})`);
    return [];
  }
  let data;
  try {
    data = JSON.parse(r.out);
  } catch {
    data = null;
  }
  if (!Array.isArray(data)) {
    warn('the session list of the harness is not a list');
    return [];
  }
  const { sessions, warnings } = adapter.parseSessions(r.out);
  for (const line of warnings) warnLine(line);
  return sessions;
}

/** The linked worktrees of the repository of `cwd` (the main one is not listed), sorted by path. */
function readWorktrees(cwd, base, hasBase) {
  const listed = git(cwd, ['worktree', 'list', '--porcelain']);
  if (listed.code !== 0) return [];
  const trees = [];
  for (const tree of parseWorktreesPorcelain(listed.out).slice(1)) {
    const { path, branch } = tree;
    const status = git(path, ['status', '--porcelain']);
    if (status.code !== 0) {
      warn(`worktree ${path} cannot be read, left out`);
      continue;
    }
    let ahead = null;
    if (hasBase) {
      const counted = git(path, ['rev-list', '--count', `origin/${base}..HEAD`]);
      const n = Number.parseInt(counted.out.trim(), 10);
      if (counted.code === 0 && Number.isSafeInteger(n)) ahead = n;
    }
    trees.push({ path, branch, dirty: status.out.trim() !== '', ahead });
  }
  return trees.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The plans (human views) directly in `docs/plans` on `origin/<base>`, sorted by id. */
function readPlans(cwd, base) {
  const listed = git(cwd, ['ls-tree', '-z', '--name-only', `origin/${base}`, '--', 'docs/plans/']);
  if (listed.code !== 0) return [];
  const found = [];
  for (const file of listed.out.split('\0')) {
    const match = PLAN_FILE_RE.exec(file);
    if (match && !match[1].endsWith('.agent')) found.push({ file, id: match[1] });
  }
  found.sort(({ id: first }, { id: second }) => (first < second ? -1 : first > second ? 1 : 0));
  const plans = [];
  for (const { file, id } of found) {
    const shownText = git(cwd, ['show', `origin/${base}:${file}`]);
    if (shownText.code !== 0) {
      warn(`plan ${id} cannot be read on origin/${base}, left out`);
      continue;
    }
    const { plan, warnings } = parsePlan(shownText.out, id);
    for (const line of warnings) warnLine(line);
    plans.push(plan);
  }
  return plans;
}

// ---------------------------------------------------------------------------------------------

function readOptions(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { json: { type: 'boolean' }, threshold: { type: 'string' }, base: { type: 'string' } },
    });
  } catch (error) {
    throw new Usage(error instanceof Error ? error.message : 'bad arguments');
  }
  const { values, positionals } = parsed;
  if (positionals.length > 0) throw new Usage(`unexpected argument "${positionals[0]}"`);
  let threshold = DEFAULT_THRESHOLD;
  if (values['threshold'] !== undefined) {
    const text = values['threshold'];
    threshold = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(threshold)) throw new Usage('--threshold needs a whole number of tokens, 0 or more');
  }
  const base = values['base'] ?? 'main';
  if (!BASE_RE.test(base) || base.includes('..')) throw new Usage('--base needs a branch name');
  return { json: values['json'] === true, threshold, base };
}

function run(argv) {
  const { json, threshold, base } = readOptions(argv);
  const { dir, harnessBin, home } = readEnvironment();
  const cwd = process.cwd();

  const entries = readJournal(dir);
  const adapter = adapterFor(DEFAULT_HARNESS);
  const live = adapter ? readLive(adapter, harnessBin) : [];
  const snap = snapshot(entries, [], live, { now: new Date() });
  const address = snap['orchestrator'];
  const contextTokens = address && typeof address['sessionId'] === 'string'
    ? readContext({ home, sessionId: address['sessionId'], warn: warnLine })
    : null;

  let worktrees = [];
  let plans = [];
  if (git(cwd, ['rev-parse', '--git-dir']).code !== 0) {
    warn('the working folder is not in a git repository: no worktree and no plan');
  } else {
    const hasBase = git(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`]).code === 0;
    if (!hasBase) warn(`origin/${base} does not exist here: no plan, and no count of commits ahead`);
    worktrees = readWorktrees(cwd, base, hasBase);
    if (hasBase) plans = readPlans(cwd, base);
  }

  const report = buildReport({ now: new Date(), base, threshold, entries, snap, contextTokens, worktrees, plans });
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : `${renderOverview(report)}\n`);
  return 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof Usage)) throw error;
  process.stderr.write(`overview: ${shown(error.message)}\n`);
  process.exitCode = 2;
}
