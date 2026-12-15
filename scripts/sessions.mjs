// sessions.mjs: the command line of the session tooling. It launches sessions in the background, keeps
// a journal of them, reports their state and closes them behind guards that fail closed. One command, `close-and-clean`,
// also removes the worktree and the local branch of a session that it closes.
//
//   node scripts/sessions.mjs launch --name N --plan P --worktree W --tier fast|standard|deep --prompt-file F
//                                    [--add-dir D]... [--permission-mode M] [--harness H] [--confirm] [--json]
//   node scripts/sessions.mjs list [--json] [--harness H]
//   node scripts/sessions.mjs orchestrator [--json]  |  orchestrator --set --name N
//   node scripts/sessions.mjs verdict --name N --closable | --remaining
//   node scripts/sessions.mjs status [--json]
//   node scripts/sessions.mjs close <name> [--session-id S] [--check] [--json] [--base B] [--forge gh|glab|none]
//   node scripts/sessions.mjs close-and-clean <name> [--session-id S] [--confirm] [--json] [--base B] [--forge gh|glab|none]
//
// Every command takes --dir <folder>: the folder of the registry is --dir, else MAGCC_SESSIONS_DIR, else
// ~/.magcc/sessions. Exit codes: 0 done, 1 refused or failed, 2 usage error.
//
// What each command writes. In the registry, the only file the tool ever writes is `journal.jsonl` in that
// folder (append only, one JSON line per event). The `<sessionId>.json` entries belong to the hooks: they are
// read here, never written. The one command that changes anything else is `close-and-clean --confirm`: it
// removes the linked worktree of the session and its local branch (see below); every other command deletes
// nothing, and no command ever deletes a branch of the remote.
//   launch    without --confirm it prints the command and writes nothing; with --confirm it starts the
//             session in the background and appends a `launched` line
//   orchestrator --set   appends an `orchestrator` line (the address that sessions report to); without
//             --set it only reads that address
//   verdict   appends a `verdict` line
//   status    prints the state of every session and appends a `state` line for each launched session
//             whose state changed since the last line that recorded it
//   close     asks the guard; with --check it only answers and writes nothing; otherwise a refusal
//             appends a `close-refused` line, and an accepted close stops the session (the conversation
//             is kept, the worktree and the branches stay) and appends a `closed` line
//   close-and-clean   a guard of its own (it asks for no verdict and no `done` plan, and lets an idle session
//             through). It runs `git fetch origin` first, with or without --confirm: the one thing it writes
//             without --confirm, remote refs. Without --confirm it then says what it would do and writes nothing
//             more. With --confirm, once the guard is green, in this order and never in parallel: it stops the
//             session when it occupies the worktree (working, blocked, idle, done or failed) and reads the list of the harness again for at most 15 seconds (still
//             alive, or the list unreadable: `stop-failed`, nothing is cleaned); appends a `closed` line;
//             removes the worktree (`git worktree remove`, never --force); deletes the local branch
//             (`git branch -d`, never -D); appends a `cleaned` line. The branch of the remote is never touched. A
//             gesture that fails ends the cleaning (`partial-cleanup`, exit 1). With --forge none (the default
//             for a local remote) no forge is asked: `change-open` and `change-not-merged` are not judged, and
//             the tip of the branch must be in origin/<base> (a squash merge is not recognised)
//   list      reads the entries and the journal; it writes nothing and starts no process but the
//             read-only listing of the harness (none at all with --harness none)
//
// What a session shows as in `list` (`display`):
//   ended    the entry says it ended
//   alive    the entry is open, a process answers, and it started at most 24 hours ago
//   unknown  anything else (open but nothing answers, too old, unreadable start time, status
//            outside open|ended). The age limit guards against a recycled pid.
// The process that answers is, first, the one the harness reports for the same `sessionId` (the entry and
// the harness are joined by session id, never by pid); when the harness cannot be asked, or does not list
// the session, it is the pid recorded in the entry. Reading the harness never prints a warning: a user
// without a harness gets the pid of the entry, in silence.
//
// Problems go to stderr as "warning: ..." lines and never change the exit code of `list`.
//
// Test overrides: MAGCC_SESSIONS_HARNESS_BIN replaces the binary of the harness and MAGCC_SESSIONS_SETTINGS
// the settings files that give the reference permission mode. With one of them set, `launch --confirm`,
// `close` (without --check) and `close-and-clean --confirm` refuse to act unless MAGCC_SESSIONS_TEST=1 is also set;
// the other commands read. With MAGCC_SESSIONS_TEST=1, three more overrides are honoured by `close-and-clean`:
// MAGCC_SESSIONS_TEST_STOP_WAIT_MS (the wait for a stopped session, in milliseconds), MAGCC_SESSIONS_TEST_PROC_DIR
// (a folder that stands for /proc) and MAGCC_SESSIONS_TEST_SELF_PID (the process that starts the chain of parents).

import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { readSession } from './lib/harness/claude-code-transcript.mjs';
import { adapterFor } from './lib/harness/index.mjs';
import {
  PROMPT_MAX, STOP_WAIT_MS, addDirGuard, cleanGuard, closeBranches, closeCandidates, closeGuard, collectCommands, discoveryCommands,
  factsFromCollect, forgeFromRemote, hasProcessAncestor, isIntegrated, journalEvent, journalPath, judgeChanges, lastActiveStateTs, lastVerdict,
  latestTimestamp, orchestratorAddress, parentPid, parseJournal, parseWorktreesPorcelain, permissionGuard, promptSuffix, readPolicy,
  reasonAdvice, serializeLine, snapshot, stateChanges, validBranchName, validatePrompt,
} from './lib/sessions-core.mjs';
import { parsePrices, taskCost } from './lib/task-cost-core.mjs';

const STALE_MS = 24 * 60 * 60 * 1000;
const STATUSES = ['open', 'ended'];
const ARTIFACT_TYPES = ['idea', 'plan', 'mr', 'worktree', 'branch'];
const LAUNCH_TIERS = ['fast', 'standard', 'deep'];
const FORGES = ['gh', 'glab', 'none'];
const DEFAULT_HARNESS = 'claude-code';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));

const USAGE = `usage: node scripts/sessions.mjs <command> [options]

  launch --name N --plan P --worktree W --tier fast|standard|deep --prompt-file F
         [--add-dir D]... [--permission-mode M] [--harness H] [--confirm] [--json]
  list [--json] [--harness H]
  orchestrator [--json]  |  orchestrator --set --name N
  verdict --name N --closable | --remaining
  status [--json]
  close <name> [--session-id S] [--check] [--json] [--base B] [--forge gh|glab|none]
  close-and-clean <name> [--session-id S] [--confirm] [--json] [--base B] [--forge gh|glab|none]

Every command takes --dir <folder> (else MAGCC_SESSIONS_DIR, else ~/.magcc/sessions).
`;

// ---------------------------------------------------------------------------------------------
// Environment: read here and nowhere else.

