// thread-io.mjs: the files of the thread, and the files of the session numbers. Thin: every decision is in `thread-core.mjs`.
//
// The thread lives under `<state root>/thread/` (the root is given by `state-dir.mjs`): `thread.jsonl`, the previous generation
// `thread.jsonl.1`, the append lock `thread.lock`, `cursors/<address>.json`, `presence/<address>.json` and `deliveries.jsonl`.
// The session numbers live under `<state root>/sessions/`: `number.lock` and `number.high`. Folders are private (0700), files are
// private (0600), a symbolic link is never followed. Judges: `test/thread-io.test.mjs`.
//
// Test seams (read from the environment given to the call, never from the machine):
//   MAGCC_THREAD_TEST_ROTATE_BYTES   rotation threshold of the thread file (default 2 MiB)
//   MAGCC_THREAD_TEST_LOCK_WAIT_MS   bounded wait of the append lock, in milliseconds (default 2000)
// The seam of the number lock (MAGCC_SESSIONS_TEST_NUMBER_LOCK_WAIT_MS) counts only with MAGCC_SESSIONS_TEST=1.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';

import { stateRoot } from './state-dir.mjs';
import { ID_RE, SCHEMA, ThreadRefusal, parseAddress, readLine, serializeLine } from './thread-core.mjs';

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_APPEND, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants;
const ROTATE_BYTES = 2 * 1024 * 1024;
const APPEND_LOCK_WAIT_MS = 2000;
const NUMBER_LOCK_WAIT_MS = 5000;
const STALE_LOCK_MS = 30_000;
const TAKEOVER_STALE_MS = 10_000;
const sleepWord = new Int32Array(new SharedArrayBuffer(4));
const stamp = () => new Date().toISOString();
const identityOf = ({ dev, ino }) => `${dev}:${ino}`;
const positiveInt = (n) => Number.isSafeInteger(n) && n > 0;
const timestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const absent = (action) => {
  try { return action(); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

function pidAliveOnSystem(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/** Opens a file without following a link, checks that it is a regular file, forces 0600, and runs `action` on the descriptor. */
function openPrivate(file, flags, action) {
  const fd = fs.openSync(file, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
    fs.fchmodSync(fd, 0o600);
    return action(fd, stat);
  } finally { fs.closeSync(fd); }
}

/** Creates a folder (0700) unless `create` is false, forces 0700 on it, never follows a link. `null` when it is absent. */
function privateDirectory(directory, create = true) {
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return absent(() => {
    const fd = fs.openSync(directory, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
    try { fs.fchmodSync(fd, 0o700); } finally { fs.closeSync(fd); }
    return true;
  });
}

function fileSnapshot(file) {
  return absent(() => openPrivate(file, O_RDONLY, (fd, stat) => ({
    text: fs.readFileSync(fd, 'utf8'), identity: identityOf(stat), mtimeMs: stat.mtimeMs,
  })));
}

/** Writes a file aside, then renames it over the old one: a reader sees one complete version or the other. */
function replaceJson(file, record) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    openPrivate(temp, O_WRONLY | O_CREAT | O_EXCL, (fd) => fs.writeFileSync(fd, `${JSON.stringify(record)}\n`));
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

/** Where the thread is, from the environment. */
export function threadPaths(env = process.env) {
  const directory = join(stateRoot(env), 'thread');
  return {
    directory, thread: join(directory, 'thread.jsonl'), previous: join(directory, 'thread.jsonl.1'),
    lock: join(directory, 'thread.lock'), cursors: join(directory, 'cursors'),
    presence: join(directory, 'presence'), deliveries: join(directory, 'deliveries.jsonl'),
  };
}

/** Where the session numbers are: the folder `<state root>/sessions`. */
export function numberDirectory(env = process.env) {
  return join(stateRoot(env), 'sessions');
}

function envInt(env, key, fallback) {
  const value = Number(env[key]);
  return positiveInt(value) ? value : fallback;
}

// ---------------------------------------------------------------------------------------------
// The leaf lock

function createLock(file, text) {
  let created = false;
  try {
    return openPrivate(file, O_WRONLY | O_CREAT | O_EXCL, (fd, stat) => {
      created = true;
      fs.writeFileSync(fd, text);
      return identityOf(stat);
    });
  } catch (error) {
    if (created) fs.rmSync(file, { force: true });
    else if (error.code === 'EEXIST') return null;
    throw error;
  }
}

function ownedSnapshot(file, identity, text) {
  const current = fileSnapshot(file);
  return current?.identity === identity && current.text === text;
}

function removeOwned(file, identity, text) {
  if (ownedSnapshot(file, identity, text)) fs.rmSync(file, { force: true });
}

function staleLock(snapshot, staleMs, pidAlive) {
  if (!snapshot) return false;
  let lock;
  try { lock = JSON.parse(snapshot.text); } catch { /* An incomplete lock goes by the age of its file. */ }
  const since = timestamp(lock?.ts) ? Date.parse(lock.ts) : snapshot.mtimeMs;
  return Date.now() - since > staleMs || (positiveInt(lock?.pid) && !pidAlive(lock.pid));
}

function takeoverInProgress(file) {
  const snapshot = fileSnapshot(file);
  if (!snapshot) return false;
  if (Date.now() - snapshot.mtimeMs <= TAKEOVER_STALE_MS) return true;
  removeOwned(file, snapshot.identity, snapshot.text);
  return false;
}

/**
 * An exclusive lock, bounded: the file is created with O_EXCL and holds `{ pid, ts }`; a taken lock is retried every `pollMs` until
 * `waitMs` has passed, then refused with `code`. A lock whose process is dead, or older than `staleMs`, is taken over safely (the
 * taker writes `<lock>.takeover` first and removes the lock only if its content is still the one that was judged orphan). Returns
 * `release()`, which is idempotent and removes the lock only when it is still ours.
 */
export function acquireLock(file, { code, waitMs, staleMs = STALE_LOCK_MS, pollMs = 25, pidAlive = pidAliveOnSystem }) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + waitMs;
  const takeover = `${file}.takeover`;
  for (;;) {
    const text = JSON.stringify({ pid: process.pid, ts: stamp() });
    if (!takeoverInProgress(takeover)) {
      const identity = createLock(file, text);
      if (identity !== null) {
        // A takeover that raced this creation must finish before the new owner enters.
        if (!takeoverInProgress(takeover) && ownedSnapshot(file, identity, text)) {
          let released = false;
          return () => {
            if (released) return;
            released = true;
            removeOwned(file, identity, text);
          };
        }
        removeOwned(file, identity, text);
      } else {
        const snapshot = fileSnapshot(file);
        if (staleLock(snapshot, staleMs, pidAlive)) {
          const claim = createLock(takeover, text);
          if (claim !== null) {
            try { removeOwned(file, snapshot.identity, snapshot.text); }
            finally { removeOwned(takeover, claim, text); }
            if (performance.now() < deadline) continue;
          }
        }
      }
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new ThreadRefusal(code, `Timed out waiting for ${file}`);
    Atomics.wait(sleepWord, 0, 0, Math.min(remaining, pollMs));
  }
}

// ---------------------------------------------------------------------------------------------
// The thread file

/**
 * Appends one line under the append lock (a leaf lock: nothing else is taken while it is held). The folder is forced to 0700 and the
 * file to 0600. When the file plus the line would pass the threshold, the file becomes `thread.jsonl.1` (the older generation is
 * replaced) and the line opens a new file. Throws `ThreadRefusal` (`thread-busy`, or the refusals of `serializeLine`).
 */
export function appendLine(paths, record, { env = process.env } = {}) {
  const line = serializeLine(record);
  privateDirectory(paths.directory);
  const release = acquireLock(paths.lock, { code: 'thread-busy', waitMs: envInt(env, 'MAGCC_THREAD_TEST_LOCK_WAIT_MS', APPEND_LOCK_WAIT_MS) });
  try {
    const limit = envInt(env, 'MAGCC_THREAD_TEST_ROTATE_BYTES', ROTATE_BYTES);
    const size = absent(() => openPrivate(paths.thread, O_RDONLY, (_fd, stat) => stat.size));
    if (size > 0 && size + Buffer.byteLength(line) > limit) fs.renameSync(paths.thread, paths.previous);
    openPrivate(paths.thread, O_WRONLY | O_APPEND | O_CREAT, (fd) => fs.appendFileSync(fd, line, 'utf8'));
    return record;
  } finally { release(); }
}

function readGenerations(paths, action) {
  if (!privateDirectory(paths.directory, false)) return action([]);
  const withGeneration = (file, callback) => {
    const snapshot = absent(() => openPrivate(file, O_RDONLY, (fd, stat) => ({ result: callback({ fd, stat }) })));
    return snapshot ? snapshot.result : callback(null);
  };
  // The generations are opened before they are read. When the previous one changed while they were opened, try again rather than
  // pair two files from opposite sides of a rotation.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const result = withGeneration(paths.previous, (previous) =>
      withGeneration(paths.thread, (current) => {
        const after = absent(() => fs.lstatSync(paths.previous));
        if ((after ? identityOf(after) : null) !== (previous ? identityOf(previous.stat) : null)) return null;
        return action([previous, current].filter(Boolean));
      }));
    if (result !== null) return result;
  }
  throw new Error('Thread generations kept rotating while opening them');
}

function readBytes(fd, size, offset) {
  const bytes = Buffer.alloc(size - offset);
  let length = 0;
  while (length < bytes.length) {
    const count = fs.readSync(fd, bytes, length, bytes.length - length, offset + length);
    if (count === 0) break;
    length += count;
  }
  return bytes.subarray(0, length);
}

function decodeLines(text, readOptions = {}) {
  const records = [];
  const warnings = [];
  for (const raw of text.split('\n')) {
    const { value, warnings: more } = readLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw, readOptions);
    warnings.push(...more);
    if (value !== null) records.push(value);
  }
  return { records, warnings };
}

/**
 * The lines that are new since `cursor` (`{ identity, offset }`, or `null` for the oldest retained line), oldest first, with the
 * new cursor. A cursor follows the file across a rotation: the end of the previous generation first, then the new file. A cursor
 * that matches neither generation is warned about and both generations are read from their start. Only complete lines count.
 * `options.cleanBody` reads a body with control characters cleaned instead of discarding the line (see `readLine`).
 */
export function readSince(paths, cursor, options = {}) {
  return readGenerations(paths, (generations) => {
    const records = [];
    const warnings = [];
    let next = cursor;
    if (!generations.length) return { records, warnings, cursor: next };
    const start = cursor ? generations.findIndex(({ stat }) => identityOf(stat) === cursor.identity) : 0;
    if (start < 0) warnings.push('WARN thread: cursor older than the retained generations');
    for (const { fd, stat } of generations.slice(Math.max(start, 0))) {
      const identity = identityOf(stat);
      let offset = cursor?.identity === identity ? cursor.offset : 0;
      if (offset > stat.size) {
        warnings.push('WARN thread: cursor beyond the end of the generation');
        offset = 0;
      }
      const bytes = readBytes(fd, stat.size, offset);
      const complete = bytes.lastIndexOf(0x0a) + 1;
      const decoded = decodeLines(bytes.subarray(0, complete).toString('utf8'), options);
      records.push(...decoded.records);
      warnings.push(...decoded.warnings);
      next = { identity, offset: offset + complete };
    }
    return { records, warnings, cursor: next };
  });
}

/** Both generations, oldest first: `{ records, warnings }`. A line outside the closed vocabulary is dropped with a WARN. */
export function readThread(paths) {
  const { records, warnings } = readSince(paths, null);
  return { records, warnings };
}

// ---------------------------------------------------------------------------------------------
// Cursors and presence

function addressFile(directory, address) {
  if (!parseAddress(address)) throw new TypeError('Invalid subscriber address');
  return join(directory, `${address}.json`);
}

function validCursor(value) {
  return typeof value?.identity === 'string' && /^\d+:\d+$/.test(value.identity)
    && Number.isSafeInteger(value.offset) && value.offset >= 0;
}

function readOptionalJson(file, validate, warn) {
  try {
    const snapshot = fileSnapshot(file);
    if (!snapshot) return null;
    const value = JSON.parse(snapshot.text);
    if (value?.schema === SCHEMA && validate(value)) return value;
  } catch { /* A missing or unusable private file has no effect. */ }
  if (warn) console.error(`WARN thread: invalid or unreadable ${warn}; discarded`);
  return null;
}

/** The cursor of a subscriber (`{ schema, subscriber, identity, offset, ts }`), or `null` (absent, or unreadable with a WARN). */
export function loadCursor(paths, subscriber) {
  try {
    if (!privateDirectory(paths.directory, false) || !privateDirectory(paths.cursors, false)) return null;
    return readOptionalJson(addressFile(paths.cursors, subscriber),
      (value) => value.subscriber === subscriber && validCursor(value) && timestamp(value.ts), 'cursor');
  } catch {
    console.error('WARN thread: unreadable cursor; discarded');
    return null;
  }
}

export function saveCursor(paths, subscriber, { identity, offset }) {
  const file = addressFile(paths.cursors, subscriber);
  if (!validCursor({ identity, offset })) throw new TypeError('Invalid thread cursor');
  privateDirectory(paths.directory);
  privateDirectory(paths.cursors);
  replaceJson(file, { schema: SCHEMA, subscriber, identity, offset, ts: stamp() });
}

/** The armed wait of an address (`{ schema, address, session_id, pid, since }`), or `null` when absent, unreadable or its process is dead. */
export function readPresence(paths, address, { pidAlive = pidAliveOnSystem } = {}) {
  try {
    if (!privateDirectory(paths.directory, false) || !privateDirectory(paths.presence, false)) return null;
    const value = readOptionalJson(addressFile(paths.presence, address),
      (entry) => entry.address === address && typeof entry.session_id === 'string' && entry.session_id !== ''
        && positiveInt(entry.pid) && timestamp(entry.since));
    return value && pidAlive(value.pid) ? value : null;
  } catch { return null; }
}

/** Arms a wait: writes the presence of `address` and returns `release()` (idempotent). A second live waiter is `already-waiting`. */
export function writePresence(paths, { address, session_id: sessionId, pid }) {
  const file = addressFile(paths.presence, address);
  if (typeof sessionId !== 'string' || !sessionId || !positiveInt(pid)) throw new TypeError('Invalid wait presence');
  privateDirectory(paths.directory);
  privateDirectory(paths.presence);
  const release = acquireLock(`${file}.lock`, { code: 'already-waiting', waitMs: APPEND_LOCK_WAIT_MS });
  try {
    const previous = readPresence(paths, address);
    if (previous && previous.pid !== pid) throw new ThreadRefusal('already-waiting', `${address} already has an armed wait`);
    replaceJson(file, { schema: SCHEMA, address, session_id: sessionId, pid, since: stamp() });
    const { identity, text } = fileSnapshot(file);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      removeOwned(file, identity, text);
    };
  } finally { release(); }
}

