// Tests of the session registry: the helper library (setup/hooks/impl/lib/sessions-registry.mjs)
// and the two hooks that keep one entry per session (session-start, session-end).
//
// The registry is one JSON file per session, `<key>.json`, in MAGCC_SESSIONS_DIR (or
// <home>/.magcc/sessions). Every test works in its own throw-away folder and removes the
// variable afterwards: the real registry of the machine is never touched.
//
// The expected values are written out as literals (field names, file names, the sanitised keys)
// rather than recomputed with the code under test.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluate as startEvaluate } from '../setup/hooks/impl/session-start.mjs';
import { evaluate as endEvaluate } from '../setup/hooks/impl/session-end.mjs';
import { deriveSessionKey } from '../setup/hooks/impl/lib/plan-marker.mjs';
import {
  sanitizeSessionId,
  sessionEntryPath,
  sessionsDir,
  updateSessionEntry,
} from '../setup/hooks/impl/lib/sessions-registry.mjs';

const impl = (name) => fileURLToPath(new URL(`../setup/hooks/impl/${name}.mjs`, import.meta.url));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const clockMs = () => new Date().getTime();
const toMs = (iso) => new Date(iso).getTime();

let dir;
let savedDir;

beforeEach(() => {
  savedDir = process.env.MAGCC_SESSIONS_DIR;
  dir = mkdtempSync(join(tmpdir(), 'magcc-registry-'));
  process.env.MAGCC_SESSIONS_DIR = dir;
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.MAGCC_SESSIONS_DIR;
  else process.env.MAGCC_SESSIONS_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

/** Entry file of a session key, read straight from the folder (not through the library). */
const readEntry = (key) => JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8'));
const writeEntry = (key, value) => writeFileSync(join(dir, `${key}.json`), JSON.stringify(value));

/** A folder path that can never be created: its parent is a regular file. */
function unwritableDir() {
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'x');
  return join(blocker, 'sessions');
}

/** Run a hook entry point with a raw stdin text; the hook is a child of this test process. */
function runHook(name, stdin, env = {}) {
  const r = spawnSync(process.execPath, [impl(name)], {
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, MAGCC_SESSIONS_DIR: dir, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// ---------------------------------------------------------------------------------------------
describe('sessions-registry: where the entries live', () => {
  it('SY-15: creates a private registry directory and private entries', { skip: process.platform === 'win32' }, () => {
    const registry = join(dir, 'registry');
    process.env.MAGCC_SESSIONS_DIR = registry;
    startEvaluate({ session_id: 'private' });
    assert.equal(statSync(registry).mode & 0o777, 0o700);
    assert.equal(statSync(join(registry, 'private.json')).mode & 0o777, 0o600);
  });

  it('uses MAGCC_SESSIONS_DIR when it is set', () => {
    assert.equal(sessionsDir(), dir);
  });

  it('reads the variable again at every call', () => {
    const other = join(dir, 'elsewhere');
    process.env.MAGCC_SESSIONS_DIR = other;
    assert.equal(sessionsDir(), other);
    process.env.MAGCC_SESSIONS_DIR = dir;
    assert.equal(sessionsDir(), dir);
  });

  it('falls back to <home>/.magcc/sessions when the variable is not set', () => {
    const home = join(dir, 'home');
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    delete process.env.MAGCC_SESSIONS_DIR;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      assert.equal(sessionsDir(), join(home, '.magcc', 'sessions'));
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('sessions-registry: file names', () => {
  it('keeps the characters A-Z a-z 0-9 _ - and replaces every other one with an underscore', () => {
    assert.equal(sanitizeSessionId('abc-DEF_0123'), 'abc-DEF_0123');
    assert.equal(sanitizeSessionId('team/a b.c'), 'team_a_b_c');
    assert.equal(sanitizeSessionId('../x'), '___x');
    assert.equal(sanitizeSessionId('café'), 'caf_');
  });

  it('turns a non-string id into its text first', () => {
    assert.equal(sanitizeSessionId(1234), '1234');
  });

  it('puts the entry of a session at <folder>/<sanitised id>.json', () => {
    assert.equal(sessionEntryPath('abc'), join(dir, 'abc.json'));
    assert.equal(sessionEntryPath('a/b'), join(dir, 'a_b.json'));
    assert.equal(sessionEntryPath('../../etc/passwd'), join(dir, '______etc_passwd.json'));
  });
});

describe('sessions-registry: updateSessionEntry', () => {
  it('writes the returned entry as JSON and leaves no temporary file behind', () => {
    updateSessionEntry('s1', () => ({ sessionId: 's1', status: 'open' }));
    assert.deepEqual(readEntry('s1'), { sessionId: 's1', status: 'open' });
    assert.deepEqual(readdirSync(dir), ['s1.json']);
  });

  it('hands the previous entry to the mutator, and undefined when there is none', () => {
    const seen = [];
    updateSessionEntry('s1', (prev) => { seen.push(prev); return { sessionId: 's1', n: 1 }; });
    updateSessionEntry('s1', (prev) => { seen.push(prev); return { ...prev, n: 2 }; });
    assert.deepEqual(seen, [undefined, { sessionId: 's1', n: 1 }]);
    assert.deepEqual(readEntry('s1'), { sessionId: 's1', n: 2 });
  });

  it('hands undefined to the mutator when the previous file is not valid JSON', () => {
    writeFileSync(join(dir, 's1.json'), 'not json{{{');
    let seen = 'unset';
    updateSessionEntry('s1', (prev) => { seen = prev; return { sessionId: 's1' }; });
    assert.equal(seen, undefined);
    assert.deepEqual(readEntry('s1'), { sessionId: 's1' });
  });

  it('writes nothing when the mutator returns undefined or null', () => {
    updateSessionEntry('s1', () => undefined);
    updateSessionEntry('s1', () => null);
    assert.equal(existsSync(join(dir, 's1.json')), false);
    writeEntry('s2', { sessionId: 's2', status: 'open' });
    updateSessionEntry('s2', () => undefined);
    assert.deepEqual(readEntry('s2'), { sessionId: 's2', status: 'open' });
  });

  it('keeps the other fields of the entry when the mutator only adds one', () => {
    writeEntry('s1', { sessionId: 's1', status: 'open', startedAt: '2026-01-01T00:00:00.000Z' });
    updateSessionEntry('s1', (prev) => ({ ...prev, artifacts: [{ type: 'idea', ref: 'idea-x', at: '2026-01-01T00:00:01.000Z' }] }));
    assert.deepEqual(readEntry('s1'), {
      sessionId: 's1',
      status: 'open',
      startedAt: '2026-01-01T00:00:00.000Z',
      artifacts: [{ type: 'idea', ref: 'idea-x', at: '2026-01-01T00:00:01.000Z' }],
    });
  });

  it('never throws when the folder cannot be created (fail-open)', () => {
    process.env.MAGCC_SESSIONS_DIR = unwritableDir();
    assert.doesNotThrow(() => updateSessionEntry('s1', () => ({ sessionId: 's1' })));
  });

  it('never throws when the mutator throws, and leaves the existing entry untouched', () => {
    writeEntry('s1', { sessionId: 's1', status: 'open' });
    assert.doesNotThrow(() => updateSessionEntry('s1', () => { throw new Error('boom'); }));
    assert.deepEqual(readEntry('s1'), { sessionId: 's1', status: 'open' });
    assert.doesNotThrow(() => updateSessionEntry('s2', () => { throw new Error('boom'); }));
    assert.equal(existsSync(join(dir, 's2.json')), false);
  });

  it('keeps a valid JSON file when two updates are nested (the inner one may be lost)', () => {
    writeEntry('s1', { sessionId: 's1', status: 'open', startedAt: '2026-01-01T00:00:00.000Z' });
    updateSessionEntry('s1', (outerPrev) => {
      updateSessionEntry('s1', (innerPrev) => ({ ...innerPrev, artifacts: [{ type: 'idea', ref: 'idea-inner', at: '2026-01-01T00:00:02.000Z' }] }));
      return { ...outerPrev, status: 'ended', endedAt: '2026-01-01T00:00:03.000Z' };
    });
    assert.deepEqual(readdirSync(dir), ['s1.json']);
    // The outer write comes last and wins; the registry is best-effort telemetry, so the lost
    // inner write is tolerated, but the file must stay whole.
    assert.deepEqual(readEntry('s1'), {
      sessionId: 's1',
      status: 'ended',
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:03.000Z',
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('session-start', () => {
  it('opens an entry with exactly sessionId, pid, cwd, startedAt and status "open"', () => {
    const v = startEvaluate({ session_id: 'sess-0001', cwd: '/work/alpha' });
    assert.equal(v['block'], false);
    const entry = readEntry('sess-0001');
    assert.deepEqual(Object.keys(entry).sort(), ['cwd', 'pid', 'sessionId', 'startedAt', 'status']);
    assert.equal(entry['sessionId'], 'sess-0001');
    assert.equal(entry['cwd'], '/work/alpha');
    assert.equal(entry['status'], 'open');
  });

  it('records the id of the parent process of the hook as the pid', () => {
    startEvaluate({ session_id: 'sess-0001', cwd: '/work/alpha' });
    assert.equal(readEntry('sess-0001')['pid'], process['ppid']);
  });

  it('stamps startedAt with the current time, as an ISO-8601 UTC text', () => {
    const before = clockMs();
    startEvaluate({ session_id: 'sess-0001', cwd: '/work/alpha' });
    const after = clockMs();
    const { startedAt } = readEntry('sess-0001');
    assert.match(startedAt, ISO);
    assert.ok(toMs(startedAt) >= before - 1 && toMs(startedAt) <= after + 1, startedAt);
  });

  it('falls back to the working folder of the process when the payload has no cwd', () => {
    startEvaluate({ session_id: 'sess-0002' });
    assert.equal(readEntry('sess-0002')['cwd'], process['cwd']());
  });

  it('names the file after the sanitised session id, and stores that same key as sessionId', () => {
    startEvaluate({ session_id: 'team/a b.c', cwd: '/work/alpha' });
    assert.deepEqual(readdirSync(dir), ['team_a_b_c.json']);
    assert.equal(readEntry('team_a_b_c')['sessionId'], 'team_a_b_c');
  });

  it('uses the registry key derived from an id outside the safe alphabet', () => {
    const payload = { session_id: 'x y/z', cwd: '/work/alpha' };
    startEvaluate(payload);
    assert.equal(deriveSessionKey(payload), 'x_y_z');
    assert.deepEqual(readdirSync(dir), ['x_y_z.json']);
  });

  it('never writes outside the folder, whatever the id', () => {
    startEvaluate({ session_id: '../x', cwd: '/work/alpha' });
    assert.deepEqual(readdirSync(dir), ['___x.json']);
    assert.equal(existsSync(join(dir, '..', 'x.json')), false);
    assert.equal(readEntry('___x')['sessionId'], '___x');
  });

  it('keys the entry on the parent process id when the payload has no session_id', () => {
    startEvaluate({ cwd: '/work/alpha' });
    const key = String(process['ppid']);
    assert.deepEqual(readdirSync(dir), [`${key}.json`]);
    assert.equal(readEntry(key)['sessionId'], key);
  });

  it('leaves no temporary file behind after several writes', () => {
    startEvaluate({ session_id: 'sess-a', cwd: '/work/a' });
    startEvaluate({ session_id: 'sess-a', cwd: '/work/a' });
    startEvaluate({ session_id: 'sess-b', cwd: '/work/b' });
    assert.deepEqual(readdirSync(dir).sort(), ['sess-a.json', 'sess-b.json']);
  });

  it('keeps artifacts and reopens the entry when the session starts again (resume)', () => {
    const artifacts = [{ type: 'idea', ref: 'idea-x', at: '2026-01-01T00:00:01.000Z' }];
    writeEntry('sess-0003', {
      sessionId: 'sess-0003',
      pid: 1111111,
      cwd: '/work/old',
      startedAt: '2026-01-01T00:00:00.000Z',
      status: 'ended',
      endedAt: '2026-01-01T00:10:00.000Z',
      artifacts,
    });
    const v = startEvaluate({ session_id: 'sess-0003', cwd: '/work/new' });
    assert.equal(v['block'], false);
    const entry = readEntry('sess-0003');
    assert.deepEqual(entry['artifacts'], artifacts);
    assert.equal(entry['status'], 'open');
    assert.equal(entry['cwd'], '/work/new');
    assert.equal(entry['pid'], process['ppid']);
    assert.ok(toMs(entry['startedAt']) > toMs('2026-01-01T00:00:00.000Z'), 'startedAt is renewed');
    assert.equal('endedAt' in entry, false, 'a reopened session carries no endedAt');
  });

  it('does not invent an artifacts field for a session that never had one', () => {
    startEvaluate({ session_id: 'sess-0004', cwd: '/work/alpha' });
    assert.equal('artifacts' in readEntry('sess-0004'), false);
  });

  it('replaces an unreadable previous file with a fresh entry', () => {
    writeFileSync(join(dir, 'sess-0005.json'), 'not json{{{');
    startEvaluate({ session_id: 'sess-0005', cwd: '/work/alpha' });
    assert.equal(readEntry('sess-0005')['status'], 'open');
  });

  it('never blocks and never throws, even on a payload that is not an object', () => {
    for (const payload of [undefined, null, 'text', 42, [], {}]) {
      let v;
      assert.doesNotThrow(() => { v = startEvaluate(payload); }, JSON.stringify(payload));
      assert.equal(v['block'], false, JSON.stringify(payload));
    }
  });

  it('never throws when the folder cannot be created (fail-open)', () => {
    process.env.MAGCC_SESSIONS_DIR = unwritableDir();
    let v;
    assert.doesNotThrow(() => { v = startEvaluate({ session_id: 'sess-0006', cwd: '/work/alpha' }); });
    assert.equal(v['block'], false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('session-end', () => {
  it('closes an open entry: status "ended", endedAt set, every other field kept', () => {
    writeEntry('sess-0101', {
      sessionId: 'sess-0101',
      pid: 4242,
      cwd: '/work/alpha',
      startedAt: '2026-01-01T00:00:00.000Z',
      status: 'open',
      artifacts: [{ type: 'branch', ref: 'feat/x', at: '2026-01-01T00:00:05.000Z' }],
    });
    const before = clockMs();
    const v = endEvaluate({ session_id: 'sess-0101' });
    const after = clockMs();
    assert.equal(v['block'], false);
    const entry = readEntry('sess-0101');
    assert.match(entry['endedAt'], ISO);
    assert.ok(toMs(entry['endedAt']) >= before - 1 && toMs(entry['endedAt']) <= after + 1, entry['endedAt']);
    assert.deepEqual({ ...entry, endedAt: 'T' }, {
      sessionId: 'sess-0101',
      pid: 4242,
      cwd: '/work/alpha',
      startedAt: '2026-01-01T00:00:00.000Z',
      status: 'ended',
      endedAt: 'T',
      artifacts: [{ type: 'branch', ref: 'feat/x', at: '2026-01-01T00:00:05.000Z' }],
    });
  });

  it('closes the entry that session-start opened', () => {
    startEvaluate({ session_id: 'sess-0102', cwd: '/work/alpha' });
    endEvaluate({ session_id: 'sess-0102' });
    const entry = readEntry('sess-0102');
    assert.equal(entry['status'], 'ended');
    assert.equal(entry['cwd'], '/work/alpha');
    assert.equal(entry['pid'], process['ppid']);
    assert.match(entry['startedAt'], ISO);
    assert.match(entry['endedAt'], ISO);
  });

  it('falls back to a minimal entry (sessionId, status, endedAt only) when no start was recorded', () => {
    const v = endEvaluate({ session_id: 'sess-0103' });
    assert.equal(v['block'], false);
    const entry = readEntry('sess-0103');
    assert.deepEqual(Object.keys(entry).sort(), ['endedAt', 'sessionId', 'status']);
    assert.equal(entry['sessionId'], 'sess-0103');
    assert.equal(entry['status'], 'ended');
    assert.match(entry['endedAt'], ISO);
  });

  it('falls back to the minimal entry when the previous file is not valid JSON', () => {
    writeFileSync(join(dir, 'sess-0104.json'), 'not json{{{');
    endEvaluate({ session_id: 'sess-0104' });
    const entry = readEntry('sess-0104');
    assert.deepEqual(Object.keys(entry).sort(), ['endedAt', 'sessionId', 'status']);
    assert.equal(entry['status'], 'ended');
  });

  it('uses the same file name rule as session-start', () => {
    startEvaluate({ session_id: 'team/a b.c', cwd: '/work/alpha' });
    endEvaluate({ session_id: 'team/a b.c' });
    assert.deepEqual(readdirSync(dir), ['team_a_b_c.json']);
    assert.equal(readEntry('team_a_b_c')['status'], 'ended');
  });

  it('keeps a hostile id inside the folder', () => {
    startEvaluate({ session_id: '../x', cwd: '/work/alpha' });
    endEvaluate({ session_id: '../x' });
    assert.deepEqual(readdirSync(dir), ['___x.json']);
    assert.equal(readEntry('___x')['status'], 'ended');
  });

  it('keys on the parent process id when the payload has no session_id', () => {
    endEvaluate({});
    const key = String(process['ppid']);
    assert.equal(readEntry(key)['status'], 'ended');
  });

  it('leaves no temporary file behind', () => {
    startEvaluate({ session_id: 'sess-0105', cwd: '/work/alpha' });
    endEvaluate({ session_id: 'sess-0105' });
    assert.deepEqual(readdirSync(dir), ['sess-0105.json']);
  });

  it('never blocks and never throws, even on a payload that is not an object', () => {
    for (const payload of [undefined, null, 'text', 42, [], {}]) {
      let v;
      assert.doesNotThrow(() => { v = endEvaluate(payload); }, JSON.stringify(payload));
      assert.equal(v['block'], false, JSON.stringify(payload));
    }
  });

  it('never throws when the folder cannot be created (fail-open)', () => {
    process.env.MAGCC_SESSIONS_DIR = unwritableDir();
    let v;
    assert.doesNotThrow(() => { v = endEvaluate({ session_id: 'sess-0106' }); });
    assert.equal(v['block'], false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('entry points (what the harness runs)', () => {
  it('session-start: exits 0, prints nothing, and records the id of its parent as the pid', () => {
    const r = runHook('session-start', JSON.stringify({ session_id: 'sess-0201', cwd: '/work/alpha' }));
    assert.equal(r.code, 0);
    assert.equal(r.out, '', 'stdout of a start hook would be injected into the conversation');
    assert.equal(r.err, '');
    const entry = readEntry('sess-0201');
    assert.equal(entry['pid'], process['pid'], 'the hook was started by this very process');
    assert.equal(entry['status'], 'open');
    assert.equal(entry['cwd'], '/work/alpha');
    assert.equal(entry['sessionId'], 'sess-0201');
  });

  it('session-end: exits 0, prints nothing, and closes the entry written by session-start', () => {
    runHook('session-start', JSON.stringify({ session_id: 'sess-0202', cwd: '/work/alpha' }));
    const r = runHook('session-end', JSON.stringify({ session_id: 'sess-0202' }));
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    assert.equal(r.err, '');
    const entry = readEntry('sess-0202');
    assert.equal(entry['status'], 'ended');
    assert.equal(entry['pid'], process['pid'], 'the pid of the start is kept');
    assert.match(entry['endedAt'], ISO);
  });

  it('a start after an end keeps the artifacts and reopens the entry', () => {
    runHook('session-start', JSON.stringify({ session_id: 'sess-0203', cwd: '/work/alpha' }));
    const opened = readEntry('sess-0203');
    writeEntry('sess-0203', { ...opened, artifacts: [{ type: 'plan', ref: 'plan-x', at: '2026-01-01T00:00:01.000Z' }] });
    runHook('session-end', JSON.stringify({ session_id: 'sess-0203' }));
    runHook('session-start', JSON.stringify({ session_id: 'sess-0203', cwd: '/work/alpha' }));
    const entry = readEntry('sess-0203');
    assert.equal(entry['status'], 'open');
    assert.equal('endedAt' in entry, false);
    assert.deepEqual(entry['artifacts'], [{ type: 'plan', ref: 'plan-x', at: '2026-01-01T00:00:01.000Z' }]);
  });

  it('without a session_id, the key is the pid of the process that started the hook', () => {
    const r = runHook('session-start', JSON.stringify({ cwd: '/work/alpha' }));
    assert.equal(r.code, 0);
    const key = String(process['pid']);
    assert.deepEqual(readdirSync(dir), [`${key}.json`]);
    assert.equal(readEntry(key)['sessionId'], key);
  });

  it('exits 0 on stdin that is empty, not JSON, null or not an object', () => {
    for (const name of ['session-start', 'session-end']) {
      for (const raw of ['', 'not json at all', '{"session_id": ', 'null', '[]', '"text"', '42']) {
        const r = runHook(name, raw);
        assert.equal(r.code, 0, `${name} ${JSON.stringify(raw)}`);
        assert.equal(r.out, '', `${name} ${JSON.stringify(raw)}`);
      }
    }
  });

  it('exits 0 and stays silent when the folder cannot be created', () => {
    const env = { MAGCC_SESSIONS_DIR: unwritableDir() };
    for (const name of ['session-start', 'session-end']) {
      const r = runHook(name, JSON.stringify({ session_id: 'sess-0204' }), env);
      assert.equal(r.code, 0, name);
      assert.equal(r.out, '', name);
      assert.equal(r.err, '', name);
    }
  });

  it('does not touch the registry of the home folder: only the folder named by the variable', () => {
    const home = join(dir, 'home');
    runHook('session-start', JSON.stringify({ session_id: 'sess-0205', cwd: '/work/alpha' }), { HOME: home, USERPROFILE: home });
    assert.equal(existsSync(join(home, '.magcc')), false);
    assert.equal(readEntry('sess-0205')['status'], 'open');
  });
});

// ---------------------------------------------------------------------------------------------
describe('sessions-registry: a folder that does not exist yet', () => {
  it('creates the folder (and its parents) on the first write, and writes the entry there', () => {
    const nested = join(dir, 'not', 'yet', 'there');
    process.env.MAGCC_SESSIONS_DIR = nested;
    updateSessionEntry('sess-0300', () => ({ sessionId: 'sess-0300', status: 'open' }));
    assert.deepEqual(readdirSync(nested), ['sess-0300.json']);
    assert.deepEqual(JSON.parse(readFileSync(join(nested, 'sess-0300.json'), 'utf8')), { sessionId: 'sess-0300', status: 'open' });
  });

  it('session-start run as a hook creates a missing folder and opens the entry in it', () => {
    const nested = join(dir, 'fresh', 'registry');
    const r = runHook('session-start', JSON.stringify({ session_id: 'sess-0301', cwd: '/work/alpha' }), { MAGCC_SESSIONS_DIR: nested });
    assert.equal(r.code, 0);
    assert.deepEqual(readdirSync(nested), ['sess-0301.json']);
    const entry = JSON.parse(readFileSync(join(nested, 'sess-0301.json'), 'utf8'));
    assert.equal(entry['status'], 'open');
    assert.equal(entry['cwd'], '/work/alpha');
  });
});

describe('sessions-registry: an empty MAGCC_SESSIONS_DIR counts as not set', () => {
  it('sessionsDir() falls back to <home>/.magcc/sessions when the variable is the empty string', () => {
    const home = join(dir, 'home-empty');
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.MAGCC_SESSIONS_DIR = '';
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      assert.equal(sessionsDir(), join(home, '.magcc', 'sessions'));
      assert.equal(sessionEntryPath('sess-0310'), join(home, '.magcc', 'sessions', 'sess-0310.json'));
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('a hook started with an empty variable writes under <home>/.magcc/sessions', () => {
    const home = join(dir, 'home-hook');
    const r = runHook('session-start', JSON.stringify({ session_id: 'sess-0311', cwd: '/work/alpha' }), {
      MAGCC_SESSIONS_DIR: '',
      HOME: home,
      USERPROFILE: home,
    });
    assert.equal(r.code, 0);
    assert.deepEqual(readdirSync(join(home, '.magcc', 'sessions')), ['sess-0311.json']);
    assert.equal(existsSync(join(dir, 'sess-0311.json')), false);
  });
});

describe('session-end: a previous file that is valid JSON but not an object', () => {
  it('falls back to the minimal entry for a JSON text, a number, a boolean and null', () => {
    for (const raw of ['"text"', '42', 'null', 'true']) {
      writeFileSync(join(dir, 'sess-0320.json'), raw);
      endEvaluate({ session_id: 'sess-0320' });
      const entry = readEntry('sess-0320');
      assert.deepEqual(Object.keys(entry).sort(), ['endedAt', 'sessionId', 'status'], raw);
      assert.equal(entry['sessionId'], 'sess-0320', raw);
      assert.equal(entry['status'], 'ended', raw);
      assert.match(entry['endedAt'], ISO, raw);
    }
  });
});

describe('session-end: a previous file that is a JSON list', () => {
  // A list is not an entry: it must give the minimal entry too, not its indexes spread into one.
  it('falls back to the minimal entry', () => {
    writeFileSync(join(dir, 'sess-0321.json'), '[1,2]');
    endEvaluate({ session_id: 'sess-0321' });
    const entry = readEntry('sess-0321');
    assert.deepEqual(Object.keys(entry).sort(), ['endedAt', 'sessionId', 'status']);
    assert.equal(entry['sessionId'], 'sess-0321');
  });
});

describe('session-start: the cwd of the payload', () => {
  it('keeps an empty cwd as it is instead of replacing it with the working folder', () => {
    startEvaluate({ session_id: 'sess-0330', cwd: '' });
    assert.equal(readEntry('sess-0330')['cwd'], '');
  });
});
