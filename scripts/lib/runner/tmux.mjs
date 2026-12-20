import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTmuxIdentity } from '../sessions-core.mjs';

const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const WINDOW_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PANE_ID = /^%\d+$/;
const STATE_OPTION = /^@[A-Za-z0-9_-]+$/;
const PANE_FORMAT = '#{window_id} #{pane_id} #{pane_pid} #{pid} #{start_time}';
const START_FORMAT = '#{pid} #{start_time}';
const BASE_ENV = [
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'TMUX_TMPDIR',
];
const RESUME_MAX_AGE = 48 * 60 * 60 * 1000;
const PANE_SCRIPT = fileURLToPath(new URL('./tmux-pane.mjs', import.meta.url));
const FINISHED = new Set(['done', 'failed', 'closed']);
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const positiveInt = (value) => Number.isSafeInteger(value) && value > 0;
const literal = (arg) => arg.replace(/;$/, '\\;');

export const DEFAULT_STATE_OPTION = '@orchestrator_state';
export const CAPTURE_LINES_MAX = 2000;

export function childEnv(env, { envAllow = [], envStrip = [] } = {}) {
  const allowed = new Set([...BASE_ENV, ...envAllow]);
  const stripped = ['CLAUDE', 'OPENCODE', 'MAGCC_', ...envStrip];
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => typeof value === 'string'
    && allowed.has(key) && !stripped.some((prefix) => key.startsWith(prefix))));
}

export function tmuxArgv(socket, ...args) {
  if (!matches(NAME, socket)) throw new Error('invalid tmux server name');
  const argv = ['tmux', '-L', socket, ...args];
  if (!argv.every((arg) => typeof arg === 'string' && !arg.includes('\0'))) throw new Error('invalid tmux argument');
  if (argv.reduce((size, arg) => size + Buffer.byteLength(arg) + 1, 0) > 8192) {
    throw new Error('tmux argv exceeds 8192 bytes');
  }
  return argv;
}

function sessionTarget(session) {
  if (!matches(NAME, session)) throw new Error('invalid tmux session name');
  return `=${session}`;
}

export function serverOptionsArgv(socket, { session, style } = {}) {
  const state = style?.stateOption ?? DEFAULT_STATE_OPTION;
  if (!matches(STATE_OPTION, state)) throw new Error('invalid tmux state option');
  const badge = `#{?#{==:#{${state}},working},●,#{?#{==:#{${state}},done},✓,·}}`;
  const target = sessionTarget(session);
  return tmuxArgv(socket, 'set-option', '-t', target, 'status-interval', '2',
    ';', 'set-option', '-gw', 'window-status-format', ` ${badge} #I:#W `,
    ';', 'set-option', '-gw', 'window-status-current-format', ` #[reverse]${badge} #I:#W#[default] `);
}

function parsePane(socket, text) {
  const row = /^(@\d+) (%\d+) ([1-9]\d*) ([1-9]\d*) ([1-9]\d*)$/.exec(text.trim());
  if (!row || !positiveInt(Number(row[3]))) return null;
  const tmux = parseTmuxIdentity({
    socket, window_id: row[1], pane_id: row[2], server_pid: Number(row[4]), server_started: Number(row[5]),
  });
  return tmux && { tmux, panePid: Number(row[3]) };
}

export function sameWindow(left, right) {
  return left && right && Object.keys(left).every((key) => left[key] === right[key]);
}

export function attachArgv({ server, session }) {
  return tmuxArgv(server, 'attach', '-t', sessionTarget(session));
}

export function exitKeyArgv(identity, key, panePid) {
  const tmux = parseTmuxIdentity(identity);
  if (!tmux || !['Escape', '/exit', 'Enter'].includes(key)) throw new Error('invalid tmux exit step or target');
  const { socket, window_id, pane_id, server_pid, server_started } = tmux;
  if (panePid !== undefined && !positiveInt(panePid)) throw new Error('invalid tmux pane process');
  const processFormat = panePid === undefined ? '' : ' #{pane_pid}';
  const processValue = panePid === undefined ? '' : ` ${panePid}`;
  const guard = `#{==:#{pid} #{start_time} #{pane_id} #{pane_dead}${processFormat},${server_pid} ${server_started} ${pane_id} 0${processValue}}`;
  const keys = key === '/exit' ? '-l /exit' : key;
  return tmuxArgv(socket, 'if-shell', '-F', '-t', window_id, guard,
    `send-keys -t ${window_id} ${keys}`, 'display-message -p "Claude exit target changed"');
}

function discard(file) {
  try { rmSync(file, { force: true }); } catch { /* A launch file that cannot be removed is not worth masking the cause. */ }
}

function launchRefusal(reason) {
  return Object.assign(new Error(`cannot write the tmux launch file: ${reason}`), { refusal: 'launch-file-unwritable' });
}

/**
 * Write the per-window launch file (arguments and environment, mode 0600) under `launchDir`.
 * The pane reads then deletes it, so neither the prompt nor the environment values travel in the tmux argv.
 */
