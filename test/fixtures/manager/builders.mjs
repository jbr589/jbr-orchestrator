// Shared helpers of the manager judges (test/manager-*.test.mjs). Not a test file: it holds no test.
//
// The three modules under judgment are imported DYNAMICALLY, so that a module that does not exist yet (or a function
// that is not exported yet) fails each judge with a readable message instead of crashing the whole test file. The
// original cause is kept in the message and in `cause`; nothing is swallowed.
//
// Replay: MAGCC_JUDGE_MANAGER_CORE, MAGCC_JUDGE_MANAGER_COLLECT and MAGCC_JUDGE_MANAGER_SCRIPT judge another
// implementation of the same contract (a throw-away reference, for instance).
//
// Every host in the fixtures is example.com, every repository is org/alpha, org/beta, ...; the home folder of the
// fixtures is /srv/u1.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FIXTURES = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(FIXTURES, '..', '..', '..');

export const CORE_FILE = process.env['MAGCC_JUDGE_MANAGER_CORE'] ? resolve(process.env['MAGCC_JUDGE_MANAGER_CORE']) : join(ROOT, 'scripts', 'lib', 'manager-core.mjs');
export const COLLECT_FILE = process.env['MAGCC_JUDGE_MANAGER_COLLECT'] ? resolve(process.env['MAGCC_JUDGE_MANAGER_COLLECT']) : join(ROOT, 'scripts', 'lib', 'manager-collect.mjs');
export const SCRIPT_FILE = process.env['MAGCC_JUDGE_MANAGER_SCRIPT'] ? resolve(process.env['MAGCC_JUDGE_MANAGER_SCRIPT']) : join(ROOT, 'scripts', 'manager.mjs');

// ---------------------------------------------------------------------------------------------
// Constants written HERE, never read from the code under test

export const NOW = Date.parse('2026-12-17T12:00:00Z');
export const DAY = 86_400_000;
export const HOME = '/srv/u1';
export const ALPHA = '/srv/u1/src/alpha';
export const iso = (ms) => new Date(ms).toISOString();
export const clone = (value) => JSON.parse(JSON.stringify(value));

export const fixture = (name) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));

// ---------------------------------------------------------------------------------------------
// Loading

const loaded = new Map();

function load(file, label) {
  if (!loaded.has(file)) {
    loaded.set(file, import(pathToFileURL(file).href).catch((cause) => {
      throw new Error(`${label} cannot be loaded: ${cause?.code ?? cause?.name}: ${cause?.message}`, { cause });
    }));
  }
  return loaded.get(file);
}

async function exported(file, label, name) {
  const mod = await load(file, label);
  assert.equal(typeof mod[name], 'function', `${label} does not export the function ${name}`);
  return mod[name];
}

export const coreFn = (name) => exported(CORE_FILE, 'scripts/lib/manager-core.mjs', name);
export const collectFn = (name) => exported(COLLECT_FILE, 'scripts/lib/manager-collect.mjs', name);
export const coreModule = () => load(CORE_FILE, 'scripts/lib/manager-core.mjs');

// ---------------------------------------------------------------------------------------------
// Assertions

/** Every key of `expected` is in `actual` with the same value (objects are compared recursively, arrays exactly). */
export function assertMatch(actual, expected, path = 'value') {
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    assert.ok(actual !== null && typeof actual === 'object', `${path}: an object is expected, got ${JSON.stringify(actual)}`);
    for (const key of Object.keys(expected)) assertMatch(actual[key], expected[key], `${path}[${key}]`);
    return;
  }
  assert.deepStrictEqual(actual, expected, `${path}`);
}

export function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Derivation

/** `deriveReport` with the console watched: the core is pure and prints nothing. */
export async function derive(collect, { now = NOW, ...options } = {}) {
  const deriveReport = await coreFn('deriveReport');
  const calls = [];
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const channel of Object.keys(saved)) console[channel] = (...args) => calls.push(args.map(String).join(' '));
  try {
    return deriveReport(collect, now, options);
  } finally {
    Object.assign(console, saved);
    assert.deepEqual(calls, [], 'the core must not print');
  }
}

export const kindsOf = (report) => report.findings.map((finding) => finding['kind']);
export const ofKind = (report, kind) => report.findings.filter((finding) => finding['kind'] === kind);
export const ofRole = (report, role) => report.findings.filter((finding) => finding['role'] === role);

// ---------------------------------------------------------------------------------------------
// Collect builders

export const base = () => fixture('collect-base');
export const fleet = () => fixture('collect-fleet');

export const WT_DONE = Object.freeze({
  path: '/srv/u1/wt/alpha-done',
  branch: 'feat/done',
  head: 'd0d0d0d',
  prunable: false,
  lastActivityAt: iso(NOW - 47 * DAY),
  status: [],
});

/** A `--forge` collection with one linked worktree whose branch is proved merged. */
export function forgeScenario(worktree = WT_DONE, factsOver = {}) {
  const collect = base();
  collect.forge = true;
  collect.repos[0].worktrees = [clone(worktree)];
  collect.repos[0].forgeFacts = {
    ok: true,
    error: null,
    openChanges: [],
    defaultPipeline: { status: 'success', url: 'https://example.com/org/alpha/-/pipelines/1' },
    mergedBranches: ['feat/done'],
    ...factsOver,
  };
  return collect;
}

export function session(sessionId, over = {}) {
  return {
    sessionId,
    pid: 100,
    status: 'open',
    startedAt: '2026-12-17T08:00:00.000Z',
    alive: true,
    display: 'alive',
    cwd: ALPHA,
    cwdCommonDir: `${ALPHA}/.git`,
    cwdWorktree: null,
    cwdBranch: 'main',
    artifacts: [],
    resolvedWorktrees: [],
    ...over,
  };
}

export const DEAD = Object.freeze({ status: 'ended', alive: false, display: 'ended' });

/** The registry cannot be read: the sessions and the protection source say so together. */
export function registryUnreadable(collect) {
  collect.sessions = { readable: false, entries: [] };
  collect.protections.sources = [{ source: 'sessions', readable: false }];
  return collect;
}