// ---------------------------------------------------------------------------------------------
// Deliveries

const validDelivery = ({ id, to, session_id: sessionId, state } = {}) =>
  typeof id === 'string' && ID_RE.test(id) && parseAddress(to) && typeof sessionId === 'string' && sessionId !== ''
  && ['attempted', 'sent', 'failed'].includes(state);

/** Records the delivery of a message to one recipient: `attempted` before the start, `sent` once confirmed, `failed` otherwise. */
export function appendDelivery(paths, { id, to, session_id: sessionId, state }) {
  const record = { schema: SCHEMA, ts: stamp(), id, to, session_id: sessionId, state };
  if (!validDelivery(record)) throw new ThreadRefusal('message-format', 'Invalid delivery fields or state');
  privateDirectory(paths.directory);
  openPrivate(paths.deliveries, O_WRONLY | O_APPEND | O_CREAT, (fd) => fs.appendFileSync(fd, `${JSON.stringify(record)}\n`));
}

/** The last recorded state of the delivery of a message to a recipient: `none`, `attempted`, `sent` or `failed`. */
export function deliveryState(paths, id, to) {
  if (!privateDirectory(paths.directory, false)) return 'none';
  const snapshot = fileSnapshot(paths.deliveries);
  if (!snapshot) return 'none';
  const records = [];
  for (const raw of snapshot.text.slice(0, snapshot.text.lastIndexOf('\n') + 1).split('\n')) {
    if (!raw.trim()) continue;
    let value = null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.schema === SCHEMA && timestamp(parsed.ts) && validDelivery(parsed)) value = parsed;
    } catch { /* Reported below. */ }
    if (value) records.push(value);
    else console.error('WARN thread: invalid delivery record; discarded line');
  }
  return records.findLast((record) => record.id === id && record.to === to)?.state ?? 'none';
}