function writeLaunchFile(launchDir, content) {
  if (typeof launchDir !== 'string' || !isAbsolute(launchDir)) throw launchRefusal('no state folder is available');
  const file = join(launchDir, `${randomUUID()}.json`);
  try {
    mkdirSync(launchDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(content), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    discard(file);
    throw launchRefusal(error?.code ?? 'write failed');
  }
  return file;
}

export function createRunner(config, { env = process.env, spawn = spawnSync, launchDir } = {}) {
  const { server, session } = config;
  const target = sessionTarget(session);
  const cleanEnv = childEnv(env, config);
  const run = ([file, ...args]) => {
    const result = spawn(file, args, { env: cleanEnv, encoding: 'utf8', timeout: 5000, shell: false });
    return { code: result.status, out: result.stdout ?? '', err: result.stderr ?? '' };
  };
  const command = (...args) => run(tmuxArgv(server, ...args));
  const snapshot = () => {
    const result = command('display-message', '-p', START_FORMAT, ';', 'list-windows', '-a', '-F', '#{window_id} #{window_name}');
    if (/no server running|error connecting to .*No such file or directory/i.test(result.err)) return false;
    if (result.code !== 0) return null;
    const [header, ...lines] = result.out.trimEnd().split('\n');
    const birth = /^([1-9]\d*) ([1-9]\d*)$/.exec(header);
    if (!birth || !birth.slice(1).every((part) => positiveInt(Number(part)))) return null;
    const windows = new Map();
    for (const line of lines) {
      const match = /^(@\d+) (.*)$/.exec(line);
      if (!match) return null;
      windows.set(match[1], match[2]);
    }
    return { server_pid: Number(birth[1]), server_started: Number(birth[2]), windows };
  };
  return {
    server, snapshot,
    /** Check, before anything is recorded, that a launch file can be written. */
    prepareLaunch() {
      const probe = writeLaunchFile(launchDir, {});
      discard(probe);
    },
    openWindow({ name, cwd, argv, identityEnv }) {
      if (!matches(WINDOW_NAME, name) || typeof cwd !== 'string' || !isAbsolute(cwd) || /[\u0000-\u001f\u007f]/.test(cwd)
        || !Array.isArray(argv) || !argv[0]) throw new Error('invalid tmux window name, directory or command');
      const { envAllow, envStrip } = config;
      const [program, ...rest] = argv;
      if (![program, ...rest].every((arg) => typeof arg === 'string' && !arg.includes('\0'))) throw new Error('invalid tmux argument');
      const { TERM: _term, ...paneEnv } = cleanEnv;
      const file = writeLaunchFile(launchDir, { envAllow, envStrip, identityEnv, env: paneEnv, args: rest });
      const args = ['-d', '-P', '-F', PANE_FORMAT, '-n', name, '-c', literal(cwd.replaceAll('#', '##')),
        '--', process.execPath, PANE_SCRIPT, literal(file), literal(program)];
      try {
        const window = tmuxArgv(server, 'new-window', '-t', `${target}:`, ...args);
        const first = tmuxArgv(server, '-f', '/dev/null', 'new-session', '-E', '-s', session, ...args);
        const style = serverOptionsArgv(server, config);
        const hasSession = command('has-session', '-t', target);
        const result = hasSession.code === 0 ? run(window) : run(first);
        const pane = result.code === 0 && parsePane(server, result.out);
        if (!pane) throw new Error('could not create and identify the tmux window');
        run(style);
        return pane;
      } catch (error) {
        discard(file);
        throw error;
      }
    },
    pane(paneId) {
      if (!matches(PANE_ID, paneId)) return null;
      const result = command('display-message', '-p', '-t', paneId, PANE_FORMAT);
      return result.code === 0 ? parsePane(server, result.out) : null;
    },
    capture(identity, { lines, escapes = false } = {}) {
      const tmux = parseTmuxIdentity(identity);
      if (!tmux || tmux.socket !== server) throw new Error('window is on a different tmux server');
      const args = ['capture-pane', '-p', '-t', tmux.pane_id];
      if (escapes) args.push('-e');
      if (lines !== undefined) args.push('-J', '-S', `-${lines}`);
      return command(...args);
    },
    sendExitKey(identity, key, panePid) {
      if (identity.socket !== server) return false;
      const result = run(exitKeyArgv(identity, key, panePid));
      return result.code === 0 && result.out.trim() === '';
    },
  };
}

/** Select recent unclosed sessions whose recorded server no longer exists. */
export function resumeSelection(lines, { socket, now, snapshot, isAlive, worktreeExists }) {
  const sessions = new Map();
  for (const [index, line] of lines.entries()) {
    const { sessionId } = line;
    if (!sessionId) continue;
    if (line.event === 'launched') {
      sessions.set(sessionId, { launched: line, index: -1, closed: false, finished: -1 });
    }
    const session = sessions.get(sessionId);
    if (!session) continue;
    if (line.event === 'window') {
      const tmux = parseTmuxIdentity(line.tmux);
      if (tmux) Object.assign(session, { window: line, tmux, index });
    } else if (line.event === 'closed') session.closed = true;
    else if (line.event === 'state' && FINISHED.has(line.state)) session.finished = index;
  }
  const candidates = [];
  const excluded = [];
  for (const { launched, window, tmux, index, closed, finished } of sessions.values()) {
    if (!window) continue;
    const { name, sessionId, worktree, harness = 'claude-code' } = launched;
    const entry = { name, sessionId, worktree, harness, tmux, windowAt: window.ts };
    let reason = null;
    if (closed) reason = 'closed';
    else if (tmux.socket !== socket || snapshot === null) reason = 'window-unverified';
    else if (snapshot && tmux.server_pid === snapshot.server_pid && tmux.server_started === snapshot.server_started) {
      reason = snapshot.windows.has(tmux.window_id) ? 'already-alive' : 'server-still-alive';
    } else if (isAlive(entry) !== false) reason = 'session-not-proven-dead';
    else if (finished > index) reason = 'finished';
    else if (!(Number(now) - Date.parse(window.ts) < RESUME_MAX_AGE)) reason = 'window-too-old';
    else if (typeof worktree !== 'string' || !worktreeExists(worktree)) reason = 'worktree-missing';
    if (reason) excluded.push({ ...entry, reason });
    else candidates.push(entry);
  }
  const byAge = (a, b) => Date.parse(a.windowAt) - Date.parse(b.windowAt);
  return { candidates: candidates.sort(byAge), excluded: excluded.sort(byAge) };
}
