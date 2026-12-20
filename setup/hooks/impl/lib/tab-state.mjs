import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

const APP_FOLDER = ['jbr', 'orchestrator'].join('-');
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const STATE_OPTION = /^@[A-Za-z0-9_-]+$/;
const TMUX_KEYS = new Set(['server', 'session', 'envAllow', 'envStrip', 'style']);
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const envNames = (value) => value === undefined || (Array.isArray(value) && value.every((name) => matches(ENV_NAME, name)));

// Only the tmux settings are needed here. Keep the emitted hook independent
// of the sessions CLI so it also works when installed on its own.
function stateOption(config, server) {
  const tmux = config?.tmux;
  if (config?.schemaVersion !== 1 || !object(tmux) || !matches(NAME, tmux.server) || tmux.server !== server
    || Object.keys(tmux).some((key) => !TMUX_KEYS.has(key))
    || (tmux.session !== undefined && !matches(NAME, tmux.session))
    || !envNames(tmux.envAllow) || !envNames(tmux.envStrip)) return null;
  if (tmux.style !== undefined && (!object(tmux.style) || Object.keys(tmux.style).some((key) => key !== 'stateOption')
    || (tmux.style.stateOption !== undefined && !matches(STATE_OPTION, tmux.style.stateOption)))) return null;
  return tmux.style?.stateOption ?? '@orchestrator_state';
}

export function setTabState(state, env = process.env) {
  try {
    const { TMUX, TMUX_PANE, MAGCC_SESSIONS_CONFIG, XDG_CONFIG_HOME } = env;
    const socket = /^(.*),[1-9]\d*,\d+$/.exec(TMUX ?? '')?.[1];
    if (!socket || !isAbsolute(socket) || !/^%\d+$/.test(TMUX_PANE ?? '') || !['working', 'done'].includes(state)) return;
    const configHome = XDG_CONFIG_HOME && isAbsolute(XDG_CONFIG_HOME) ? XDG_CONFIG_HOME : join(homedir(), '.config');
    const file = MAGCC_SESSIONS_CONFIG || join(configHome, APP_FOLDER, 'sessions.json');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
    const option = stateOption(JSON.parse(text), basename(socket));
    if (!option) return;
    spawnSync('tmux', ['-S', socket, 'set-option', '-w', '-t', TMUX_PANE, option, state], {
      env, stdio: 'ignore', timeout: 2000, shell: false,
    });
  } catch {
    // A missing file, unavailable server or bad environment never blocks a turn.
  }
}