function readEnvironment() {
  const { env, pid: ownPid } = process;
  const {
    MAGCC_SESSIONS_DIR: dir,
    MAGCC_SESSIONS_HARNESS_BIN: harnessBin,
    MAGCC_SESSIONS_SETTINGS: settings,
    MAGCC_SESSIONS_TEST: testFlag,
    MAGCC_SESSIONS_TEST_STOP_WAIT_MS: stopWait,
    MAGCC_SESSIONS_TEST_PROC_DIR: procDir,
    MAGCC_SESSIONS_TEST_SELF_PID: selfPid,
  } = env;
  const testMode = testFlag === '1';
  // The three overrides of `close-and-clean` count in test mode only.
  const waitMs = Number(stopWait);
  const fakeSelf = Number(selfPid);
  return {
    dir: dir || join(homedir(), '.magcc', 'sessions'),
    harnessBin: harnessBin || null,
    settings: settings || null,
    testMode,
    stopWaitMs: testMode && stopWait !== undefined && Number.isInteger(waitMs) && waitMs >= 0 ? waitMs : STOP_WAIT_MS,
    procDir: testMode && procDir ? procDir : '/proc',
    selfPid: testMode && selfPid !== undefined && Number.isInteger(fakeSelf) && fakeSelf > 0 ? fakeSelf : ownPid,
  };
}

// ---------------------------------------------------------------------------------------------
// Output. Everything printed on stdout goes through `out` in ONE write, so that a reader that closes
// the pipe early (`| head`) is told once and never gets a stack trace.

let stdoutClosed = false;
const DISPLAY_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Escape interpolated values, leaving line breaks from the template itself intact. */
function display(parts, ...values) {
  return String.raw({ raw: parts }, ...values.map((value) => String(value).replace(DISPLAY_CONTROL, '?')));
}

function out(text) {
  if (!stdoutClosed) process.stdout.write(text);
}

function err(text) {
  process.stderr.write(text.replace(DISPLAY_CONTROL, (char) => char === '\n' ? char : '?'));
}

function warn(message) {
  err(display`warning: ${message}\n`);
}

function onStdoutError(error) {
  const code = error && typeof error === 'object' ? error['code'] : undefined;
  if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END') {
    stdoutClosed = true;
    process.exitCode = 0;
    return;
  }
  throw error;
}

function printJson(value) {
  out(`${JSON.stringify(value, null, 2)}\n`);
}

class Usage extends Error {}

class Refusal extends Error {
  constructor(code, message) {
    super(message);
    this.refusal = code;
  }
}

/** Quoting of one argument for a shell: raw when safe, '...' otherwise, $'...' when it has a control character. */
function quote(text) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  if (!/[\u0000-\u001f\u007f]/.test(text)) return `'${text.replace(/'/g, `'\\''`)}'`;
  const body = text.replace(/[\\']/g, (c) => `\\${c}`).replace(/[\u0000-\u001f\u007f]/g, (c) => {
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (c === '\t') return '\\t';
    return `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
  return `$'${body}'`;
}

// ---------------------------------------------------------------------------------------------
// Sub-processes: ONE call point, an argv array, never a shell.

/** The command with the binary of the harness replaced by the test override, when there is one. */
function harnessArgv(ctx, argv) {
  return ctx.harnessBin ? [ctx.harnessBin, ...argv.slice(1)] : argv;
}

function execute(ctx, argv, { cwd, timeoutMs = 60_000, harness = false } = {}) {
  const words = harness ? harnessArgv(ctx, argv) : argv;
  const { env: inherited } = process;
  const r = spawnSync(words[0], words.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...inherited, GIT_TERMINAL_PROMPT: '0' },
  });
  const failure = r['error'];
  return { code: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? (failure ? String(failure['message']) : '') };
}

const git = (ctx, args) => execute(ctx, ['git', ...args]);

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---------------------------------------------------------------------------------------------
// `list`: the entries written by the hooks

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * What an entry shows as: 'ended', 'alive' or 'unknown'. `alive` (only `true` counts) is the answer of the
 * process probe and `now` the clock in epoch milliseconds, both injected. A status outside open|ended gives
 * 'unknown' and a warning. Never throws.
 */
export function deriveDisplay(entry, { alive, now = new Date().getTime() } = {}) {
  try {
    const status = entry && typeof entry === 'object' ? entry['status'] : undefined;
    if (!STATUSES.includes(status)) {
      const id = entry && typeof entry === 'object' && typeof entry['sessionId'] === 'string' ? ` of session ${entry['sessionId']}` : '';
      warn(`status ${JSON.stringify(status) ?? 'undefined'}${id} is not open or ended, shown as unknown`);
      return 'unknown';
    }
    if (status === 'ended') return 'ended';
    if (alive !== true) return 'unknown';
    const startedAt = entry['startedAt'];
    if (typeof startedAt !== 'string') return 'unknown';
    const started = Date.parse(startedAt);
    if (!Number.isFinite(started)) return 'unknown';
    return now - started > STALE_MS ? 'unknown' : 'alive';
  } catch {
    return 'unknown';
  }
}

/** The valid artifacts of an entry; the others are discarded, one warning each. */
function cleanArtifacts(raw, sessionId) {
  if (!Array.isArray(raw)) return [];
  const kept = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      warn(`session ${sessionId}: an artifact is not an object, discarded`);
      continue;
    }
    const { type, ref, at } = item;
    if (typeof type !== 'string' || !ARTIFACT_TYPES.includes(type)) {
      warn(`session ${sessionId}: artifact type "${type}" is outside the vocabulary, discarded`);
    } else if (typeof ref !== 'string' || ref === '') {
      warn(`session ${sessionId}: artifact "${type}" has no usable ref, discarded`);
    } else if (typeof at !== 'string') {
      warn(`session ${sessionId}: artifact "${type}" has no usable time, discarded`);
    } else {
      kept.push({ type, ref, at });
    }
  }
  return kept;
}

const textOrNull = (value) => (typeof value === 'string' ? value : null);

/**
 * The pids that can vouch for an entry, in order: the one the harness reports for the SAME session id (when
 * the harness was asked and lists it), then the one recorded in the entry.
 */
function candidatePids(sessionId, entryPid, liveSessions) {
  const listed = Array.isArray(liveSessions) ? liveSessions.find((session) => session['sessionId'] === sessionId) : undefined;
  return [listed ? listed['pid'] : null, entryPid];
}

function describeEntry(entry, { now, isAlive, liveSessions }) {
  const { sessionId, status, pid, cwd, startedAt, endedAt, artifacts } = entry;
  const knownPid = Number.isInteger(pid) ? pid : null;
  const alive = status === 'open'
    && candidatePids(sessionId, knownPid, liveSessions).some((candidate) => Number.isInteger(candidate) && candidate > 0 && isAlive(candidate) === true);
  return {
    sessionId,
    status: status ?? null,
    display: deriveDisplay(entry, { alive, now }),
    pid: knownPid,
    cwd: textOrNull(cwd),
    startedAt: textOrNull(startedAt),
    endedAt: textOrNull(endedAt),
    artifacts: cleanArtifacts(artifacts, sessionId),
  };
}

/** Alive first, then newest start first (an unreadable start last), then by session id. */
function compareSessions(a, b) {
  const aliveA = a.display === 'alive';
  const aliveB = b.display === 'alive';
  if (aliveA !== aliveB) return aliveA ? -1 : 1;
  const timeA = Date.parse(a.startedAt);
  const timeB = Date.parse(b.startedAt);
  const okA = Number.isFinite(timeA);
  const okB = Number.isFinite(timeB);
  if (okA && okB && timeA !== timeB) return timeB - timeA;
  if (okA !== okB) return okA ? -1 : 1;
  if (a.sessionId < b.sessionId) return -1;
  return a.sessionId > b.sessionId ? 1 : 0;
}

/**
 * Reads the folder and returns `{ dir, sessions }`; a missing folder gives no session. `liveSessions` is what
 * the harness reports (`[{ sessionId, pid, ... }]`), or `null` when it was not asked or could not be read.
 */
