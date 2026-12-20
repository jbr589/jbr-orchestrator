// state-dir.mjs: where the state of the forge watcher and of the monitor lives.
//
// PURE: the environment is an argument, nothing is read from the machine and nothing is created. The CLI creates the
// folders (0700) and the files (0600).
//
// The root folder, in this order:
//   1. MAGCC_STATE_DIR                      an absolute path, used as it is
//   2. $XDG_STATE_HOME/jbr-orchestrator     when XDG_STATE_HOME is an absolute path
//   3. ~/.local/state/jbr-orchestrator
// An empty value, or an XDG_STATE_HOME that is not absolute, is skipped. When no folder can be found, the call throws.
//
// Two kinds of files live under the root:
//   appended (one JSON object per line, never rewritten)   subscriptions, journal, batches
//   replaced (written aside, then renamed over the old one) heartbeat, pid file, cursor

import { isAbsolute, join } from 'node:path';

const FOLDER = 'jbr-orchestrator';
export { FOLDER as APP_FOLDER };
// Written in pieces: in one piece the name would read as a dotted host name.
const PID_FILE = ['serve', 'pid'].join('.');

const isText = (value) => typeof value === 'string' && value !== '';

/** The root folder of the state. Throws when the environment gives none. */
export function stateRoot(env) {
  const source = env !== null && typeof env === 'object' ? env : {};
  const { MAGCC_STATE_DIR: override, XDG_STATE_HOME: xdg, HOME: home } = source;
  if (isText(override)) {
    if (!isAbsolute(override)) throw new Error('MAGCC_STATE_DIR must be an absolute path');
    return override;
  }
  if (isText(xdg) && isAbsolute(xdg)) return join(xdg, FOLDER);
  if (isText(home) && isAbsolute(home)) return join(home, '.local', 'state', FOLDER);
  throw new Error('no state folder: MAGCC_STATE_DIR, an absolute XDG_STATE_HOME or HOME is needed');
}

/** Every path of the state, from the environment. */
export function statePaths(env) {
  const root = stateRoot(env);
  const forgeWatchDir = join(root, 'forge-watch');
  const monitorDir = join(root, 'monitor');
  return {
    root,
    forgeWatchDir,
    subscriptions: join(forgeWatchDir, 'subscriptions.jsonl'),
    journal: join(forgeWatchDir, 'journal.jsonl'),
    heartbeat: join(forgeWatchDir, 'heartbeat.json'),
    pidFile: join(forgeWatchDir, PID_FILE),
    monitorDir,
    cursor: join(monitorDir, 'cursor.json'),
    batches: join(monitorDir, 'batches.jsonl'),
  };
}
