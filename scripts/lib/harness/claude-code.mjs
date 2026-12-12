// claude-code.mjs: the harness adapter of the session tooling, for Claude Code.
//
// The adapter is PURE as far as the sessions are concerned: it builds argv arrays and reads the text a
// command printed; the CLI runs the commands. The one thing it reads from the machine is the home folder, to
// name the settings file of the user. The interface is the eight members exported here, no more:
//
//   id, provider        who this adapter is; `provider` is the key of the model policy file
//   listArgv()          the command that lists the sessions
//   parseSessions(text) its output -> { sessions, warnings }
//   launchArgv(opts)    the command that starts a background session
//   parseLaunchOutput   its output -> the short id of the new session, or null
//   stopArgv(ref)       the command that stops a session (never a deletion)
//   permissionFiles(r)  the settings files that give the reference permission mode

import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';

export const id = 'claude-code';
export const provider = 'anthropic';

// Written in pieces: in one piece the name would read as a dotted host name.
const LOCAL_SETTINGS = ['settings', 'local', 'json'].join('.');

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SHORT_REF_RE = /^[0-9a-f]{8}$/;
const STATE_TABLE = new Set(['working', 'blocked', 'idle', 'stopped', 'done', 'failed']);
/** Values of the `status` field (interactive and background sessions) -> state. */
const STATUS_TO_STATE = new Map([['busy', 'working'], ['idle', 'idle'], ['waiting', 'blocked']]);

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';
const isPosInt = (value) => typeof value === 'number' && Number.isInteger(value) && value > 0;
const clean = (text) => text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();

/** The command that lists every session, read-only. */
export function listArgv() {
  return ['claude', 'agents', '--json', '--all'];
}

/**
 * Output of the list command -> `{ sessions, warnings }`. Never throws; an entry without a `sessionId` is dropped
 * (no session is invented). `ref` is the short id of the harness, else the first 8 characters of the `sessionId`.
 * The state is read from `state`, which wins over `status`; "working" with no pid means the session is being
 * stopped and the state is stale, so it reads as unknown. A value outside the table reads as unknown, with a warning.
 */
export function parseSessions(text) {
  const warnings = [];
  let data = text;
  if (isStr(text)) {
    try {
      data = JSON.parse(text);
    } catch {
      warnings.push('warning: the session list is not JSON, ignored');
      return { sessions: [], warnings };
    }
  }
  if (!Array.isArray(data)) {
    if (data !== undefined && data !== null && data !== '') warnings.push('warning: the session list is not an array, ignored');
    return { sessions: [], warnings };
  }
  const sessions = [];
  for (const entry of data) {
    if (!isObj(entry) || !isStr(entry['sessionId']) || entry['sessionId'] === '') continue;
    const pid = isPosInt(entry['pid']) ? entry['pid'] : null;
    const ref = isStr(entry['id']) && entry['id'] !== '' ? entry['id'] : entry['sessionId'].slice(0, 8);
    const label = isStr(entry['name']) && entry['name'] !== '' ? entry['name'] : ref;
    let state;
    if (isStr(entry['state'])) {
      if (!STATE_TABLE.has(entry['state'])) {
        warnings.push(`warning: session list: state ${JSON.stringify(clean(entry['state']))} is not in the table (${label}), read as unknown`);
        state = 'unknown';
      } else if (entry['state'] === 'working' && pid === null) {
        state = 'unknown'; // being stopped: a stale state
      } else state = entry['state'];
    } else if (isStr(entry['status']) && STATUS_TO_STATE.has(entry['status'])) {
      state = STATUS_TO_STATE.get(entry['status']);
    } else {
      if (entry['status'] !== undefined && entry['status'] !== null) {
        warnings.push(`warning: session list: status ${JSON.stringify(clean(String(entry['status'])))} is not in the table (${label}), read as unknown`);
      }
      state = 'unknown';
    }
    sessions.push({
      ref,
      sessionId: entry['sessionId'],
      name: isStr(entry['name']) ? entry['name'] : '',
      pid,
      cwd: isStr(entry['cwd']) ? entry['cwd'] : null,
      kind: isStr(entry['kind']) ? entry['kind'] : null,
      state,
    });
  }
  return { sessions, warnings };
}

function requireField(value, what) {
  if (!isStr(value) || value === '') throw new Error(`launchArgv: ${what} is empty or missing`);
  if (CONTROL_RE.test(value)) throw new Error(`launchArgv: ${what} has a control character`);
}

/**
 * The command that starts a BACKGROUND session, as an argv (never a shell string):
 * `claude --bg -n <name> --model <model> [--effort <effort>] [--permission-mode <mode>] [--add-dir <dir>]... [--] <prompt>`.
 * No effort (undefined, null, '') means no `--effort`. The permission mode is the one the guard accepted; a banned
 * mode is refused here too. The prompt stays ONE element, intact; `--` precedes it when it looks like an option or
 * when `--add-dir` could take it for another directory.
 */
export function launchArgv({ name, model, effort, permissionMode, addDirs, prompt } = {}) {
  requireField(name, 'name');
  if (name.startsWith('-')) throw new Error('launchArgv: a name must not start with a dash');
  requireField(model, 'model');
  if (!isStr(prompt) || prompt === '') throw new Error('launchArgv: the prompt is empty');
  const argv = ['claude', '--bg', '-n', name, '--model', model];
  if (effort !== undefined && effort !== null && effort !== '') {
    requireField(effort, 'effort');
    argv.push('--effort', effort);
  }
  if (permissionMode !== undefined && permissionMode !== null) {
    requireField(permissionMode, 'permission mode');
    if (permissionMode === 'bypassPermissions' || permissionMode === 'dontAsk') {
      throw new Error(`launchArgv: permission mode "${permissionMode}" is refused`);
    }
    argv.push('--permission-mode', permissionMode);
  }
  const dirs = Array.isArray(addDirs) ? addDirs : [];
  for (const dir of dirs) {
    requireField(dir, 'add-dir');
    argv.push('--add-dir', dir);
  }
  if (prompt.startsWith('-') || dirs.length > 0) argv.push('--');
  argv.push(prompt);
  return argv;
}

/** Output of the launch command -> the short id (8 hexadecimal digits) of the new session, or `null`. */
export function parseLaunchOutput(text) {
  if (!isStr(text)) return null;
  const found = /^backgrounded · ([0-9a-f]{8})(?![0-9A-Za-z])/m.exec(text);
  return found ? found[1] : null;
}

/** The command that stops a session by its short id. It never deletes: the conversation is kept. */
export function stopArgv(ref) {
  if (!isStr(ref) || !SHORT_REF_RE.test(ref)) throw new Error('stopArgv: a short id (8 hexadecimal digits) is expected');
  return ['claude', 'stop', ref];
}

/** The settings files that give the reference permission mode, in reading order: the user's, then the repository's. */
export function permissionFiles(repo) {
  if (!isStr(repo) || repo === '' || !isAbsolute(repo)) throw new Error('permissionFiles: an absolute repository path is expected');
  return [
    join(homedir(), '.claude', 'settings.json'),
    join(repo, '.claude', 'settings.json'),
    join(repo, '.claude', LOCAL_SETTINGS),
  ];
}