export function listSessions({
  dir = readEnvironment().dir,
  now = new Date().getTime(),
  isAlive = probePid,
  liveSessions = null,
} = {}) {
  let names;
  try {
    names = readdirSync(dir).filter((file) => file.endsWith('.json')).sort();
  } catch {
    return { dir, sessions: [] };
  }
  const sessions = [];
  for (const file of names) {
    let entry;
    try {
      entry = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch {
      warn(`${file} is not readable JSON, ignored`);
      continue;
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      warn(`${file} is not a JSON object, ignored`);
      continue;
    }
    if (typeof entry['sessionId'] !== 'string' || entry['sessionId'] === '') {
      warn(`${file} has no sessionId, ignored`);
      continue;
    }
    sessions.push(describeEntry(entry, { now, isAlive, liveSessions }));
  }
  sessions.sort(compareSessions);
  return { dir, sessions };
}

function formatLine(session) {
  const count = session.artifacts.length;
  const suffix = count > 0 ? ` [${count} artifacts]` : '';
  return display`${session.display} ${session.sessionId} ${session.cwd ?? '-'}${suffix}`;
}

// ---------------------------------------------------------------------------------------------
// The journal and the harness

function readJournal(ctx) {
  let text = '';
  try {
    text = readFileSync(journalPath(ctx.dir), 'utf8');
  } catch {
    // No journal yet: nothing was recorded.
  }
  const { entries, warnings } = parseJournal(text);
  for (const line of warnings) err(display`${line}\n`);
  return entries;
}

/** The `<sessionId>.json` entries of the hooks: read only, and only `.json` files (never the journal). */
function readHookEntries(ctx) {
  let files = [];
  try {
    files = readdirSync(ctx.dir).filter((file) => file.endsWith('.json'));
  } catch {
    return [];
  }
  const entries = [];
  for (const file of files) {
    try {
      const entry = JSON.parse(readFileSync(join(ctx.dir, file), 'utf8'));
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) entries.push(entry);
    } catch {
      // An unreadable entry is ignored.
    }
  }
  return entries;
}

/** Appends ONE line to the journal, the only file the tool writes. Returns the line, or `null` when it was dropped. */
function appendEvent(ctx, fields) {
  const { line, warnings } = journalEvent(fields, { now: new Date() });
  for (const text of warnings) err(display`${text}\n`);
  if (!line) return null;
  mkdirSync(ctx.dir, { recursive: true, mode: 0o700 });
  appendFileSync(journalPath(ctx.dir), serializeLine(line), { encoding: 'utf8', mode: 0o600 });
  return line;
}

/**
 * What the harness lists: `{ readable, sessions }`. Without an adapter, or when the answer is not a JSON list,
 * it is unreadable (and nothing is then recorded from it). `quiet` keeps the warnings back (`list`).
 */
function readLive(ctx, adapter, { quiet = false } = {}) {
  const unreadable = { readable: false, sessions: [] };
  if (!adapter) return unreadable;
  const r = execute(ctx, adapter.listArgv(), { harness: true, timeoutMs: 30_000 });
  if (r.code !== 0) {
    if (!quiet) warn(`the session list of the harness cannot be read (exit ${r.code})`);
    return unreadable;
  }
  let data;
  try {
    data = JSON.parse(r.out);
  } catch {
    data = null;
  }
  if (!Array.isArray(data)) {
    if (!quiet) warn('the session list of the harness is not a list');
    return unreadable;
  }
  const { sessions, warnings } = adapter.parseSessions(r.out);
  if (!quiet) for (const line of warnings) err(display`${line}\n`);
  return { readable: true, sessions };
}

/** The snapshot of the journal, the hook entries and the live sessions; the state changes are recorded on demand. */
function photograph(ctx, adapter, { record }) {
  const entries = readJournal(ctx);
  const live = readLive(ctx, adapter);
  const hookEntries = readHookEntries(ctx);
  const snap = snapshot(entries, hookEntries, live.sessions, { now: new Date() });
  if (live.readable && record) {
    for (const change of stateChanges(entries, snap)) appendEvent(ctx, { event: 'state', ...change });
  }
  return { snap, entries, live, hookEntries };
}

function adapterOf(values) {
  const { harness } = values;
  return adapterFor(harness ?? DEFAULT_HARNESS);
}

/** An adapter is required by the commands that act on the harness: a harness without one is refused. */
function requireAdapter(values) {
  const adapter = adapterOf(values);
  if (adapter) return adapter;
  const { harness } = values;
  throw new Refusal('no-adapter', `there is no adapter for the harness "${harness}": only "${DEFAULT_HARNESS}" can be launched or closed`);
}

// ---------------------------------------------------------------------------------------------
// launch