// ---------------------------------------------------------------------------------------------
// Session numbers

/** Runs `action` under the exclusive number lock `<directory>/number.lock` (a leaf lock). Refuses with `number-lock-busy`. */
export function withNumberLock(directory, action, { env = process.env, pidAlive } = {}) {
  const waitMs = env.MAGCC_SESSIONS_TEST === '1' ? envInt(env, 'MAGCC_SESSIONS_TEST_NUMBER_LOCK_WAIT_MS', NUMBER_LOCK_WAIT_MS) : NUMBER_LOCK_WAIT_MS;
  const release = acquireLock(join(directory, 'number.lock'), { code: 'number-lock-busy', waitMs, pidAlive });
  try { return action(); } finally { release(); }
}

/** The high mark of the session numbers (`<directory>/number.high`), or `null` when absent or unreadable (with a WARN). */
export function readHighMark(directory) {
  return readOptionalJson(join(directory, 'number.high'),
    (value) => positiveInt(value.high) && timestamp(value.ts), 'session number high mark')?.high ?? null;
}

/** Records the highest number given so far. A rename: a reader sees the old mark or the new one. */
export function writeHighMark(directory, number) {
  if (!positiveInt(number)) throw new TypeError('Invalid session number high mark');
  privateDirectory(directory);
  replaceJson(join(directory, 'number.high'), { schema: SCHEMA, high: number, ts: stamp() });
}
