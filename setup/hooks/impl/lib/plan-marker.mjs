// Shared helper for the plan-gate chain: where the "plan command was invoked" marker lives
// and how fresh it must be. One marker file per session, so that two parallel sessions on the
// same machine never unlock each other. The marker is dropped by a command that drafts or runs
// a plan; the list of those commands lives in the two detectors (plan-prompt-detect,
// plan-skill-detect).
//
// The marker folder is injectable (`dir`, default: the OS temp folder, hence `TMPDIR`) so
// that tests never touch the real one.

import { join } from 'node:path';
import { tmpdir } from 'node:os';

/** A marker younger than this unlocks the gate. */
export const WINDOW_MS = 30 * 60 * 1000;

/** Session key: the harness `session_id` when present, else the parent process id. */
export function deriveSessionKey(payload) {
  const raw = payload && payload.session_id ? String(payload.session_id) : String(process.ppid);
  // The key becomes part of a file name: keep it to a safe alphabet.
  return raw.replace(/[^A-Za-z0-9_-]/g, '_');
}

/** Exact path of the marker file of a session. */
export function markerPath(payload, dir = tmpdir()) {
  return join(dir, '.plan-ack-' + deriveSessionKey(payload));
}