const inside = (child, base) => {
  const rel = relative(base, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const realOrRaw = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** A linked worktree of a git repository, given as an absolute path: `{ worktree, repo }`, or a refusal. */
function resolveWorktree(ctx, value) {
  const refuse = (message) => new Refusal('invalid-worktree', message);
  if (!isAbsolute(value)) throw refuse('--worktree must be an absolute path');
  let real;
  try {
    real = realpathSync(value);
    if (!statSync(real).isDirectory()) throw new Error('not a folder');
  } catch {
    throw refuse(`--worktree is not an existing folder (${value})`);
  }
  const probe = git(ctx, ['-C', real, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir', '--show-toplevel']);
  const [commonDir, gitDir, topLevel] = probe.out.split('\n').map((line) => line.trim());
  if (probe.code !== 0 || !commonDir || !gitDir || !topLevel) throw refuse(`--worktree is not a git worktree (${value})`);
  if (realOrRaw(topLevel) !== real) throw refuse('--worktree must be the top folder of a worktree');
  if (realOrRaw(gitDir) === realOrRaw(commonDir)) throw refuse('--worktree is the main worktree of its repository: a session works in a linked worktree');
  if (basename(commonDir) !== '.git') throw refuse('the repository of --worktree has no main worktree');
  return { worktree: real, repo: realOrRaw(dirname(commonDir)) };
}

/** The `permissions.defaultMode` of the CALLER (the settings of the tool, never those of the target worktree), or `null`. */
function referenceMode(ctx, adapter) {
  const files = ctx.settings ? ctx.settings.split(delimiter).filter(Boolean) : adapter.permissionFiles(TOOL_ROOT);
  let mode = null;
  for (const file of files) {
    try {
      const found = JSON.parse(readFileSync(file, 'utf8'))?.permissions?.defaultMode;
      if (typeof found === 'string' && found !== '') mode = found;
    } catch {
      // Absent or unreadable: without effect.
    }
  }
  return mode;
}

/** The worktrees of the repository, as real paths (a worktree gone from the disk is left out). */
function repoWorktrees(ctx, repo) {
  const listed = execute(ctx, discoveryCommands({ repo }).find((command) => command['key'] === 'worktrees')['argv']);
  if (listed.code !== 0) return null;
  const found = [];
  for (const { path, branch } of parseWorktreesPorcelain(listed.out)) {
    try {
      found.push({ path: realpathSync(path), branch });
    } catch {
      // Gone from the disk: nothing to look at.
    }
  }
  return found;
}

function checkAddDirs(ctx, requested, repo) {
  if (requested.length === 0) return [];
  const dirs = [];
  const missing = [];
  for (const dir of requested) {
    if (!isAbsolute(dir)) {
      dirs.push(dir);
      continue;
    }
    try {
      dirs.push(realpathSync(dir));
    } catch {
      missing.push(`add-dir ${JSON.stringify(dir)}: folder not found`);
    }
  }
  if (missing.length > 0) throw new Refusal('add-dir-refused', missing.join('; '));
  const worktrees = repoWorktrees(ctx, repo);
  const guard = addDirGuard(dirs, worktrees === null ? [] : Array.from(worktrees, (item) => item['path']));
  if (!guard.ok) throw new Refusal('add-dir-refused', guard.refusals.join('; '));
  return guard.dirs;
}

function resolveModel(adapter, tier) {
  if (!LAUNCH_TIERS.includes(tier)) throw new Refusal('invalid-tier', `tier ${JSON.stringify(tier)} is not one of ${LAUNCH_TIERS.join('|')}`);
  let text = null;
  try {
    text = readFileSync(join(TOOL_ROOT, 'setup', 'model-policy.toml'), 'utf8');
  } catch {
    // Reported by readPolicy.
  }
  const policy = readPolicy(text, { provider: adapter.provider, tier });
  for (const line of policy.warnings) err(display`${line}\n`);
  if (!policy.ok) throw new Refusal('model-unresolved', policy.reason);
  return { model: policy.model, effort: policy.effort };
}

function cmdLaunch(ctx, values) {
  const {
    name, plan, worktree: worktreeArg, tier, 'prompt-file': promptFile, 'add-dir': addDirsArg, 'permission-mode': modeArg, confirm, json,
  } = values;
  const missing = ['name', 'plan', 'worktree', 'tier', 'prompt-file'].filter((key) => !values[key]);
  if (missing.length > 0) throw new Usage(`launch: missing option(s): ${Array.from(missing, (key) => `--${key}`).join(', ')}`);
  if (!NAME_RE.test(name)) throw new Refusal('invalid-name', `a name is 1 to 64 characters of letters, digits, dot, dash and underscore, starting with a letter or a digit (${NAME_RE})`);
  const adapter = requireAdapter(values);

  const { worktree, repo } = resolveWorktree(ctx, worktreeArg);

  let planReal;
  try {
    planReal = realpathSync(isAbsolute(plan) ? plan : resolve(worktree, plan));
  } catch {
    planReal = null;
  }
  if (planReal === null || !planReal.endsWith('.agent.md') || !inside(planReal, worktree) || !statSync(planReal).isFile()) {
    throw new Refusal('invalid-plan', `--plan must be an existing .agent.md file inside the worktree (${plan})`);
  }

  let text;
  try {
    text = readFileSync(resolve(promptFile), 'utf8');
  } catch {
    throw new Refusal('prompt-unreadable', `--prompt-file cannot be read (${promptFile})`);
  }
  if (text.trim() === '') throw new Refusal('prompt-empty', '--prompt-file is empty');
  const prompt = `${text.trimEnd()}${promptSuffix({ toolPath: TOOL_ROOT, name })}`;
  const promptCheck = validatePrompt(prompt);
  if (!promptCheck.ok) {
    throw new Refusal(promptCheck.reason, promptCheck.reason === 'prompt-invalid'
      ? '--prompt-file has a NUL byte'
      : `the final prompt (text plus instructions) is over the limit of one argument (${PROMPT_MAX} bytes)`);
  }

  const addDirs = checkAddDirs(ctx, addDirsArg ?? [], repo);
  const mode = permissionGuard(modeArg, referenceMode(ctx, adapter));
  if (!mode.ok) throw new Refusal('permission-refused', mode.reason);
  const { model, effort } = resolveModel(adapter, tier);

  let argv;
  try {
    argv = adapter.launchArgv({ name, model, effort, permissionMode: mode.mode, addDirs, prompt });
  } catch (error) {
    throw new Refusal('invalid-launch', String(error['message']));
  }
  const command = `cd ${quote(worktree)} && ${Array.from(harnessArgv(ctx, argv), quote).join(' ')}`;
  const summary = { name, plan: planReal, worktree, tier, model, effort, permissionMode: mode.mode, addDirs };

  if (confirm && ctx.overrideActive && !ctx.testMode) {
    err('Refused: a test override is set (MAGCC_SESSIONS_HARNESS_BIN or MAGCC_SESSIONS_SETTINGS) and MAGCC_SESSIONS_TEST=1 is not: nothing was launched or written.\n');
    err(display`The command that was prepared, to run by hand:\n${command}\n`);
    return 1;
  }

  const entries = readJournal(ctx);
  const live = readLive(ctx, adapter);
  const known = snapshot(entries, [], live.sessions, { now: new Date() }).sessions;
  const taken = live.sessions.some((session) => session['name'] === name)
    || known.some((session) => session['name'] === name && session['state'] !== 'closed' && !session['unmanaged']);
  if (taken) throw new Refusal('name-taken', `a session named "${name}" already exists`);
  if (confirm && !live.readable) throw new Refusal('harness-unreadable', 'cannot check that the name is free (the session list of the harness is unreadable)');
  if (!orchestratorAddress(entries)) {
    if (confirm) throw new Refusal('orchestrator-not-set', 'no orchestrator address: run "orchestrator --set --name <name>" first, or the reports would have no recipient');
    warn('no orchestrator address set: run "orchestrator --set --name <name>" before --confirm');
  }

  if (!confirm) {
    if (json) printJson({ confirmed: false, ...summary, command });
    else out(display`${command}\n`);
    return 0;
  }

  const run = execute(ctx, argv, { cwd: worktree, timeoutMs: 120_000, harness: true });
  if (run.code !== 0) {
    err(display`Launch failed (exit ${run.code}): ${(run.err || run.out).trim().split('\n')[0]}\n`);
    err(display`The command stays available to run by hand:\n${command}\n`);
    return 1;
  }
  const ref = adapter.parseLaunchOutput(`${run.out}\n${run.err}`);
  let found = null;
  for (let attempt = 0; attempt < 5 && ref; attempt++) {
    found = readLive(ctx, adapter, { quiet: true }).sessions.find((session) => session['ref'] === ref) ?? null;
    if (found) break;
    sleep(800);
  }
  if (!found) warn('the session was launched but the harness does not list it yet: recorded without a session id');
  const line = appendEvent(ctx, {
    event: 'launched',
    name,
    ref: found?.['ref'] ?? ref ?? undefined,
    sessionId: found?.['sessionId'],
    pid: found?.['pid'] ?? undefined,
    plan: planReal,
    repo,
    worktree,
    state: found?.['state'] ?? 'working',
  });
  if (!line) return 1;
  const shown = found?.['ref'] ?? ref;
  if (json) printJson({ confirmed: true, ...summary, ref: shown ?? null, sessionId: found?.['sessionId'] ?? null });
  else out(display`Launched ${name} (${shown ?? 'short id unknown'}). Follow it with "status"; close it with "close ${name}".\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// orchestrator, verdict, status

function cmdOrchestrator(ctx, values) {
  const { set, name, json } = values;
  if (set) {
    if (!name) throw new Usage('orchestrator --set: --name <name> is required');
    const adapter = requireAdapter(values);
    const live = readLive(ctx, adapter);
    if (!live.readable) throw new Refusal('harness-unreadable', 'the session list of the harness is unreadable: the address is not set');
    const matches = live.sessions.filter((session) => session['name'] === name);
    if (matches.length === 0) throw new Refusal('name-not-found', `the harness lists no session named "${name}"`);
    if (matches.length > 1) throw new Refusal('name-ambiguous', `${matches.length} sessions are named "${name}": rename one first`);
    const [session] = matches;
    const line = appendEvent(ctx, {
      event: 'orchestrator', name: session['name'], ref: session['ref'], sessionId: session['sessionId'], pid: session['pid'] ?? undefined, state: session['state'],
    });
    if (!line) return 1;
    const address = orchestratorAddress([line]);
    if (json) printJson(address);
    else out(display`Orchestrator address set: ${session['name']} (${session['ref']}).\n`);
    return 0;
  }
  const address = orchestratorAddress(readJournal(ctx));
  if (!address) {
    err('No orchestrator address set: run "orchestrator --set --name <name>" first.\n');
    return 1;
  }
  if (json) printJson(address);
  else out(display`${address['name']} (${address['ref'] ?? '?'})\n`);
  return 0;
}

function cmdVerdict(ctx, values) {
  const { name, closable, remaining } = values;
  if (!name) throw new Usage('verdict: --name is required');
  if (Boolean(closable) === Boolean(remaining)) throw new Usage('verdict: exactly one of --closable and --remaining is required');
  const { snap } = photograph(ctx, adapterOf(values), { record: false });
  const registered = snap.sessions.filter((session) => session['name'] === name && !session['unmanaged']);
  if (registered.length === 0) throw new Refusal('not-registered', `"${name}" is not a session that the tool launched`);
  const target = registered.filter((session) => session['state'] !== 'closed').pop() ?? registered[registered.length - 1];
  const line = appendEvent(ctx, {
    event: 'verdict', name: target['name'], ref: target['ref'] ?? undefined, sessionId: target['sessionId'] ?? undefined, verdict: closable ? 'closable' : 'remaining',
  });
  if (!line) return 1;
  out(display`Verdict recorded: ${line['verdict']} (${target['name']}).\n`);
  return 0;
}

function cmdStatus(ctx, values) {
  const { json } = values;
  const { snap } = photograph(ctx, adapterOf(values), { record: true });
  if (json) {
    printJson(snap);
    return 0;
  }
  const { orchestrator } = snap;
  const lines = [orchestrator ? display`Orchestrator: ${orchestrator['name']} (${orchestrator['ref'] ?? '?'})` : 'Orchestrator: address not set'];
  if (snap.sessions.length === 0) lines.push('(no session)');
  for (const session of snap.sessions) {
    const mark = session['unmanaged'] ? ' [unmanaged - never closable]' : '';
    const plan = session['plan'] ? ` - ${basename(session['plan'])}` : '';
    lines.push(display`${session['state'].padEnd(8)} ${String(session['ref'] ?? '-').padEnd(9)} ${session['name']}${mark}${plan}`);
  }
  out(`${lines.join('\n')}\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// close

/** When a worktree was born: the creation time of its `.git`, else its change time, else `null` (unknown, so retained). */
function birthOf(path) {
  try {
    const stat = statSync(join(path, '.git'));
    return new Date(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs).toISOString();
  } catch {
    return null;
  }
}

function refuseClose(ctx, { name, session, reasons, check, json }) {
  if (!check && session) {
    appendEvent(ctx, { event: 'close-refused', name: session['name'], ref: session['ref'] ?? undefined, sessionId: session['sessionId'] ?? undefined, reasons });
  }
  if (json) printJson(check ? { closable: false, reasons } : { ok: false, reasons });
  else {
    err(display`Close refused for "${name}":\n`);
    for (const reason of reasons) err(`  - ${reason}: ${reasonAdvice(reason)}\n`);
  }
  return 1;
}

function cmdClose(ctx, values, positionals) {
  const { 'session-id': sessionIdArg, check, json, base = 'main', forge: forgeFlag } = values;
  if (positionals.length !== 1) throw new Usage('close: exactly one session name is required');
  const [name] = positionals;
  if (forgeFlag !== undefined && !FORGES.includes(forgeFlag)) throw new Usage(`close: --forge is one of ${FORGES.join('|')}`);
  const adapter = requireAdapter(values);
  if (!check && ctx.overrideActive && !ctx.testMode) {
    err('Refused: a test override is set (MAGCC_SESSIONS_HARNESS_BIN or MAGCC_SESSIONS_SETTINGS) and MAGCC_SESSIONS_TEST=1 is not: nothing was stopped or written.\n');
    return 1;
  }

  const { snap, entries, hookEntries } = photograph(ctx, adapter, { record: !check });
  const registered = snap.sessions.filter((session) => session['name'] === name && !session['unmanaged']);
  const refuse = (reasons, session) => refuseClose(ctx, { name, session, reasons, check, json });

  let session;
  if (sessionIdArg !== undefined) {
    session = registered.find((item) => item['sessionId'] === sessionIdArg);
    if (!session) throw new Refusal('ambiguous-target', `--session-id matches no registered session named "${name}"`);
  } else {
    if (registered.length === 0) return refuse(['not-registered'], null);
    const open = registered.filter((item) => item['state'] !== 'closed');
    if (open.length > 1) throw new Refusal('name-ambiguous', `several registered sessions are named "${name}": designate one with --session-id`);
    session = open[0] ?? registered[registered.length - 1];
  }
  if (session['state'] === 'closed') {
    if (check) throw new Refusal('already-closed', `"${name}" is already closed: nothing to check`);
    out(display`"${name}" is already closed.\n`);
    return 0;
  }

  const { repo, worktree: launchPath, plan: planPath, artifacts } = session;
  const hookEntry = hookEntries.find((entry) => entry['sessionId'] === session['sessionId']);
  if (!repo || !launchPath || !session['launchedAt'] || hookEntry?.artifactsIncomplete === true) {
    return refuse(['facts-unreadable'], session);
  }

  const remote = git(ctx, ['-C', repo, 'config', '--get', 'remote.origin.url']);
  const deduced = remote.code === 0 ? forgeFromRemote(remote.out.trim()) : null;
  const isLocal = deduced !== null && deduced['forge'] === 'local';
  if (forgeFlag === 'none' && !isLocal) {
    throw new Refusal('forge-none-needs-local-remote', '--forge none is only allowed when the remote is local (a path or a file URL): a forge must be asked for the merge requests');
  }
  if (deduced === null) return refuse(['facts-unreadable'], session);
  if ((forgeFlag === 'gh' || forgeFlag === 'glab') && deduced['forge'] !== forgeFlag) {
    throw new Refusal('forge-mismatch', `--forge ${forgeFlag} does not match the remote of the repository (${deduced['forge']})`);
  }

  // Worktrees and branches to check: what the hooks saw AND what git sees (artifacts alone are not enough).
  const worktrees = repoWorktrees(ctx, repo);
  const refs = execute(ctx, discoveryCommands({ repo }).find((command) => command['key'] === 'refs')['argv']);
  if (worktrees === null || worktrees.length === 0 || refs.code !== 0) return refuse(['facts-unreadable'], session);
  const launchWorktree = realOrRaw(launchPath);
  const candidates = closeCandidates({
    launchWorktree,
    artifactWorktrees: Array.from((artifacts ?? []).filter((item) => item['type'] === 'worktree'), (item) => realOrRaw(item['ref'])),
    hookCwd: typeof hookEntry?.['cwd'] === 'string' ? realOrRaw(hookEntry['cwd']) : null,
    worktrees: Array.from(worktrees, ({ path, branch }) => ({ path, branch, born: birthOf(path) })),
    mainWorktree: worktrees[0]['path'],
    launchedAt: session['launchedAt'],
    refs: refs.out,
  });
  if (!candidates.ok) return refuse(candidates.reasons, session);
  const current = worktrees.find((item) => item['path'] === launchWorktree)?.['branch'] ?? null;
  const branches = closeBranches(artifacts, { current, branches: candidates.branches });

  let planRel = null;
  if (planPath) {
    const root = [launchPath, repo].find((candidate) => inside(planPath, candidate));
    if (root) planRel = relative(root, planPath).split(sep).join('/');
  }

  let commands;
  try {
    commands = collectCommands({
      repo,
      forge: deduced,
      base,
      worktrees: Array.from(candidates.worktrees.filter((path) => worktrees.some((item) => item['path'] === path)), (path) => ({ path })),
      branches: Array.from(branches.branches, (branch) => ({ name: branch })),
      planPath: planRel,
    });
  } catch {
    return refuse(['facts-unreadable'], session);
  }
  const outputs = {};
  for (const { key, argv } of commands) outputs[key] = execute(ctx, argv, { timeoutMs: 120_000 });
  const facts = factsFromCollect(commands, outputs, { forge: deduced });

  const guard = closeGuard({
    registered: true,
    state: session['state'],
    plan: facts.plan,
    changes: facts.changes,
    worktrees: facts.worktrees,
    branches: facts.branches,
    branchUnknown: branches.unknown,
    verdict: lastVerdict(entries, session),
    lastArtifactTs: latestTimestamp([...Array.from(artifacts ?? [], (item) => item['at']), facts.lastCommitTs]),
    lastStateTs: lastActiveStateTs(entries, session),
  });
  if (!guard.ok) return refuse(guard.reasons, session);

  const note = isLocal ? 'Note: no forge was asked for merge requests (local remote).\n' : '';
  if (check) {
    if (json) printJson({ closable: true, reasons: [] });
    else out(display`"${name}" can be closed.\n` + note);
    return 0;
  }

  let stop;
  try {
    stop = adapter.stopArgv(session['ref']);
  } catch {
    return refuse(['facts-unreadable'], session);
  }
  const stopped = execute(ctx, stop, { timeoutMs: 60_000, harness: true });
  if (stopped.code !== 0) {
    err(display`Stop failed (exit ${stopped.code}): ${(stopped.err || stopped.out).trim().split('\n')[0]}\n`);
    return 1;
  }
  appendEvent(ctx, { event: 'closed', name: session['name'], ref: session['ref'], sessionId: session['sessionId'] ?? undefined, state: 'closed' });
  if (json) printJson({ ok: true, reasons: [] });
  else out(display`Closed "${name}" (the conversation is kept).\n` + note);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// close-and-clean

const OCCUPYING_STATES = ['working', 'blocked', 'idle', 'done', 'failed'];
const ENDED_STATES = ['stopped', 'done', 'failed', 'closed'];
const PROTECTED_BRANCHES = ['main', 'master'];
const STOP_POLL_MS = 200;
const HEAD_SHA = /^[0-9a-f]{40}$/;

/** The text of `<proc folder>/<pid>/stat`, or `null`. */
function readProcStat(ctx, pid) {
  try {
    return readFileSync(join(ctx.procDir, String(pid), 'stat'), 'utf8');
  } catch {
    return null;
  }
}

/** The changes of a branch on the forge: `{ readable, open, merged }` (nothing is asked of a local remote). */
function readChanges(ctx, { repo, forge, base, branch }) {
  const unreadable = { readable: false, open: false, merged: null };
  let commands;
  try {
    commands = collectCommands({ repo, forge, base, worktrees: [], branches: [{ name: branch }] }).filter((command) => command['key'].startsWith('change:'));
  } catch {
    return unreadable;
  }
  if (commands.length !== 1) return unreadable;
  const asked = execute(ctx, commands[0]['argv'], { timeoutMs: 60_000 });
  let list = null;
  if (asked.code === 0) {
    try {
      list = JSON.parse(asked.out);
    } catch {
      list = null;
    }
  }
  return judgeChanges(forge['forge'], list, { branch, base });
}

/** Is a local branch integrated? `true`, `false`, `null` (cannot tell) or `'absent'` (the branch is gone, nothing to lose). */
function branchIntegrated(ctx, { repo, forge, base, branch }) {
  if (!validBranchName(branch)) return null;
  const tip = git(ctx, ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (tip.code === 1) return 'absent';
  const headSha = tip.out.trim();
  if (tip.code !== 0 || !HEAD_SHA.test(headSha)) return null;
  const ancestor = git(ctx, ['-C', repo, 'merge-base', '--is-ancestor', headSha, `refs/remotes/origin/${base}`]);
  if (ancestor.code !== 0 && ancestor.code !== 1) return null;
  if (ancestor.code === 0 || forge['forge'] === 'local') return ancestor.code === 0;
  const change = readChanges(ctx, { repo, forge, base, branch });
  return change.readable ? isIntegrated({ headSha, ancestorOfBase: false, merged: change.merged }) : null;
}

/**
 * Is some other work of the session not integrated? The worktrees born since the launch and the branches whose tip is after
 * it (`closeCandidates`), apart from the launch worktree and its branch. `true`, `false` or `null` (cannot tell).
 */
function otherWorkNotIntegrated(ctx, { repo, forge, base, wt, branch, candidates, listed }) {
  for (const path of candidates.worktrees) {
    if (path === wt) continue;
    const status = git(ctx, ['-C', path, 'status', '--porcelain']);
    if (status.code !== 0) return null;
    if (status.out.trim() !== '') return true;
    if (listed.find((item) => item['path'] === path)?.['branch']) continue; // a branch: judged with the branches below
    const tip = git(ctx, ['-C', path, 'rev-parse', 'HEAD']);
    const headSha = tip.out.trim();
    if (tip.code !== 0 || !HEAD_SHA.test(headSha)) return null;
    const ancestor = git(ctx, ['-C', repo, 'merge-base', '--is-ancestor', headSha, `refs/remotes/origin/${base}`]);
    if (ancestor.code !== 0 && ancestor.code !== 1) return null;
    if (ancestor.code === 1) return true;
  }
  for (const other of candidates.branches) {
    if (other === branch) continue;
    const integrated = branchIntegrated(ctx, { repo, forge, base, branch: other });
    if (integrated === null) return null;
    if (integrated === false) return true;
  }
  return false;
}

/** Does another live session have this worktree (or a folder inside it) as its folder? `true`, `false` or `null` (cannot tell). */
function worktreeShared(others, target, wt) {
  for (const other of others) {
    if (other['sessionId'] === target['sessionId']) continue;
    const { state, cwd } = other;
    if (!OCCUPYING_STATES.includes(state)) {
      if (state === 'unknown') return null; // never "not shared" for want of reading what the session occupies
      continue;
    }
    if (typeof cwd !== 'string' || cwd === '') return null;
    const folder = realOrRaw(cwd);
    if (folder === wt || inside(folder, wt)) return true;
  }
  return false;
}

/** The cost of a session, `{ durationMs, costUsd, lowerBound }`, or `null` when its transcript or the table of prices cannot be read. */
function sessionCost(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  let table;
  try {
    table = parsePrices(readFileSync(join(TOOL_ROOT, 'scripts', 'task-cost-prices.json'), 'utf8'));
  } catch {
    return null;
  }
  const read = readSession({ home: homedir(), sessionId });
  if (read === null) return null;
  const { report } = taskCost({ id: sessionId, calls: read.calls, firstMs: read.firstMs, lastMs: read.lastMs }, table.prices);
  return { durationMs: report.durationMs, costUsd: report.costUsd, lowerBound: report.lowerBound };
}

/** Reads the list of the harness again until the session is gone or has ended, for at most `ctx.stopWaitMs`. An end that cannot be seen is not an end. */
function waitForStop(ctx, adapter, sessionId) {
  const limit = performance['now']() + ctx.stopWaitMs;
  for (;;) {
    const live = readLive(ctx, adapter, { quiet: true });
    if (live.readable) {
      const found = live.sessions.find((session) => session['sessionId'] === sessionId);
      if (found === undefined || ENDED_STATES.includes(found['state'])) return true;
    }
    const left = limit - performance['now']();
    if (left <= 0) return false;
    sleep(Math.min(STOP_POLL_MS, left));
  }
}

/** The lines of the text of `close-and-clean`: eight at most. */
function cleanLines({ name, headline, confirmed, reasons, cost, gestures, notJudged }) {
  const lines = [display`close-and-clean ${name}: ${headline}`];
  if (reasons.length > 0) lines.push(`reasons: ${reasons.join(', ')}`);
  if (gestures.length > 0 && notJudged.length > 0) lines.push(`not judged: ${notJudged.join(', ')} (no forge)`);
  if (cost) lines.push(`cost: ${Math.round(cost.durationMs / 1000)} s, $${cost.costUsd.toFixed(4)}${cost.lowerBound ? ' (lower bound)' : ''}`);
  for (const { gesture, target, done } of gestures) lines.push(display`${done ? 'done' : confirmed ? 'remaining' : 'planned'}: ${gesture} ${target}`);
  if (reasons.length > 0) lines.push(`${reasons[0]}: ${reasonAdvice(reasons[0])}`);
  else if (!confirmed) lines.push(display`to proceed: close-and-clean ${name} --confirm`);
  return lines.slice(0, 8);
}

function cmdCleanClose(ctx, values, positionals) {
  const { 'session-id': sessionIdArg, confirm = false, json, base = 'main', forge: forgeFlag } = values;
  if (positionals.length !== 1) throw new Usage('close-and-clean: exactly one session name is required');
  const [name] = positionals;
  if (forgeFlag !== undefined && !FORGES.includes(forgeFlag)) throw new Usage(`close-and-clean: --forge is one of ${FORGES.join('|')}`);
  const adapter = requireAdapter(values);
  if (confirm && ctx.overrideActive && !ctx.testMode) {
    err('Refused: a test override is set (MAGCC_SESSIONS_HARNESS_BIN or MAGCC_SESSIONS_SETTINGS) and MAGCC_SESSIONS_TEST=1 is not: nothing was stopped, removed or written.\n');
    return 1;
  }

  let cost = null;
  let gestures = [];
  let notJudged = [];
  const show = (headline, reasons) => {
    const shown = { name, headline, confirmed: confirm, reasons, cost, gestures, notJudged };
    if (json) printJson({ closable: reasons.length === 0, confirmed: confirm, reasons, cost, gestures, notJudged });
    else if (reasons.length === 0) out(`${cleanLines(shown).join('\n')}\n`);
    else err(`${cleanLines(shown).join('\n')}\n`);
    return reasons.length === 0 ? 0 : 1;
  };
  const refuse = (reasons) => show('refused', reasons);

  // 1. Which session: a session of the registry, not closed, and not the one that runs this command.
  const { snap, hookEntries, live } = photograph(ctx, adapter, { record: false });
  const named = snap.sessions.filter((session) => session['name'] === name && !session['unmanaged'] && session['state'] !== 'closed');
  const matching = sessionIdArg === undefined ? named : named.filter((session) => session['sessionId'] === sessionIdArg);
  if (matching.length === 0) return refuse(['session-not-found']);
  if (matching.length > 1) return refuse(['session-ambiguous']);
  const [session] = matching;
  if (!live.readable) return refuse(['facts-unreadable']);
  const { orchestrator } = snap;
  const sameId = typeof session['sessionId'] === 'string' && orchestrator?.['sessionId'] === session['sessionId'];
  const samePid = Number.isInteger(session['pid']) && orchestrator?.['pid'] === session['pid'];
  if (orchestrator && (sameId || samePid || orchestrator['name'] === session['name'])) return refuse(['self']);
  const usablePid = Number.isInteger(session['pid']) && session['pid'] > 0;
  // A session that occupies the worktree without a pid that can be followed cannot be told apart from this one: nothing is judged.
  if (!usablePid && OCCUPYING_STATES.includes(session['state'])) return refuse(['facts-unreadable']);
  if (usablePid) {
    const holds = hasProcessAncestor(session['pid'], ctx.selfPid, (pid) => parentPid(readProcStat(ctx, pid)));
    if (holds === true) return refuse(['self']);
    if (holds === null) return refuse(['facts-unreadable']);
  }

  // 2. The facts. A fact that is not collected stays missing: the guard reads it as unreadable.
  const facts = { state: session['state'] };
  const refused = () => refuse(cleanGuard(facts).reasons);
  const { repo, worktree: launchPath, launchedAt, artifacts } = session;
  const hookEntry = hookEntries.find((entry) => entry['sessionId'] === session['sessionId']);
  if (!repo || !launchPath || !launchedAt || hookEntry?.artifactsIncomplete === true) return refused();

  const remote = git(ctx, ['-C', repo, 'config', '--get', 'remote.origin.url']);
  const forge = remote.code === 0 ? forgeFromRemote(remote.out.trim()) : null;
  const isLocal = forge !== null && forge['forge'] === 'local';
  if (forgeFlag === 'none' && !isLocal) {
    throw new Refusal('forge-none-needs-local-remote', '--forge none is only allowed when the remote is local (a path or a file URL): a forge must be asked for the merge requests');
  }
  if (forge === null) return refused();
  if ((forgeFlag === 'gh' || forgeFlag === 'glab') && forge['forge'] !== forgeFlag) {
    throw new Refusal('forge-mismatch', `--forge ${forgeFlag} does not match the remote of the repository (${forge['forge']})`);
  }
  if (isLocal) notJudged = ['change-open', 'change-not-merged'];

  let refsCommand;
  try {
    refsCommand = discoveryCommands({ repo }).find((command) => command['key'] === 'refs');
  } catch {
    return refused();
  }
  const worktrees = repoWorktrees(ctx, repo);
  const refs = execute(ctx, refsCommand['argv']);
  if (worktrees === null || worktrees.length === 0 || refs.code !== 0) return refused();
  const wt = realOrRaw(launchPath);
  const mainWorktree = worktrees[0]['path'];
  facts.linked = worktrees.some((item) => item['path'] === wt) && wt !== mainWorktree;
  if (!facts.linked || !validBranchName(base)) return refused();

  const current = git(ctx, ['-C', wt, 'branch', '--show-current']);
  const branch = current.code === 0 ? current.out.trim() : '';
  if (!validBranchName(branch)) return refused();
  facts.protectedBranch = [...PROTECTED_BRANCHES, base].includes(branch);

  let commands;
  try {
    commands = collectCommands({ repo, forge, base, worktrees: [{ path: wt }], branches: [{ name: branch }] })
      .filter((command) => command['key'] === 'fetch' || command['key'].startsWith('wt-status:') || command['key'].startsWith('change:'));
  } catch {
    return refused();
  }
  const outputs = {};
  for (const { key, argv } of commands) {
    outputs[key] = execute(ctx, argv, { timeoutMs: 120_000 });
    if (key === 'fetch' && outputs[key].code !== 0) return refused(); // the facts are those of the remote as it is now
  }
  const status = outputs[`wt-status:${wt}`];
  if (status.code === 0) facts.clean = status.out.trim() === '';
  if (isLocal) facts.change = 'not-judged';
  else {
    let list = null;
    const asked = outputs[`change:${branch}`];
    if (asked.code === 0) {
      try {
        list = JSON.parse(asked.out);
      } catch {
        list = null;
      }
    }
    facts.change = judgeChanges(forge['forge'], list, { branch, base });
  }
  const tip = git(ctx, ['-C', wt, 'rev-parse', 'HEAD']);
  if (tip.code === 0) facts.headSha = tip.out.trim();
  if (HEAD_SHA.test(facts.headSha ?? '')) {
    const ancestor = git(ctx, ['-C', repo, 'merge-base', '--is-ancestor', facts.headSha, `refs/remotes/origin/${base}`]);
    if (ancestor.code === 0 || ancestor.code === 1) facts.ancestorOfBase = ancestor.code === 0;
  }
  facts.shared = worktreeShared(live.sessions, session, wt);
  const candidates = closeCandidates({
    launchWorktree: wt,
    artifactWorktrees: Array.from((artifacts ?? []).filter((item) => item['type'] === 'worktree'), (item) => realOrRaw(item['ref'])),
    hookCwd: typeof hookEntry?.['cwd'] === 'string' ? realOrRaw(hookEntry['cwd']) : null,
    worktrees: Array.from(worktrees, ({ path, branch: onBranch }) => ({ path, branch: onBranch, born: birthOf(path) })),
    mainWorktree,
    launchedAt,
    refs: refs.out,
  });
  facts.otherWork = candidates.ok ? otherWorkNotIntegrated(ctx, { repo, forge, base, wt, branch, candidates, listed: worktrees }) : null;

  const guard = cleanGuard(facts);
  if (!guard.ok) return refuse(guard.reasons);

  // 3. The cost, read only once nothing else refuses.
  cost = sessionCost(session['sessionId']);
  if (cost === null) return refuse(['cost-unreadable']);

  // 4. The gestures: the stop when the session occupies the worktree (done and failed too), then the removal of the worktree and the deletion of the local branch.
  let stop = null;
  if (OCCUPYING_STATES.includes(session['state'])) {
    try {
      stop = adapter.stopArgv(session['ref']);
    } catch {
      return refuse(['facts-unreadable']);
    }
    gestures.push({ gesture: 'stop', target: session['ref'], done: false });
  }
  const removal = { gesture: 'worktree-remove', target: wt, done: false };
  const deletion = { gesture: 'branch-d', target: branch, done: false };
  gestures.push(removal, deletion);
  if (!confirm) return show('closable', []);

  if (stop) {
    const stopped = execute(ctx, stop, { timeoutMs: 60_000, harness: true });
    if (stopped.code !== 0 || !waitForStop(ctx, adapter, session['sessionId'])) return refuse(['stop-failed']);
    gestures[0].done = true;
  }
  appendEvent(ctx, { event: 'closed', name: session['name'], ref: session['ref'] ?? undefined, sessionId: session['sessionId'] ?? undefined, state: 'closed' });

  // Never --force, never -D, never the branch of the remote: a gesture that fails ends the cleaning.
  const cleaned = { event: 'cleaned', name: session['name'], ref: session['ref'] ?? undefined, sessionId: session['sessionId'] ?? undefined, cost };
  const removed = execute(ctx, ['git', '-C', repo, 'worktree', 'remove', wt], { timeoutMs: 120_000 });
  if (removed.code === 0) {
    removal.done = true;
    cleaned['worktree'] = wt;
    const deleted = execute(ctx, ['git', '-C', repo, 'branch', '-d', '--', branch], { timeoutMs: 60_000 });
    if (deleted.code === 0) {
      deletion.done = true;
      cleaned['branch'] = branch;
    }
  }
  const complete = removal.done && deletion.done;
  appendEvent(ctx, { ...cleaned, partial: !complete });
  return show(complete ? 'done' : 'partial', complete ? [] : ['partial-cleanup']);
}

// ---------------------------------------------------------------------------------------------
// The command line

const COMMON = { dir: { type: 'string' }, harness: { type: 'string' } };
const COMMANDS = {
  launch: {
    options: {
      ...COMMON,
      name: { type: 'string' }, plan: { type: 'string' }, worktree: { type: 'string' }, tier: { type: 'string' }, 'prompt-file': { type: 'string' },
      'add-dir': { type: 'string', multiple: true }, 'permission-mode': { type: 'string' }, confirm: { type: 'boolean' }, json: { type: 'boolean' },
    },
    run: cmdLaunch,
  },
  orchestrator: { options: { ...COMMON, set: { type: 'boolean' }, name: { type: 'string' }, json: { type: 'boolean' } }, run: cmdOrchestrator },
  verdict: { options: { ...COMMON, name: { type: 'string' }, closable: { type: 'boolean' }, remaining: { type: 'boolean' } }, run: cmdVerdict },
  status: { options: { ...COMMON, json: { type: 'boolean' } }, run: cmdStatus },
  close: {
    options: {
      ...COMMON, 'session-id': { type: 'string' }, check: { type: 'boolean' }, json: { type: 'boolean' }, base: { type: 'string' }, forge: { type: 'string' },
    },
    positionals: 1,
    run: cmdClose,
  },
  'close-and-clean': {
    options: {
      ...COMMON, 'session-id': { type: 'string' }, confirm: { type: 'boolean' }, json: { type: 'boolean' }, base: { type: 'string' }, forge: { type: 'string' },
    },
    positionals: 1,
    run: cmdCleanClose,
  },
  list: { options: { ...COMMON, json: { type: 'boolean' } }, run: cmdList },
};

function cmdList(ctx, values) {
  const { json, harness } = values;
  const adapter = harness === 'none' ? null : adapterOf(values);
  const live = readLive(ctx, adapter, { quiet: true });
  const result = listSessions({ dir: ctx.dir, liveSessions: live.readable ? live.sessions : null });
  if (json) printJson(result);
  else if (result.sessions.length === 0) out('(no session)\n');
  else out(`${Array.from(result.sessions, formatLine).join('\n')}\n`);
  return 0;
}

function usageError(message) {
  err(display`${message}\n` + USAGE);
  return 2;
}

/** The command line; returns the exit code. */
export function run(argv) {
  const [command, ...rest] = argv;
  if (command === undefined) return usageError('missing command');
  if (!Object.hasOwn(COMMANDS, command)) return usageError(`unknown command: ${command}`);
  const spec = COMMANDS[command];
  const environment = readEnvironment();
  const ctx = { ...environment, overrideActive: environment.harnessBin !== null || environment.settings !== null };
  try {
    const parsed = parseArgs({ args: rest, options: spec.options, allowPositionals: true });
    const { positionals, values } = parsed;
    const expected = spec.positionals ?? 0;
    if (positionals.length > expected && expected === 0) throw new Usage(`unexpected argument: ${[command, ...positionals].join(' ')}`);
    const { dir } = values;
    if (dir !== undefined) ctx.dir = dir;
    return spec['run'](ctx, values, positionals);
  } catch (error) {
    if (error instanceof Usage || (error && typeof error === 'object' && String(error['code']).startsWith('ERR_PARSE_ARGS'))) {
      return usageError(error['message']);
    }
    if (error instanceof Refusal) {
      err(display`Refused (${error.refusal}): ${error['message']}\n`);
      return 1;
    }
    err(display`Failed: ${error?.['message'] ?? error}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.on('error', onStdoutError);
  process.exitCode = run(process.argv.slice(2));
}
