// Shared helper for the session registry: where the entries live and how they are written.
// One JSON file per session, `<key>.json`, in MAGCC_SESSIONS_DIR (default: ~/.magcc/sessions).
// The key is the session id with every character outside [A-Za-z0-9_-] replaced by "_", so a
// hostile id such as "../../x" can never leave the folder.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** The registry folder; read again at every call. An empty variable counts as not set. */
export function sessionsDir() {
  const { env } = process;
  return env['MAGCC_SESSIONS_DIR'] || join(homedir(), '.magcc', 'sessions');
}

export function sanitizeSessionId(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_');
}

export function sessionEntryPath(sessionId) {
  return join(sessionsDir(), `${sanitizeSessionId(sessionId)}.json`);
}

/** Tolerant read: a missing, unreadable or invalid file gives `undefined`, never a throw. */
function readEntryTolerant(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Atomic write: a uniquely named neighbour file, then a rename (same folder, same filesystem). */
function atomicWrite(path, content) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(16).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    renameSync(tmp, path);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

/**
 * Read-modify-write of one session entry, fail-open.
 * `mutate(prev)` gets the parsed entry (`undefined` when absent or unreadable) and returns the
 * entry to write; `undefined` or `null` means "write nothing". Never throws: the hooks that call
 * this must not make the session fail.
 */
export function updateSessionEntry(sessionId, mutate) {
  try {
    const path = sessionEntryPath(sessionId);
    const next = mutate(readEntryTolerant(path));
    if (next === undefined || next === null) return;
    atomicWrite(path, `${JSON.stringify(next, null, 2)}\n`);
  } catch {
    // Swallowed on purpose (I/O error, throwing mutator).
  }
}
