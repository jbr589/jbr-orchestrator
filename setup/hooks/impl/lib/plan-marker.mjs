// Shared helper for the plan-gate chain: where the "plan command was invoked" marker lives
// and how fresh it must be. One marker file per session, so that two parallel sessions on the
// same machine never unlock each other. The marker is dropped by a command that drafts or runs
// a plan; the list of those commands lives in the two detectors (plan-prompt-detect,
// plan-skill-detect).
//
// The marker folder is injectable (`dir`, default: the OS temp folder, hence `TMPDIR`) so
// that tests never touch the real one.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';

/** A marker younger than this unlocks the gate. */
export const WINDOW_MS = 30 * 60 * 1000;

function sessionId(payload) {
  return String(payload?.session_id || process.ppid);
}

/** Legacy filename key used by the session registry. */
export function deriveSessionKey(payload) {
  return sessionId(payload).replace(/[^A-Za-z0-9_-]/g, '_');
}

function privateMarkerDir(dir) {
  const uid = process.getuid?.();
  const user = uid ?? createHash('sha256').update(homedir()).digest('hex').slice(0, 16);
  const path = join(dir, `.magcc-plan-markers-${user}`);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const info = lstatSync(path);
  if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))) {
    throw new Error('the plan marker directory is not private');
  }
  return path;
}

function markerSecret(dir) {
  const path = join(dir, 'key');
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size !== 32) throw new Error('invalid plan marker key');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const temp = join(dir, randomBytes(16).toString('hex'));
    writeFileSync(temp, randomBytes(32), { flag: 'wx', mode: 0o600 });
    try {
      // Publish a complete key without replacing a key another hook just installed.
      linkSync(temp, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      unlinkSync(temp);
    }
  }
  return readFileSync(path);
}

/** Exact path of the marker file of a session. */
export function markerPath(payload, dir = tmpdir()) {
  const folder = privateMarkerDir(dir);
  const key = createHmac('sha256', markerSecret(folder)).update(sessionId(payload)).digest('hex');
  return join(folder, `.plan-ack-${key}`);
}

export function writeMarker(payload, dir) {
  const marker = markerPath(payload, dir);
  const temp = join(dirname(marker), randomBytes(16).toString('hex'));
  writeFileSync(temp, '', { flag: 'wx', mode: 0o600 });
  try {
    // Replace the directory entry atomically; do not open the old marker for writing.
    renameSync(temp, marker);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}
