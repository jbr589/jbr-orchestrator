// sessions.mjs: a read-only view of the session registry (the files written by the session-start,
// session-end and artifacts-detect hooks).
//
//   node scripts/sessions.mjs list [--json] [--dir <folder>]
//
// The folder is --dir, else MAGCC_SESSIONS_DIR, else ~/.magcc/sessions. Only the *.json files are
// read. Nothing is ever written: no file, no process is started or stopped. Problems go to stderr
// as "warning: ..." lines and never change the exit code (0, or 2 for a usage error).
//
// What a session shows as (`display`):
//   ended    the entry says it ended
//   alive    the entry is open, its pid answers, and it started at most 24 hours ago
//   unknown  anything else (open but not answering, too old, unreadable start time, status
//            outside open|ended). The age limit guards against a recycled pid.
// `alive` is a best-effort indication: the recorded pid is the parent of the hook process.

import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const STALE_MS = 24 * 60 * 60 * 1000;
const STATUSES = ['open', 'ended'];
const ARTIFACT_TYPES = ['idea', 'plan', 'mr', 'worktree', 'branch'];

const USAGE = 'usage: node scripts/sessions.mjs list [--json] [--dir <folder>]\n';

function warn(message) {
  process.stderr.write(`warning: ${message}\n`);
}

/** Is a process with this pid running? Signal 0 only tests; any error means "not confirmed". */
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
 * What an entry shows as: 'ended', 'alive' or 'unknown'. `alive` (only `true` counts) is the
 * answer of the process probe and `now` the clock in epoch milliseconds, both injected. A status
 * outside open|ended gives 'unknown' and a warning. Never throws.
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

function describeEntry(entry, { now, isAlive }) {
  const { sessionId, status, pid, cwd, startedAt, endedAt, artifacts } = entry;
  const knownPid = Number.isInteger(pid) ? pid : null;
  const alive = status === 'open' && knownPid !== null && knownPid > 0 && isAlive(knownPid) === true;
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

function defaultDir() {
  const { env } = process;
  return env['MAGCC_SESSIONS_DIR'] || join(homedir(), '.magcc', 'sessions');
}

/** Reads the folder and returns `{ dir, sessions }`; a missing folder gives no session. */
export function listSessions({
  dir = defaultDir(),
  now = new Date().getTime(),
  isAlive = probePid,
} = {}) {
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return { dir, sessions: [] };
  }
  const sessions = [];
  for (const name of names) {
    let entry;
    try {
      entry = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      warn(`${name} is not readable JSON, ignored`);
      continue;
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      warn(`${name} is not a JSON object, ignored`);
      continue;
    }
    if (typeof entry['sessionId'] !== 'string' || entry['sessionId'] === '') {
      warn(`${name} has no sessionId, ignored`);
      continue;
    }
    sessions.push(describeEntry(entry, { now, isAlive }));
  }
  sessions.sort(compareSessions);
  return { dir, sessions };
}

function formatLine(session) {
  const count = session.artifacts.length;
  const suffix = count > 0 ? ` [${count} artifacts]` : '';
  return `${session.display} ${session.sessionId} ${session.cwd ?? '-'}${suffix}`;
}

function usageError(message) {
  process.stderr.write(`${message}\n${USAGE}`);
  return 2;
}

/** The command line; returns the exit code. */
export function run(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: { json: { type: 'boolean' }, dir: { type: 'string' } },
      allowPositionals: true,
    });
  } catch (error) {
    return usageError(error.message);
  }
  const [command, ...extra] = parsed.positionals;
  if (command !== 'list' || extra.length > 0) {
    return usageError(command === undefined ? 'missing command' : `unknown command or argument: ${[command, ...extra].join(' ')}`);
  }
  const result = parsed.values.dir === undefined ? listSessions() : listSessions({ dir: parsed.values.dir });
  if (parsed.values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.sessions.length === 0) {
    process.stdout.write('(no session)\n');
  } else {
    for (const session of result.sessions) process.stdout.write(`${formatLine(session)}\n`);
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
