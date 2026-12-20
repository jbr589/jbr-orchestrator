// Tests of scripts/sessions.mjs: the read-only view of the session registry.
//
//   node scripts/sessions.mjs list [--json] [--dir <folder>]
//
// Three layers. `deriveDisplay` (what a session shows as) is driven in a table with an injected
// clock and an injected process probe. `listSessions` is run on hand-written folders under
// test/fixtures/sessions/<case>/. The command line is spawned: its exact text, its exact JSON, its
// exit codes. Nothing here reads the registry of the machine: every test sets MAGCC_SESSIONS_DIR to
// a throw-away folder, and the spawned command gets one too.
//
// Nothing here runs a real harness either: `cli()` points MAGCC_SESSIONS_HARNESS_BIN at a fake
// binary that records each call in a file and fails, so that `list` never reaches the `claude` of
// the PATH. A test that wants the harness to answer swaps the binary (see `fakeHarness`).
//
// The wall clock only matters where a test builds a session that "just started"; everything else
// uses sessions that started weeks before any date this suite can run on.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveDisplay, listSessions } from '../scripts/sessions.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/sessions.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/sessions', import.meta.url));
const fixture = (name) => join(FIXTURES, name);

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-03-02T12:00:00.000Z').getTime();
const ago = (ms) => new Date(NOW - ms).toISOString();
const ALIVE_4242 = (pid) => pid === 4242;

let scratch;
let savedDir;
let failingHarness;
let harnessCalls;

/**
 * A fake harness binary: it appends the argv of each call, as one JSON line, to `callsFile`, prints
 * `stdout` and exits with `code`. Nothing else, so a test knows exactly what the command asked for.
 */
function fakeHarness(file, callsFile, { stdout = '', code = 1 } = {}) {
  writeFileSync(file, [
    `#!${process.execPath}`,
    `require('node:fs').appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    `process.stdout.write(${JSON.stringify(stdout)});`,
    `process.exit(${code});`,
    '',
  ].join('\n'));
  chmodSync(file, 0o755);
}

beforeEach(() => {
  savedDir = process.env.MAGCC_SESSIONS_DIR;
  scratch = mkdtempSync(join(tmpdir(), 'magcc-list-'));
  mkdirSync(join(scratch, 'registry'));
  process.env.MAGCC_SESSIONS_DIR = join(scratch, 'registry');
  mkdirSync(join(scratch, 'fake-harness'));
  failingHarness = join(scratch, 'fake-harness', 'claude');
  harnessCalls = join(scratch, 'fake-harness', 'calls.log');
  fakeHarness(failingHarness, harnessCalls);
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.MAGCC_SESSIONS_DIR;
  else process.env.MAGCC_SESSIONS_DIR = savedDir;
  rmSync(scratch, { recursive: true, force: true });
});

/** Run `fn` while collecting what is written on stderr (console.warn included). */
function captureStderr(fn) {
  const original = process.stderr.write;
  let text = '';
  process.stderr.write = (chunk, ...rest) => {
    text += String(chunk);
    for (const arg of rest) if (typeof arg === 'function') arg();
    return true;
  };
  try {
    return { result: fn(), text };
  } finally {
    process.stderr.write = original;
  }
}

const linesOf = (text) => text.split('\n').filter((line) => line.trim() !== '');

/** The calls the fake harness received, as argv lists; an empty list when it was never run. */
const harnessCallsMade = () => (existsSync(harnessCalls)
  ? readFileSync(harnessCalls, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  : []);

/**
 * Spawn the command. `env` entries set to undefined are removed from the environment. The harness
 * is, by default, a fake that records its calls and fails: the real one is never run.
 */
function cli(args, { env = {}, cwd } = {}) {
  const full = { ...process.env, MAGCC_SESSIONS_HARNESS_BIN: failingHarness, ...env };
  for (const [name, value] of Object.entries(full)) if (value === undefined) delete full[name];
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: full, cwd });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A registry entry on disk, in a folder of the scratch space. */
function putEntry(folder, key, entry) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${key}.json`), JSON.stringify(entry));
}

it('SY-16: list escapes terminal controls in text and preserves the values in JSON', () => {
  const cwd = '/work/example\u001b\u0007\u009b\nnext';
  putEntry(process.env.MAGCC_SESSIONS_DIR, 'example', { sessionId: 'example', cwd, status: 'ended' });
  const text = cli(['list', '--harness', 'none']);
  assert.equal(text.code, 0);
  assert.match(text.out, /\/work\/example\?\?\?\?next\n$/);
  const json = cli(['list', '--harness', 'none', '--json']);
  assert.equal(JSON.parse(json.out).sessions[0].cwd, cwd);
});

it('SY-16: warning values cannot introduce terminal controls or extra lines', () => {
  putEntry(process.env.MAGCC_SESSIONS_DIR, 'example', {
    sessionId: 'example\u0007\nother', status: 'ended', artifacts: [null],
  });
  const result = cli(['list', '--harness', 'none']);
  assert.equal(result.code, 0);
  assert.equal(result.err, 'warning: session example??other: an artifact is not an object, discarded\n');
});

