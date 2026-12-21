// claude-code.mjs: the harness adapter of the session tooling, for Claude Code.
//
// The CLI runs the prepared commands. The adapter interprets the harness's
// session list, settings, process cards and interactive exit prompt.

import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, isAbsolute } from 'node:path';

export const id = 'claude-code';
export const provider = 'anthropic';

/** Identity supplied by the harness to commands run by the current session. */
export function callerSessionId(env) {
  try {
    const value = env?.CLAUDE_CODE_SESSION_ID;
    return typeof value === 'string' && !CONTROL_RE.test(value) ? value.trim() || null : null;
  } catch {
    return null;
  }
}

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
export function launchArgv({ name, model, effort, permissionMode, addDirs, prompt, harnessOptions = [], deniedTools = [], interactive = false } = {}) {
  requireField(name, 'name');
  if (name.startsWith('-')) throw new Error('launchArgv: a name must not start with a dash');
  requireField(model, 'model');
  if (!isStr(prompt) || prompt === '') throw new Error('launchArgv: the prompt is empty');
  const argv = ['claude', ...(interactive ? [] : ['--bg']), '-n', name, '--model', model];
  if (harnessOptions.includes('chrome')) argv.push('--chrome');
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
  if (deniedTools.length > 0) argv.push(`--disallowedTools=${deniedTools.join(',')}`);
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

const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const HEADS_UP = /^[^\S\n]*(?:[│┃║▎][^\S\n]*)?(?:Heads up|You should know)(?::|[^\S\n]*[│┃║]?[^\S\n]*$)/m;

function updateDim(params, dim) {
  const codes = params.split(';');
  for (let i = 0; i < codes.length; i++) {
    const code = Number(codes[i]);
    if (code === 38 || code === 48 || code === 58) {
      if (codes[i + 1] === '5') i += 2;
      else if (codes[i + 1] === '2') i += 4;
    } else if (code === 0 || code === 22) dim = false;
    else if (code === 2) dim = true;
  }
  return dim;
}

/** Return keys only when the latest input line is empty or contains only a dim suggestion. */
export function exitSteps(screen) {
  if (!isStr(screen)) return [];
  const headsUp = HEADS_UP.test(screen.replace(CSI, ''));
  const prompt = screen.split('\n').findLast((line) => /^\s*❯(?:\s|$)/u.test(line.replace(CSI, '')));
  if (prompt === undefined) return headsUp ? ['Escape'] : [];
  let dim = false;
  let seenPrompt = false;
  for (const token of prompt.matchAll(/\x1b\[([0-9;:]*)m|([\s\S])/gu)) {
    const [, params, char] = token;
    if (params !== undefined) dim = updateDim(params, dim);
    else if (char === '\x1b') return [];
    else if (!seenPrompt) seenPrompt = char === '❯';
    else if (!/\s/u.test(char) && !dim) return [];
  }
  return [...(headsUp ? ['Escape'] : []), '/exit', 'Enter'];
}

/** Match an exact id and the process birth from the card; reused pids do not identify a session. */
export function readSessionCard(sessionId, {
  home = homedir(), procDir = '/proc', bin = 'claude', files,
  readCard = (file) => readFileSync(join(home, '.claude', 'sessions', file), 'utf8'),
  readProc = (pid, file) => readFileSync(join(procDir, String(pid), file), 'utf8'),
} = {}) {
  if (!isStr(sessionId) || !sessionId) return null;
  try {
    files ??= readdirSync(join(home, '.claude', 'sessions'));
  } catch {
    return null;
  }
  let found = null;
  for (const file of files) {
    const match = /^([1-9]\d*)\.json$/.exec(file);
    if (!match || !Number.isSafeInteger(Number(match[1]))) continue;
    const pid = Number(match[1]);
    try {
      const card = JSON.parse(readCard(file));
      if (!isObj(card) || card.sessionId !== sessionId || (card.pid !== undefined && card.pid !== pid)
        || !isStr(card.cwd) || !isAbsolute(card.cwd)
        || !isStr(card.procStart) || !/^[1-9]\d*$/.test(card.procStart)) continue;
      if (basename(readProc(pid, 'cmdline').split('\0')[0]) !== basename(bin)) continue;
      const stat = readProc(pid, 'stat');
      const end = stat.lastIndexOf(')');
      if (end < 0) continue;
      const [state, ...fields] = stat.slice(end + 1).trim().split(/\s+/);
      if (['Z', 'X'].includes(state) || fields[18] !== card.procStart) continue;
      if (found) return null;
      found = { ...card, pid };
    } catch {
      // An unreadable or stale card does not identify a live process.
    }
  }
  return found;
}
