import { readFileSync, readdirSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

import { promptSuffix as sessionsPromptSuffix } from '../sessions-core.mjs';
import { runSupervisedTurn } from './opencode-run.mjs';

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SESSION_ID = /^ses_[a-z0-9][a-z0-9-]{0,62}$/;
const MODEL = /^[a-z0-9][\w.-]*\/[a-z0-9][\w.:/-]*(?:#[\w.-]+)?$/i;
const SESSION_ENV = 'OPENCODE_SESSION_ID';
const STATES = new Map([
  ['session.execution.started', 'working'],
  ['session.execution.succeeded', 'done'],
  ['session.execution.failed', 'failed'],
  ['session.execution.interrupted', 'stopped'],
  ['permission.asked', 'blocked'],
  ['form.created', 'blocked'],
]);

const validId = (id) => typeof id === 'string' && SESSION_ID.test(id);
const instant = (ts) => typeof ts === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(ts)
  && Number.isFinite(Date.parse(ts));
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const id = 'opencode';
export const provider = 'openai';
export const testedVersions = Object.freeze(['2.5.1']);
export const harnessOptions = Object.freeze([]);

export function callerSessionId(env) {
  try {
    const id = env?.[SESSION_ENV];
    return validId(id) ? id : null;
  } catch {
    return null;
  }
}

export function sessionEnv(sessionId) {
  if (!validId(sessionId)) throw new Error('an OpenCode session id must be ses_<slug>');
  return { [SESSION_ENV]: sessionId };
}

export function sessionIdFromSlug(slug) {
  if (typeof slug !== 'string' || !SLUG.test(slug)) {
    throw new Error('an OpenCode slug must be 1 to 63 lowercase ASCII letters, digits or hyphens, starting with a letter or digit');
  }
  return `ses_${slug}`;
}

export function resumeArgv({ sessionId }) {
  if (!validId(sessionId)) throw new Error('an OpenCode session id must be ses_<slug>');
  return ['opencode', '-s', sessionId];
}

function runArgv({ sessionId, model, prompt, name }) {
  if (!validId(sessionId)) throw new Error('an OpenCode session id must be ses_<slug>');
  if (typeof model !== 'string' || !MODEL.test(model)) throw new Error('OpenCode requires a provider/model identifier');
  if (typeof prompt !== 'string' || prompt === '' || prompt.includes('\0')) throw new Error('invalid OpenCode prompt');
  const argv = ['opencode', 'run', '-s', sessionId, '-m', model];
  if (name !== undefined) argv.push('--title', name);
  if (prompt.startsWith('-')) argv.push('--');
  return [...argv, prompt];
}

export function launchArgv({ name, harnessOptions = [], ...options }) {
  if (harnessOptions.length) throw new Error(`OpenCode does not support ${harnessOptions.join(', ')}`);
  if (typeof name !== 'string' || name === '' || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('invalid OpenCode title');
  return runArgv({ ...options, name });
}

export function turnArgv({ sessionId, cwd, model, prompt }) {
  return runArgv({ sessionId, cwd, model, prompt });
}

export function createSessionArgv({ sessionId, name, cwd, deniedTools }) {
  const permissions = deniedTools.map((action) => ({ action, resource: '*', effect: 'deny' }));
  return ['opencode', 'api', 'POST', '/api/session', '--data',
    JSON.stringify({ id: sessionId, title: name, location: { directory: cwd }, permissions })];
}

export function promptSuffix(options) {
  return sessionsPromptSuffix({ ...options, askCanClose: false });
}

/** Match actual argv fields, not another process whose prompt happens to mention the id. */
export function isAlive(sessionId, { procDir = '/proc', bin = 'opencode' } = {}) {
  if (!validId(sessionId)) return false;
  let pids;
  try {
    pids = readdirSync(procDir);
  } catch {
    return null;
  }
  for (const pid of pids) {
    if (!/^[1-9]\d*$/.test(pid)) continue;
    try {
      const argv = readFileSync(join(procDir, pid, 'cmdline'), 'utf8').replace(/\0$/, '').split('\0');
      if (basename(argv[0]) !== basename(bin)) continue;
      const args = argv.slice(1);
      if ((args.length === 2 && args[0] === '-s' && args[1] === sessionId)
        || (args[0] === 'run' && args[1] === '-s' && args[2] === sessionId)) return true;
    } catch {
      // The process may have exited or may belong to another user.
    }
  }
  return false;
}

function validDetail(event, detail) {
  if (detail === undefined || typeof detail === 'string') return true;
  return event === 'permission.asked' && object(detail) && typeof detail.type === 'string'
    && (detail.tool === undefined || typeof detail.tool === 'string')
    && Object.keys(detail).every((key) => key === 'type' || key === 'tool');
}

/** One bad line never hides other events. Warnings contain line numbers, no event data. */
export function parseEvents(text, { titles = [] } = {}) {
  const entries = [];
  const warnings = [];
  for (const [index, raw] of text.split('\n').entries()) {
    if (!raw.trim()) continue;
    let row;
    try { row = JSON.parse(raw); } catch { /* Report the invalid line below. */ }
    const { ts, event, sessionId, cwd, title, detail, exitCode, sentAt, signal } = object(row) ? row : {};
    const exit = event === 'run.exited';
    const validExit = exit
      ? Number.isSafeInteger(exitCode) && exitCode >= 0 && (sentAt === undefined || instant(sentAt))
        && (signal === undefined || signal === null || typeof signal === 'string')
      : exitCode === undefined && sentAt === undefined && signal === undefined;
    if ((!exit && !STATES.has(event)) || !instant(ts) || !validId(sessionId)
      || typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')
      || (title !== undefined && typeof title !== 'string') || !validDetail(event, detail) || !validExit) {
      warnings.push(`WARN: OpenCode events line ${index + 1} is invalid, dropped`);
      continue;
    }
    const entry = { ts, event, sessionId, cwd };
    if (title !== undefined && titles.includes(title)) entry.title = title;
    if (detail !== undefined) entry.detail = detail;
    if (exit) {
      entry.exitCode = exitCode;
      if (sentAt !== undefined) entry.sentAt = sentAt;
      if (signal !== undefined) entry.signal = signal;
    }
    entries.push(entry);
  }
  return { entries, warnings };
}

/** Server work or a pending question outlives the client that submitted a turn. */
export function activityBySession(entries) {
  const latest = new Map();
  for (const entry of entries) {
    const current = latest.get(entry.sessionId) ?? {};
    const key = entry.event === 'run.exited' ? 'exit' : 'server';
    if (!current[key] || Date.parse(entry.ts) >= Date.parse(current[key].ts)) current[key] = entry;
    latest.set(entry.sessionId, current);
  }
  return new Map(Array.from(latest, ([sessionId, { server, exit }]) => {
    const state = STATES.get(server?.event);
    if (state === 'working' || state === 'blocked' || !exit
      || Date.parse(server?.ts) >= Date.parse(exit.ts)) return [sessionId, state];
    return [sessionId, exit.signal ? 'stopped' : exit.exitCode === 0 ? 'done' : 'failed'];
  }));
}

export function superviseTurn({ argv, sessionId, cwd, journal, env, sentAt = new Date().toISOString(), stdio }) {
  return runSupervisedTurn({ argv, sessionId, cwd, journal, sentAt, stdio, env: { ...env, ...sessionEnv(sessionId) } });
}