/** Names and contents of every file of a folder, to prove a command did not change anything. */
function snapshot(folder) {
  const out = {};
  for (const name of readdirSync(folder).sort()) out[name] = readFileSync(join(folder, name), 'utf8');
  return out;
}

// ---------------------------------------------------------------------------------------------
describe('deriveDisplay', () => {
  const open = (extra = {}) => ({ sessionId: 's', pid: 4242, status: 'open', startedAt: ago(HOUR), ...extra });

  it('shows "ended" for an ended entry, whatever the probe and the age say', () => {
    const entry = { sessionId: 's', status: 'ended', startedAt: ago(100 * HOUR) };
    assert.equal(deriveDisplay(entry, { alive: true, now: NOW }), 'ended');
    assert.equal(deriveDisplay(entry, { alive: false, now: NOW }), 'ended');
    assert.equal(deriveDisplay({ sessionId: 's', status: 'ended' }, { now: NOW }), 'ended');
  });

  it('shows "alive" for an open entry whose process answers and that started an hour ago', () => {
    assert.equal(deriveDisplay(open(), { alive: true, now: NOW }), 'alive');
  });

  it('shows "unknown" for an open entry whose process does not answer, or whose probe says nothing', () => {
    assert.equal(deriveDisplay(open(), { alive: false, now: NOW }), 'unknown');
    assert.equal(deriveDisplay(open(), { now: NOW }), 'unknown');
    assert.equal(deriveDisplay(open(), { alive: 'yes', now: NOW }), 'unknown', 'only true counts as alive');
  });

  it('shows "alive" up to exactly 24 hours after the start, "unknown" one millisecond later', () => {
    assert.equal(deriveDisplay(open({ startedAt: ago(24 * HOUR) }), { alive: true, now: NOW }), 'alive');
    assert.equal(deriveDisplay(open({ startedAt: ago(24 * HOUR + 1) }), { alive: true, now: NOW }), 'unknown');
    assert.equal(deriveDisplay(open({ startedAt: ago(30 * 24 * HOUR) }), { alive: true, now: NOW }), 'unknown');
  });

  it('judges the age against the injected clock, not against the wall clock', () => {
    const entry = open({ startedAt: '2026-03-02T11:00:00.000Z' });
    assert.equal(deriveDisplay(entry, { alive: true, now: new Date('2026-03-02T12:00:00.000Z').getTime() }), 'alive');
    assert.equal(deriveDisplay(entry, { alive: true, now: new Date('2026-03-05T12:00:00.000Z').getTime() }), 'unknown');
  });

  it('shows "unknown" for an open entry whose start time is missing, unreadable or not a text', () => {
    for (const startedAt of [undefined, null, 'not a date', '', 7, true]) {
      const entry = open({ startedAt });
      assert.equal(deriveDisplay(entry, { alive: true, now: NOW }), 'unknown', JSON.stringify(startedAt));
    }
  });

  it('shows "unknown" and warns, naming the value, when the status is outside open and ended', () => {
    for (const status of ['zombie', 'OPEN', 'Ended', '', 42, null]) {
      const { result, text } = captureStderr(() => deriveDisplay(open({ status }), { alive: true, now: NOW }));
      assert.equal(result, 'unknown', JSON.stringify(status));
      const lines = linesOf(text);
      assert.equal(lines.length, 1, `${JSON.stringify(status)}: ${text}`);
      assert.match(lines[0], /^warning: /);
      if (typeof status === 'string' && status !== '') assert.ok(lines[0].includes(status), lines[0]);
    }
  });

  it('shows "unknown" and warns when the status field is missing', () => {
    const { result, text } = captureStderr(() => deriveDisplay({ sessionId: 's', pid: 4242 }, { alive: true, now: NOW }));
    assert.equal(result, 'unknown');
    assert.match(text, /^warning: /);
  });

  it('does not warn for the two statuses of the vocabulary', () => {
    const { text } = captureStderr(() => {
      deriveDisplay(open(), { alive: true, now: NOW });
      deriveDisplay(open(), { alive: false, now: NOW });
      deriveDisplay({ sessionId: 's', status: 'ended' }, { now: NOW });
    });
    assert.equal(text, '');
  });

  it('never throws, whatever it is given', () => {
    captureStderr(() => {
      for (const entry of [null, undefined, 'text', 42, true, [], {}]) {
        assert.equal(deriveDisplay(entry, { alive: true, now: NOW }), 'unknown', JSON.stringify(entry));
        assert.equal(deriveDisplay(entry), 'unknown', JSON.stringify(entry));
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('listSessions', () => {
  it('returns { dir, sessions } and describes each session with these fields, in this order', () => {
    const r = listSessions({ dir: fixture('mixed'), now: NOW, isAlive: ALIVE_4242 });
    assert.deepEqual(Object.keys(r), ['dir', 'sessions']);
    assert.equal(r.dir, fixture('mixed'));
    assert.deepEqual(
      Object.keys(r.sessions[0]),
      ['sessionId', 'status', 'display', 'pid', 'cwd', 'startedAt', 'endedAt', 'artifacts'],
    );
  });

  it('shows what each session of the folder is, with the injected clock and probe', () => {
    const r = listSessions({ dir: fixture('mixed'), now: NOW, isAlive: ALIVE_4242 });
    assert.deepEqual(r.sessions, [
      {
        sessionId: 'sess-alive-2', status: 'open', display: 'alive', pid: 4242, cwd: '/work/gamma',
        startedAt: '2026-03-02T11:30:00.000Z', endedAt: null, artifacts: [],
      },
      {
        sessionId: 'sess-alive', status: 'open', display: 'alive', pid: 4242, cwd: '/work/alpha',
        startedAt: '2026-03-02T10:00:00.000Z', endedAt: null,
        artifacts: [
          { type: 'idea', ref: 'idea-a', at: '2026-03-02T10:05:00.000Z' },
          { type: 'branch', ref: 'feat/a', at: '2026-03-02T10:06:00.000Z' },
        ],
      },
      {
        sessionId: 'sess-dead', status: 'open', display: 'unknown', pid: 5151, cwd: '/work/delta',
        startedAt: '2026-03-02T11:00:00.000Z', endedAt: null, artifacts: [],
      },
      {
        sessionId: 'sess-done', status: 'ended', display: 'ended', pid: 4242, cwd: '/work/beta',
        startedAt: '2026-03-02T09:00:00.000Z', endedAt: '2026-03-02T09:30:00.000Z', artifacts: [],
      },
      {
        sessionId: 'sess-old', status: 'open', display: 'unknown', pid: 4242, cwd: '/work/alpha',
        startedAt: '2026-02-28T10:00:00.000Z', endedAt: null, artifacts: [],
      },
    ]);
  });

  it('asks the probe about the pid recorded by each open session', () => {
    const asked = new Set();
    listSessions({ dir: fixture('mixed'), now: NOW, isAlive: (pid) => { asked.add(pid); return pid === 4242; } });
    assert.ok(asked.has(4242));
    assert.ok(asked.has(5151));
  });

  it('moves the same folder to "unknown" when the injected clock is days later', () => {
    const later = new Date('2026-03-05T12:00:00.000Z').getTime();
    const r = listSessions({ dir: fixture('mixed'), now: later, isAlive: ALIVE_4242 });
    const displays = {};
    for (const s of r.sessions) displays[s.sessionId] = s.display;
    assert.deepEqual(displays, {
      'sess-alive': 'unknown',
      'sess-alive-2': 'unknown',
      'sess-dead': 'unknown',
      'sess-done': 'ended',
      'sess-old': 'unknown',
    });
  });

  it('sorts alive first, then by start time (newest first), then by session id; unreadable start times last', () => {
    const r = listSessions({ dir: fixture('order'), now: NOW, isAlive: () => true });
    const ids = [];
    for (const s of r.sessions) ids.push(s.sessionId);
    assert.deepEqual(ids, ['z-live', 'a-new', 'b-new', 'c-old', 'd-nodate', 'e-baddate']);
  });

  it('reads only the *.json files, and ignores the unreadable and non-object ones with a warning that names the file', () => {
    const { result: r, text } = captureStderr(() => listSessions({ dir: fixture('broken'), now: NOW, isAlive: () => false }));
    assert.deepEqual(r.sessions, [{
      sessionId: 'good', status: 'ended', display: 'ended', pid: null, cwd: '/work/good',
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:10:00.000Z', artifacts: [],
    }]);
    const lines = linesOf(text);
    assert.equal(lines.length, 4, text);
    for (const line of lines) assert.match(line, /^warning: /);
    for (const file of ['garbled.json', 'array.json', 'string.json', 'no-id.json']) {
      assert.equal(lines.filter((line) => line.includes(file)).length, 1, `one warning for ${file}: ${text}`);
    }
    for (const file of ['registre', 'leftover', 'notes']) {
      assert.equal(text.includes(file), false, `${file} is not an entry and is not even mentioned`);
    }
  });

  it('shows a status outside open and ended as it is written, displays "unknown" and warns', () => {
    const { result: r, text } = captureStderr(() => listSessions({ dir: fixture('bad-fields'), now: NOW, isAlive: ALIVE_4242 }));
    const byId = {};
    for (const s of r.sessions) byId[s.sessionId] = s;
    assert.equal(byId['zombie'].status, 'zombie');
    assert.equal(byId['zombie'].display, 'unknown');
    assert.equal(byId['no-status'].status, null);
    assert.equal(byId['no-status'].display, 'unknown');
    const lines = linesOf(text);
    assert.equal(lines.filter((line) => line.includes('zombie')).length, 1, text);
    assert.equal(lines.filter((line) => line.includes('no-status')).length, 1, text);
  });

  it('discards the artifacts that are outside the vocabulary or malformed, one warning each, in order', () => {
    const { result: r, text } = captureStderr(() => listSessions({ dir: fixture('bad-fields'), now: NOW, isAlive: ALIVE_4242 }));
    const entry = r.sessions.find((s) => s.sessionId === 'bad-artifacts');
    assert.deepEqual(entry.artifacts, [
      { type: 'idea', ref: 'idea-ok', at: '2026-03-02T08:01:00.000Z' },
      { type: 'branch', ref: 'feat/ok', at: '2026-03-02T08:04:00.000Z' },
    ]);
    const lines = linesOf(text).filter((line) => line.includes('bad-artifacts'));
    assert.equal(lines.length, 5, text);
    for (const line of lines) assert.match(line, /^warning: /);
    assert.equal(lines.filter((line) => line.includes('commit')).length, 1, 'the type outside the vocabulary is named');
  });

  it('shows no artifacts when the field is not a list', () => {
    const { result: r } = captureStderr(() => listSessions({ dir: fixture('bad-fields'), now: NOW, isAlive: ALIVE_4242 }));
    assert.deepEqual(r.sessions.find((s) => s.sessionId === 'artifacts-object').artifacts, []);
  });

  it('shows null for a pid, cwd, start or end that is missing or not of the expected type', () => {
    const { result: r } = captureStderr(() => listSessions({ dir: fixture('bad-fields'), now: NOW, isAlive: ALIVE_4242 }));
    const entry = r.sessions.find((s) => s.sessionId === 'odd-fields');
    assert.equal(entry.status, 'ended');
    assert.equal(entry.display, 'ended');
    assert.equal(entry['pid'], null);
    assert.equal(entry.cwd, null);
    assert.equal(entry.startedAt, null);
    assert.equal(entry.endedAt, null);
  });

  it('returns no session, and does not throw, for a folder that does not exist or is empty', () => {
    const missing = join(scratch, 'nothing-here');
    assert.deepEqual(listSessions({ dir: missing, now: NOW, isAlive: () => true }), { dir: missing, sessions: [] });
    const empty = join(scratch, 'registry');
    assert.deepEqual(listSessions({ dir: empty, now: NOW, isAlive: () => true }), { dir: empty, sessions: [] });
  });

  it('works with the real clock and the real probe when none is injected', () => {
    const r = listSessions({ dir: fixture('cli') });
    const displays = {};
    for (const s of r.sessions) displays[s.sessionId] = s.display;
    assert.deepEqual(displays, { 'cli-ended': 'ended', 'cli-stale': 'unknown', 'cli-nocwd': 'ended' });
  });
});

// ---------------------------------------------------------------------------------------------
describe('list (command line): text', () => {
  const expectedText = [
    'ended cli-ended /work/beta [2 artifacts]',
    'unknown cli-stale /work/alpha',
    'ended cli-nocwd - [1 artifacts]',
    '',
  ].join('\n');

  it('prints one line per session: <display> <sessionId> <cwd>, then [<n> artifacts] when there are some', () => {
    const r = cli(['list', '--dir', fixture('cli')]);
    assert.equal(r.code, 0);
    assert.equal(r.out, expectedText);
    assert.equal(r.err, '');
  });

  it('prints "-" in place of a cwd that is not known', () => {
    const r = cli(['list', '--dir', fixture('cli')]);
    assert.ok(r.out.split('\n').includes('ended cli-nocwd - [1 artifacts]'));
  });

  it('prints (no session) for an empty folder', () => {
    const r = cli(['list', '--dir', join(scratch, 'registry')]);
    assert.equal(r.code, 0);
    assert.equal(r.out, '(no session)\n');
  });

  it('prints (no session) and exits 0 for a folder that does not exist', () => {
    const r = cli(['list', '--dir', join(scratch, 'nothing-here')]);
    assert.equal(r.code, 0);
    assert.equal(r.out, '(no session)\n');
  });

  it('shows "alive" for a session that just started in a process that is running', () => {
    const folder = join(scratch, 'live');
    putEntry(folder, 'sess-live', {
      sessionId: 'sess-live', pid: process['pid'], cwd: '/work/live', startedAt: new Date().toISOString(), status: 'open',
    });
    const r = cli(['list', '--dir', folder]);
    assert.equal(r.code, 0);
    assert.equal(r.out, 'alive sess-live /work/live\n');
  });

  it('lists the alive session before the ended one that started later', () => {
    const folder = join(scratch, 'live');
    putEntry(folder, 'sess-live', {
      sessionId: 'sess-live', pid: process['pid'], cwd: '/work/live', startedAt: new Date(new Date().getTime() - HOUR).toISOString(), status: 'open',
    });
    putEntry(folder, 'sess-done', {
      sessionId: 'sess-done', cwd: '/work/done', startedAt: new Date().toISOString(), status: 'ended',
    });
    const r = cli(['list', '--dir', folder]);
    assert.equal(r.out, 'alive sess-live /work/live\nended sess-done /work/done\n');
  });

  it('applies the 24 hour rule with the real clock: a live process started 23 hours ago is alive, 25 hours ago is not', () => {
    const folder = join(scratch, 'age');
    const at = (hours) => new Date(new Date().getTime() - hours * HOUR).toISOString();
    putEntry(folder, 'young', { sessionId: 'young', pid: process['pid'], cwd: '/work/y', startedAt: at(23), status: 'open' });
    putEntry(folder, 'elder', { sessionId: 'elder', pid: process['pid'], cwd: '/work/e', startedAt: at(25), status: 'open' });
    const r = cli(['list', '--dir', folder]);
    assert.equal(r.out, 'alive young /work/y\nunknown elder /work/e\n');
  });

  it('never calls an open session alive when its pid is not a positive integer, or is not running', () => {
    const folder = join(scratch, 'pids');
    const startedAt = new Date().toISOString();
    // -1 and 0 would address whole groups of processes if they reached the probe untouched.
    const pids = { negative: -1, zero: 0, text: String(process['pid']), missing: undefined, absent: 2147483646 };
    for (const [key, pid] of Object.entries(pids)) {
      putEntry(folder, key, { sessionId: key, pid, cwd: `/work/${key}`, startedAt, status: 'open' });
    }
    const r = cli(['list', '--dir', folder]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.out.split('\n').filter(Boolean).sort(), [
      'unknown absent /work/absent',
      'unknown missing /work/missing',
      'unknown negative /work/negative',
      'unknown text /work/text',
      'unknown zero /work/zero',
    ]);
  });
});

describe('list (command line): --json', () => {
  it('prints { dir, sessions: [{ sessionId, status, display, pid, cwd, startedAt, endedAt, artifacts }] }, two-space indented', () => {
    const dir = fixture('cli');
    const expected = {
      dir,
      sessions: [
        {
          sessionId: 'cli-ended', status: 'ended', display: 'ended', pid: 2147483646, cwd: '/work/beta',
          startedAt: '2026-02-02T09:00:00.000Z', endedAt: '2026-02-02T09:30:00.000Z',
          artifacts: [
            { type: 'idea', ref: 'idea-a', at: '2026-02-02T09:05:00.000Z' },
            { type: 'branch', ref: 'feat/a', at: '2026-02-02T09:06:00.000Z' },
          ],
        },
        {
          sessionId: 'cli-stale', status: 'open', display: 'unknown', pid: 2147483646, cwd: '/work/alpha',
          startedAt: '2026-01-10T09:00:00.000Z', endedAt: null, artifacts: [],
        },
        {
          sessionId: 'cli-nocwd', status: 'ended', display: 'ended', pid: null, cwd: null,
          startedAt: '2026-01-05T09:00:00.000Z', endedAt: '2026-01-05T09:10:00.000Z',
          artifacts: [{ type: 'plan', ref: 'plan-b', at: '2026-01-05T09:05:00.000Z' }],
        },
      ],
    };
    const r = cli(['list', '--json', '--dir', dir]);
    assert.equal(r.code, 0);
    assert.equal(r.out, `${JSON.stringify(expected, null, 2)}\n`);
    assert.equal(r.err, '');
  });

  it('accepts the options in either order', () => {
    const a = cli(['list', '--json', '--dir', fixture('cli')]);
    const b = cli(['list', '--dir', fixture('cli'), '--json']);
    assert.equal(a.code, 0);
    assert.equal(a.out, b.out);
    assert.equal(JSON.parse(a.out).sessions.length, 3);
  });

  it('prints an empty list for an empty or missing folder', () => {
    const empty = join(scratch, 'registry');
    const r = cli(['list', '--json', '--dir', empty]);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), { dir: empty, sessions: [] });
    const missing = join(scratch, 'nothing-here');
    const m = cli(['list', '--json', '--dir', missing]);
    assert.equal(m.code, 0);
    assert.deepEqual(JSON.parse(m.out), { dir: missing, sessions: [] });
  });
});

describe('list (command line): where the registry is, and what it leaves alone', () => {
  it('reads MAGCC_SESSIONS_DIR when there is no --dir', () => {
    const r = cli(['list', '--json'], { env: { MAGCC_SESSIONS_DIR: fixture('cli') } });
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.out).dir, fixture('cli'));
    assert.equal(JSON.parse(r.out).sessions.length, 3);
  });

  it('prefers --dir to MAGCC_SESSIONS_DIR', () => {
    const r = cli(['list', '--dir', join(scratch, 'registry')], { env: { MAGCC_SESSIONS_DIR: fixture('cli') } });
    assert.equal(r.out, '(no session)\n');
  });

  it('falls back to <home>/.magcc/sessions when neither is given', () => {
    const home = join(scratch, 'home');
    const folder = join(home, '.magcc', 'sessions');
    putEntry(folder, 'sess-home', { sessionId: 'sess-home', cwd: '/work/home', startedAt: '2026-01-01T00:00:00.000Z', status: 'ended' });
    const r = cli(['list', '--json'], { env: { MAGCC_SESSIONS_DIR: undefined, HOME: home, USERPROFILE: home } });
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.dir, folder);
    assert.equal(parsed.sessions[0].sessionId, 'sess-home');
  });

  it('prints the same thing from two different working folders', () => {
    const here = cli(['list', '--dir', fixture('cli')], { cwd: scratch });
    const there = cli(['list', '--dir', fixture('cli')], { cwd: fixture('mixed') });
    assert.equal(here.code, 0);
    assert.equal(here.out, there.out);
    const hereJson = cli(['list', '--json', '--dir', fixture('cli')], { cwd: scratch });
    const thereJson = cli(['list', '--json', '--dir', fixture('cli')], { cwd: fixture('mixed') });
    assert.equal(hereJson.out, thereJson.out);
  });

  it('changes nothing in the folder: no file created, rewritten or removed, even when entries are broken', () => {
    // The folder is built here, not copied from a fixture, so that no earlier test can have touched it.
    const folder = join(scratch, 'untouched');
    putEntry(folder, 'sess-a', { sessionId: 'sess-a', pid: process['pid'], cwd: '/work/a', startedAt: new Date().toISOString(), status: 'open' });
    putEntry(folder, 'sess-b', { sessionId: 'sess-b', cwd: '/work/b', startedAt: '2026-01-01T00:00:00.000Z', status: 'ended', artifacts: [{ type: 'commit', ref: 'x', at: 'y' }] });
    writeFileSync(join(folder, 'garbled.json'), 'not json{{{');
    writeFileSync(join(folder, 'registre.jsonl'), '{"event":"x"}\n');
    const before = snapshot(folder);
    assert.deepEqual(Object.keys(before), ['garbled.json', 'registre.jsonl', 'sess-a.json', 'sess-b.json']);

    const r = cli(['list', '--dir', folder]);
    assert.equal(r.code, 0);
    assert.deepEqual(snapshot(folder), before, 'after the command');

    const j = cli(['list', '--json', '--dir', folder]);
    assert.equal(j.code, 0);
    assert.deepEqual(snapshot(folder), before, 'after the command with --json');

    captureStderr(() => listSessions({ dir: folder }));
    assert.deepEqual(snapshot(folder), before, 'after the function');
  });

  it('warns on stderr, keeps stdout clean and still exits 0 when some entries are broken', () => {
    const r = cli(['list', '--dir', fixture('broken')]);
    assert.equal(r.code, 0);
    assert.equal(r.out, 'ended good /work/good\n');
    const lines = linesOf(r.err);
    assert.equal(lines.length, 4, r.err);
    for (const line of lines) assert.match(line, /^warning: /);
  });

  it('keeps stdout valid JSON when it warns', () => {
    const r = cli(['list', '--json', '--dir', fixture('broken')]);
    assert.equal(r.code, 0);
    const ids = [];
    for (const s of JSON.parse(r.out).sessions) ids.push(s.sessionId);
    assert.deepEqual(ids, ['good']);
    assert.equal(linesOf(r.err).length, 4);
  });
});

describe('list (command line): usage errors', () => {
  const expectUsageError = (args, label) => {
    const r = cli(args);
    assert.equal(r.code, 2, label);
    assert.equal(r.out, '', label);
    assert.notEqual(r.err.trim(), '', `${label}: the usage is explained on stderr`);
  };

  it('exits 2 and prints nothing on stdout for an unknown option', () => {
    expectUsageError(['list', '--bogus'], 'list --bogus');
    expectUsageError(['list', '--json', '-x'], 'list --json -x');
  });

  it('exits 2 for --dir without a value', () => {
    expectUsageError(['list', '--dir'], 'list --dir');
  });

  it('exits 2 for an unknown command', () => {
    expectUsageError(['frobnicate'], 'frobnicate');
  });

  it('exits 2 when no command is given', () => {
    expectUsageError([], 'no argument');
    expectUsageError(['--json'], '--json alone');
  });
});

// ---------------------------------------------------------------------------------------------
describe('list (command line): extra arguments and empty values', () => {
  it('exits 2, prints nothing and names the extra argument for "list extra"', () => {
    const r = cli(['list', 'extra']);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.ok(r.err.includes('list extra'), r.err);
    const several = cli(['list', 'one', 'two', '--json']);
    assert.equal(several.code, 2);
    assert.equal(several.out, '');
  });

  it('falls back to <home>/.magcc/sessions when MAGCC_SESSIONS_DIR is the empty string', () => {
    const home = join(scratch, 'home-empty');
    const folder = join(home, '.magcc', 'sessions');
    putEntry(folder, 'sess-empty', { sessionId: 'sess-empty', cwd: '/work/home', startedAt: '2026-01-01T00:00:00.000Z', status: 'ended' });
    const r = cli(['list', '--json'], { env: { MAGCC_SESSIONS_DIR: '', HOME: home, USERPROFILE: home } });
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed['dir'], folder);
    assert.deepEqual(parsed['sessions'].map((s) => s['sessionId']), ['sess-empty']);
  });
});

describe('listSessions: values that look present but are not usable', () => {
  it('ignores an entry whose sessionId is the empty string, with a warning', () => {
    const folder = join(scratch, 'blank-id');
    putEntry(folder, 'blank', { sessionId: '', status: 'ended', startedAt: '2026-01-01T00:00:00.000Z' });
    putEntry(folder, 'kept', { sessionId: 'kept', status: 'ended', startedAt: '2026-01-01T00:00:00.000Z' });
    const { result: r, text } = captureStderr(() => listSessions({ dir: folder, now: NOW, isAlive: () => true }));
    assert.deepEqual(r.sessions.map((s) => s['sessionId']), ['kept']);
    assert.deepEqual(linesOf(text), ['warning: blank.json has no sessionId, ignored']);
  });

  it('shows a pid that is not an integer as null, and never calls the session alive', () => {
    const folder = join(scratch, 'float-pid');
    putEntry(folder, 'float', { sessionId: 'float', pid: 1.5, status: 'open', startedAt: ago(HOUR) });
    const r = listSessions({ dir: folder, now: NOW, isAlive: () => true });
    assert.equal(r.sessions.length, 1);
    assert.equal(r.sessions[0]['pid'], null);
    assert.equal(r.sessions[0]['display'], 'unknown');
  });
});

// ---------------------------------------------------------------------------------------------
// `list` asks the harness which sessions are really running. The answer is joined to the registry
// entries by SESSION ID: the pid written by the session-start hook is the one of a short-lived
// parent and cannot be trusted, the pid the harness gives for the very same session can.
describe('list (command line): alive, as told by the harness', () => {
  const SID = '5e55f00d-0000-4000-8000-0000000000aa';
  const SID_OTHER = '5e55f00d-0000-4000-8000-0000000000bb';
  const GONE_PID = 2147483646;

  /** What the harness prints for `agents --json --all`: one background session. */
  const agentsText = (over = {}) => JSON.stringify([{
    id: '5e55f00d', cwd: '/work/x', kind: 'background', startedAt: 1796930250829, sessionId: SID, name: 'PLAN-X', pid: process['pid'], state: 'working', ...over,
  }]);

  /** A registry folder with one open session, started just now, whose recorded pid is gone. */
  function openSession(extra = {}) {
    const folder = join(scratch, 'registry-live');
    putEntry(folder, 'sess-x', {
      sessionId: SID, pid: GONE_PID, cwd: '/work/x', startedAt: new Date().toISOString(), status: 'open', ...extra,
    });
    return folder;
  }

  /** Swap the fake harness for one that answers `stdout`. */
  function harnessAnswering(stdout, code = 0) {
    const file = join(scratch, 'fake-harness', 'answering');
    fakeHarness(file, harnessCalls, { stdout, code });
    return file;
  }

  it('shows "alive" when the harness lists the session, by its session id, with a pid that answers', () => {
    const folder = openSession();
    const r = cli(['list', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(agentsText()) } });
    assert.equal(r.code, 0);
    assert.equal(r.out, `alive ${SID} /work/x\n`);
    assert.equal(r.err, '');
  });

  it('asks the harness for its sessions with one read-only command, and runs nothing else', () => {
    const folder = openSession();
    cli(['list', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(agentsText()) } });
    const calls = harnessCallsMade();
    assert.ok(calls.length >= 1, 'the harness was asked');
    for (const argv of calls) assert.deepEqual(argv, ['agents', '--json', '--all']);
  });

  it('keeps the pid of the entry in --json, not the pid of the process the harness reports, and changes no other field', () => {
    const folder = openSession({ artifacts: [{ type: 'branch', ref: 'feat/x', at: '2026-12-10T19:30:00.000Z' }] });
    const entry = JSON.parse(readFileSync(join(folder, 'sess-x.json'), 'utf8'));
    const r = cli(['list', '--json', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(agentsText()) } });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), {
      dir: folder,
      sessions: [{
        sessionId: SID, status: 'open', display: 'alive', pid: GONE_PID, cwd: '/work/x', startedAt: entry['startedAt'], endedAt: null,
        artifacts: [{ type: 'branch', ref: 'feat/x', at: '2026-12-10T19:30:00.000Z' }],
      }],
    });
    assert.deepEqual(Object.keys(JSON.parse(r.out).sessions[0]), ['sessionId', 'status', 'display', 'pid', 'cwd', 'startedAt', 'endedAt', 'artifacts']);
    assert.equal(r.out, `${JSON.stringify(JSON.parse(r.out), null, 2)}\n`);
  });

  it('never joins by pid: another session that has the pid of a running process does not make this one alive', () => {
    const folder = openSession();
    const text = agentsText({ sessionId: SID_OTHER, name: 'PLAN-OTHER', pid: process['pid'] });
    const r = cli(['list', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(text) } });
    assert.equal(r.out, `unknown ${SID} /work/x\n`);
  });

  it('is not alive for a listed session whose process does not answer, or that has no pid', () => {
    const folder = openSession();
    for (const pid of [GONE_PID, null]) {
      const r = cli(['list', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(agentsText({ pid, state: pid === null ? 'done' : 'working' })) } });
      assert.equal(r.out, `unknown ${SID} /work/x\n`, String(pid));
    }
  });

  it('does not show an ended entry as alive, whatever the harness says', () => {
    const folder = openSession({ status: 'ended', endedAt: new Date().toISOString() });
    const r = cli(['list', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(agentsText()) } });
    assert.equal(r.out, `ended ${SID} /work/x\n`);
  });

  it('falls back to the pid of the entry, in silence, when the harness is absent, fails or prints what it cannot read', () => {
    const folder = join(scratch, 'registry-fallback');
    putEntry(folder, 'sess-x', { sessionId: SID, pid: process['pid'], cwd: '/work/x', startedAt: new Date().toISOString(), status: 'open' });
    const answers = {
      'a binary that does not exist': join(scratch, 'fake-harness', 'nothing-here'),
      'a harness that fails': failingHarness,
      'output that is not JSON': harnessAnswering('this is not json'),
      'output that is empty': harnessAnswering(''),
      'output that is not a list': harnessAnswering('{"sessions": []}'),
    };
    for (const [label, bin] of Object.entries(answers)) {
      const r = cli(['list', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: bin } });
      assert.equal(r.code, 0, label);
      assert.equal(r.out, `alive ${SID} /work/x\n`, label);
      assert.equal(r.err, '', `${label}: no warning for a user without a harness`);
    }
  });

  it('falls back to "unknown" in silence when the harness cannot be read and the pid of the entry is gone', () => {
    const folder = openSession();
    const r = cli(['list', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering('this is not json') } });
    assert.equal(r.code, 0);
    assert.equal(r.out, `unknown ${SID} /work/x\n`);
    assert.equal(r.err, '');
  });

  it('with --harness none, runs no sub-process at all and uses the pid of the entry', () => {
    const folder = join(scratch, 'registry-none');
    putEntry(folder, 'sess-x', { sessionId: SID, pid: process['pid'], cwd: '/work/x', startedAt: new Date().toISOString(), status: 'open' });
    const r = cli(['list', '--harness', 'none', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(agentsText({ pid: GONE_PID })) } });
    assert.equal(r.code, 0);
    assert.equal(r.out, `alive ${SID} /work/x\n`);
    assert.equal(existsSync(harnessCalls), false, 'the fake harness was never run');
    const gone = cli(['list', '--harness', 'none', '--json', '--dir', openSession()], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(agentsText()) } });
    assert.equal(JSON.parse(gone.out).sessions[0].display, 'unknown', 'the harness would have said alive; it was not asked');
    assert.equal(existsSync(harnessCalls), false);
  });

  it('with a harness that has no adapter, runs nothing either and still lists the registry', () => {
    const folder = join(scratch, 'registry-other');
    putEntry(folder, 'sess-x', { sessionId: SID, pid: process['pid'], cwd: '/work/x', startedAt: new Date().toISOString(), status: 'open' });
    // R2: opencode now has an adapter, so this case uses pi, which still has none.
    const r = cli(['list', '--harness', 'pi', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(agentsText()) } });
    assert.equal(r.code, 0);
    assert.equal(r.out, `alive ${SID} /work/x\n`);
    assert.equal(existsSync(harnessCalls), false);
  });

  it('writes nothing: no state line, no file, whatever the harness answers', () => {
    const folder = openSession();
    writeFileSync(join(folder, 'journal.jsonl'), `${JSON.stringify({ schema: 1, ts: '2026-12-10T19:17:00.000Z', event: 'launched', name: 'PLAN-X', sessionId: SID, state: 'idle' })}\n`);
    const before = snapshot(folder);
    const r = cli(['list', '--dir', folder], { env: { MAGCC_SESSIONS_HARNESS_BIN: harnessAnswering(agentsText()) } });
    assert.equal(r.code, 0);
    assert.deepEqual(snapshot(folder), before);
  });
});

// ---------------------------------------------------------------------------------------------
describe('list (command line): stdout closed early', () => {
  it('exits 0 and prints nothing on stderr when the reader of the pipe stops after the first line', () => {
    // Enough output to fill the pipe: the reader quits while the command still has lines to write.
    const folder = join(scratch, 'registry-many');
    mkdirSync(folder);
    for (let i = 0; i < 4000; i++) {
      const id = `sess-${String(i).padStart(5, '0')}`;
      writeFileSync(join(folder, `${id}.json`), JSON.stringify({ sessionId: id, status: 'ended', cwd: `/work/${'x'.repeat(40)}`, startedAt: '2026-01-01T00:00:00.000Z' }));
    }
    const script = 'node "$1" list --dir "$2" | head -n 1; echo "exit=${PIPESTATUS[0]}"';
    const r = spawnSync('bash', ['-c', script, 'bash', SCRIPT, folder], {
      encoding: 'utf8', env: { ...process.env, MAGCC_SESSIONS_HARNESS_BIN: failingHarness }, timeout: 60000,
    });
    assert.equal(r.error, undefined);
    const lines = r.stdout.split('\n').filter(Boolean);
    assert.equal(lines.length, 2, r.stdout);
    assert.match(lines[0], /^ended sess-\d{5} \/work\/x{40}$/);
    assert.equal(lines[1], 'exit=0');
    assert.equal(r.stderr, '', 'no stack trace');
  });
});
