// Tests of the pure core of the session tooling and of the harness adapter.
//
//   scripts/lib/sessions-core.mjs          pure: no disk, no environment, no sub-process
//   scripts/lib/harness/claude-code.mjs    the only adapter: argv builders and parsers, nothing is run
//   scripts/lib/harness/index.mjs          adapterFor(id): the adapter, or null for an unknown id
//
// The modules are imported by name and read lazily: a missing module or export fails the tests that
// need it with a message that says so, never the whole file with a link error.
//
// Contract fixed here, in the order of the file:
//   journal        parseJournal, journalEvent, serializeLine, journalPath, orchestratorAddress
//   snapshot       snapshot, stateChanges, lastVerdict, lastActiveStateTs
//   close          closeBranches, closeGuard, latestTimestamp, parseWorktreesPorcelain, discoveryCommands,
//                  closeCandidates, addDirGuard, forgeFromRemote, pullState, collectCommands, factsFromCollect
//   launch         permissionGuard, promptSuffix, validatePrompt, readPolicy
//   adapter        id, provider, listArgv, parseSessions, launchArgv, parseLaunchOutput, stopArgv, permissionFiles
//
// Every message in a `warnings` array is a whole line that starts with "warning: ". Field names of the
// journal and of the facts are written with brackets or destructuring where a word of the host list
// (name, to, pid, at, id, host, ...) would otherwise read as a dotted host name.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FIXTURES = fileURLToPath(new URL('./fixtures/sessions/harness', import.meta.url));
const fixtureText = (file) => readFileSync(join(FIXTURES, file), 'utf8');
const REAL_POLICY = fileURLToPath(new URL('../setup/model-policy.toml', import.meta.url));

async function load(relative) {
  try {
    return { module: await import(new URL(relative, import.meta.url).href), error: null };
  } catch (error) {
    return { module: {}, error };
  }
}

/** A view of a module that throws a readable error for a member that is not there. */
function strict(label, loaded) {
  return new Proxy({}, {
    get(_target, key) {
      if (typeof key !== 'string') return undefined;
      if (!(key in loaded.module)) {
        const why = loaded.error ? `the module does not load (${loaded.error['message']})` : 'it is not exported';
        throw new Error(`${label}: "${key}" is missing: ${why}`);
      }
      return loaded.module[key];
    },
  });
}

/** assert.throws that does not take the "member is missing" error of the lazy loader for a refusal. */
function refuses(fn, label) {
  assert.throws(fn, (error) => !/^[\w/-]+: "[^"]+" is missing: /.test(String(error?.message)), label);
}

// Replay: MAGCC_JUDGE_LIB=<folder> points the core at another `scripts/lib` folder (a throw-away reference, for instance).
const coreLoaded = await load(process.env['MAGCC_JUDGE_LIB'] ? pathToFileURL(join(process.env['MAGCC_JUDGE_LIB'], 'sessions-core.mjs')).href : '../scripts/lib/sessions-core.mjs');
const claudeLoaded = await load('../scripts/lib/harness/claude-code.mjs');
const indexLoaded = await load('../scripts/lib/harness/index.mjs');
const core = strict('sessions-core', coreLoaded);
const claude = strict('harness/claude-code', claudeLoaded);
const registry = strict('harness/index', indexLoaded);

const NOW = new Date('2026-12-10T21:00:00.000Z');
// Assembled from parts: written in one piece, the name would read as a dotted host name.
const LOCAL_SETTINGS = ['settings', 'local', 'json'].join('.');
const SID = '00a7da8f-e8f1-46fd-94c0-dfb7b01b5b56';
const REF = '00a7da8f';
const sorted = (list) => [...list].sort();
const CONTROL = /[\u0000-\u001f\u007f]/;

// ---------------------------------------------------------------------------------------------
describe('closed vocabularies', () => {
  it('has the eight events, the eight states, the three verdicts and the twenty-seven reasons of the contract', () => {
    // R2: the journal also records the tmux `window` event; R5 adds `assigned`, `proposal-withdrawn` and `close-forced`. The eight original
    // events keep their order, the place of the others is free.
    const later = ['window', 'assigned', 'proposal-withdrawn', 'close-forced'];
    assert.deepEqual(
      [...core.EVENTS].filter((event) => !later.includes(event)),
      ['launched', 'state', 'close-refused', 'closed', 'verdict', 'orchestrator', 'report', 'cleaned'],
    );
    for (const event of later) assert.ok(core.EVENTS.includes(event), `the journal vocabulary has the ${event} event`);
    assert.deepEqual(
      [...core.STATES],
      ['working', 'blocked', 'idle', 'stopped', 'done', 'failed', 'closed', 'unknown'],
    );
    // R5 adds the public verdict `pushed` (the work is pushed and a merge is pending).
    assert.deepEqual([...core.VERDICTS], ['closable', 'remaining', 'pushed']);
    assert.deepEqual([...core.REASONS], [
      'not-registered', 'session-active', 'state-unreadable', 'plan-not-done', 'change-open', 'worktree-dirty',
      'unpushed-commits', 'unknown-branch', 'verdict-missing', 'verdict-remaining', 'verdict-stale', 'facts-unreadable',
      'session-not-found', 'session-ambiguous', 'self', 'not-linked-worktree', 'worktree-shared', 'protected-branch',
      'change-not-merged', 'not-integrated', 'other-work-not-integrated', 'cost-unreadable', 'stop-failed', 'partial-cleanup',
      // R5: the reasons of the options of `close` (`--force`, `--relieved-by`).
      'attribution-doubtful', 'successor-not-found', 'plan-different',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('journalPath(dir)', () => {
  it('is journal.jsonl straight inside the folder, never a .json file that the entry readers would pick up', () => {
    const p = core.journalPath('/var/lib/tool/sessions');
    assert.equal(p, '/var/lib/tool/sessions/journal.jsonl');
    assert.equal(p.endsWith('.json'), false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('journalEvent(fields, { now }) -> { line, warnings }', () => {
  const ev = (fields) => core.journalEvent(fields, { now: NOW });

  it('builds a schema 1 line with the injected clock and the fields of the contract', () => {
    const { line, warnings } = ev({
      event: 'launched', name: 'PLAN-A', ref: REF, sessionId: SID, pid: 4093366, plan: '/repo-wt/a/plan.agent.md',
      repo: '/repo', worktree: '/repo-wt/a', state: 'working',
    });
    assert.deepEqual(warnings, []);
    assert.deepEqual(line, {
      schema: 1, ts: '2026-12-10T21:00:00.000Z', event: 'launched', name: 'PLAN-A', ref: REF, sessionId: SID,
      pid: 4093366, plan: '/repo-wt/a/plan.agent.md', repo: '/repo', worktree: '/repo-wt/a', state: 'working',
    });
  });

  it('accepts the eight events', () => {
    for (const event of ['launched', 'state', 'close-refused', 'closed', 'verdict', 'orchestrator', 'report', 'cleaned']) {
      const extra = event === 'verdict' ? { verdict: 'remaining' } : {};
      assert.equal(ev({ event, name: 'N', ...extra }).line['event'], event, event);
    }
  });

  it('drops a line whose event is outside the vocabulary, with a warning, and never casts it', () => {
    for (const event of ['launch', 'LAUNCHED', 'delete', 'started', 'close', '', undefined, 3, null]) {
      const r = ev({ event, name: 'N' });
      assert.equal(r.line, null, String(event));
      assert.equal(r.warnings.length, 1, String(event));
      assert.match(r.warnings[0], /^warning: /);
    }
  });

  it('drops a line without a usable session name', () => {
    for (const name of [undefined, null, '', '   ', '\n\t', 42]) {
      const r = ev({ event: 'launched', name });
      assert.equal(r.line, null, JSON.stringify(name));
      assert.match(r.warnings[0], /^warning: /);
    }
    assert.equal(ev(undefined).line, null);
    assert.equal(ev('launched').line, null);
  });

  it('accepts the eight states and replaces any other by unknown, with a warning that names it', () => {
    for (const state of ['working', 'blocked', 'idle', 'stopped', 'done', 'failed', 'closed', 'unknown']) {
      const r = ev({ event: 'state', name: 'N', state });
      assert.equal(r.line['state'], state);
      assert.deepEqual(r.warnings, []);
    }
    const bad = ev({ event: 'state', name: 'N', state: 'zombie' });
    assert.equal(bad.line['state'], 'unknown');
    assert.equal(bad.warnings.length, 1);
    assert.match(bad.warnings[0], /^warning: /);
    assert.ok(bad.warnings[0].includes('zombie'), bad.warnings[0]);
    assert.equal(ev({ event: 'state', name: 'N', state: 'paused' }).line['state'], 'unknown');
  });

  it('puts reasons on a close-refused line only, keeps the ones of the vocabulary, in order', () => {
    const refused = ev({ event: 'close-refused', name: 'N', reasons: ['change-open', 'verdict-missing'] }).line;
    assert.deepEqual(refused['reasons'], ['change-open', 'verdict-missing']);
    assert.deepEqual(ev({ event: 'close-refused', name: 'N' }).line['reasons'], []);
    for (const event of ['launched', 'state', 'closed', 'report']) {
      assert.equal('reasons' in ev({ event, name: 'N', reasons: ['change-open'] }).line, false, event);
    }
  });

  it('accepts the twenty-seven reasons and drops the others with a warning each', () => {
    const all = [
      'not-registered', 'session-active', 'state-unreadable', 'plan-not-done', 'change-open', 'worktree-dirty',
      'unpushed-commits', 'unknown-branch', 'verdict-missing', 'verdict-remaining', 'verdict-stale', 'facts-unreadable',
      'session-not-found', 'session-ambiguous', 'self', 'not-linked-worktree', 'worktree-shared', 'protected-branch',
      'change-not-merged', 'not-integrated', 'other-work-not-integrated', 'cost-unreadable', 'stop-failed', 'partial-cleanup',
      'attribution-doubtful', 'successor-not-found', 'plan-different',
    ];
    const r = ev({ event: 'close-refused', name: 'N', reasons: [...all, 'open-change', 'whatever', 7] });
    assert.deepEqual(r.line['reasons'], all);
    assert.equal(r.warnings.length, 3);
    for (const w of r.warnings) assert.match(w, /^warning: /);
  });

  it('puts the verdict on a verdict line only; another value drops the line with a warning', () => {
    assert.equal(ev({ event: 'verdict', name: 'N', verdict: 'closable' }).line['verdict'], 'closable');
    assert.equal(ev({ event: 'verdict', name: 'N', verdict: 'remaining' }).line['verdict'], 'remaining');
    for (const verdict of ['maybe', 'closed', 'CLOSABLE', '', undefined, 1]) {
      const r = ev({ event: 'verdict', name: 'N', verdict });
      assert.equal(r.line, null, String(verdict));
      assert.match(r.warnings[0], /^warning: /);
    }
    assert.equal('verdict' in ev({ event: 'launched', name: 'N', verdict: 'closable' }).line, false);
  });

  it('keeps the destination and the first line of the summary on a report line only', () => {
    const long = `first line ${'x'.repeat(400)}\nsecond line`;
    const { line } = ev({ event: 'report', name: 'N', to: 'ORCH', summary: `\n  ${long}` });
    assert.equal(line['to'], 'ORCH');
    assert.ok(line['summary'].length <= 200);
    assert.ok(line['summary'].startsWith('first line xxx'));
    assert.equal(line['summary'].includes('second line'), false);
    assert.equal(ev({ event: 'report', name: 'N', summary: '\n\n  short line  \nsecond line' }).line['summary'], 'short line');
    for (const event of ['launched', 'closed', 'orchestrator']) {
      const other = ev({ event, name: 'N', to: 'ORCH', summary: 'hello' }).line;
      assert.equal('to' in other, false, event);
      assert.equal('summary' in other, false, event);
    }
  });

  it('is a closed schema: no field outside the contract is copied, whatever it is called', () => {
    const { line } = ev({
      event: 'launched', name: 'N', surprise: 'x', token: 'sk-SECRET', socket: 'x', cwd: '/x', evt: 'launched',
    });
    assert.deepEqual(sorted(Object.keys(line)), ['event', 'name', 'schema', 'ts']);
  });

  it('writes no control character in any text field: one line is one event', () => {
    const { line } = ev({
      event: 'launched', name: 'A\nB', ref: 'r\r\n', sessionId: 's\u0000x', plan: 'p\tq', repo: 'r\u007fs', worktree: 'w\u001bx',
    });
    for (const key of ['name', 'ref', 'sessionId', 'plan', 'repo', 'worktree']) {
      assert.equal(CONTROL.test(line[key]), false, key);
    }
    assert.equal(line['name'], 'A B');
    assert.equal(core.serializeLine(line).split('\n').length, 2);
  });

  it('keeps pid only when it is a positive integer', () => {
    assert.equal(ev({ event: 'state', name: 'N', pid: 41001 }).line['pid'], 41001);
    for (const pid of [0, -1, 1.5, '41001', null, NaN, Infinity]) {
      assert.equal('pid' in ev({ event: 'state', name: 'N', pid }).line, false, String(pid));
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('serializeLine(line) and parseJournal(text) -> { entries, warnings }', () => {
  const L = (extra) => JSON.stringify({ schema: 1, ts: '2026-12-10T21:00:00.000Z', name: 'N', ...extra });

  it('serializes one JSON line ended by a newline, and reads it back identical', () => {
    const line = { schema: 1, ts: '2026-12-10T21:00:00.000Z', event: 'launched', name: 'N', plan: 'a\nb' };
    const text = core.serializeLine(line);
    assert.ok(text.endsWith('\n'));
    assert.equal(text.indexOf('\n'), text.length - 1, 'only one physical line');
    assert.deepEqual(core.parseJournal(text).entries, [line]);
  });

  it('reads the valid lines in order and drops the others, one warning per dropped line', () => {
    const text = [
      L({ event: 'launched', ref: 'a' }), '', 'not json', '[1,2]', '42', L({ event: 'zzz' }),
      JSON.stringify({ schema: 2, event: 'launched', ts: 'x' }), L({ event: 'state', state: 'working' }), '{"trunc',
    ].join('\n');
    const { entries, warnings } = core.parseJournal(text);
    assert.deepEqual(entries.map((e) => e['event']), ['launched', 'state']);
    assert.equal(warnings.length, 6);
    for (const w of warnings) assert.match(w, /^warning: /);
  });

  it('drops a line that names its event with another key', () => {
    const other = JSON.stringify({ schema: 1, ts: '2026-12-10T21:00:00.000Z', evt: 'launched', name: 'N' });
    const { entries, warnings } = core.parseJournal(`${other}\n`);
    assert.deepEqual(entries, []);
    assert.equal(warnings.length, 1);
  });

  it('gives no entry and no exception for an empty or non-text input', () => {
    for (const bad of ['', undefined, null, 42, {}]) assert.deepEqual(core.parseJournal(bad).entries, []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('orchestratorAddress(entries): the LAST orchestrator event', () => {
  const o = (name, pid, ts, extra = {}) => ({
    schema: 1, ts, event: 'orchestrator', name, ref: name.slice(0, 8), sessionId: `${name}-sid`, pid, ...extra,
  });

  it('is the last one posted (a rename wins); other events are ignored', () => {
    const entries = [
      o('OLD-ORCH', 1, '2026-12-10T10:00:00.000Z'),
      { schema: 1, ts: '2026-12-10T11:00:00.000Z', event: 'state', name: 'X' },
      o('NEW-ORCH', 2, '2026-12-10T12:00:00.000Z'),
      { schema: 1, ts: '2026-12-10T13:00:00.000Z', event: 'launched', name: 'Y' },
    ];
    assert.deepEqual(core.orchestratorAddress(entries), {
      name: 'NEW-ORCH', ref: 'NEW-ORCH', sessionId: 'NEW-ORCH-sid', pid: 2, setAt: '2026-12-10T12:00:00.000Z',
    });
  });

  it('gives null for the missing fields of an address that has a name', () => {
    const bare = { schema: 1, ts: '2026-12-10T12:00:00.000Z', event: 'orchestrator', name: 'ORCH' };
    assert.deepEqual(core.orchestratorAddress([bare]), { name: 'ORCH', ref: null, sessionId: null, pid: null, setAt: '2026-12-10T12:00:00.000Z' });
  });

  it('is null when none was posted or the input is unreadable; a launched line is never an address', () => {
    assert.equal(core.orchestratorAddress([]), null);
    assert.equal(core.orchestratorAddress([{ event: 'launched', name: 'N' }]), null);
    assert.equal(core.orchestratorAddress([{ event: 'orchestrator', name: '' }]), null);
    assert.equal(core.orchestratorAddress(undefined), null);
  });
});

// ---------------------------------------------------------------------------------------------
describe('snapshot(entries, hookEntries, liveSessions, { now })', () => {
  const SNAP_NOW = new Date('2026-12-10T22:00:00.000Z');
  const SID_B = '0f0f0f0f-0000-4000-8000-0000000000b2';
  const live = (extra = {}) => ({
    ref: REF, sessionId: SID, name: 'PLAN-A', pid: 41001, cwd: '/repo-wt/a', kind: 'background', state: 'working', ...extra,
  });
  const orchestrator = { ref: '0f0f0f0f', sessionId: SID_B, name: 'ORCH-MAIN', pid: 41002, cwd: '/repo', kind: 'interactive', state: 'working' };
  const entries = [
    { schema: 1, ts: '2026-12-10T19:00:00.000Z', event: 'orchestrator', name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_B, pid: 41002 },
    {
      schema: 1, ts: '2026-12-10T19:17:00.000Z', event: 'launched', name: 'PLAN-A', ref: REF, sessionId: SID,
      plan: '/repo-wt/a/plan.agent.md', repo: '/repo', worktree: '/repo-wt/a', state: 'working',
    },
  ];
  // The hook entry carries the pid of a throwaway wrapper: it must never take part in the join.
  const hooks = [{ sessionId: SID, pid: 344535, cwd: '/repo-wt/a', status: 'open', artifacts: [{ type: 'branch', ref: 'feat/x', at: '2026-12-10T19:30:00.000Z' }] }];
  const snap = (over = {}) => core.snapshot(over.entries ?? entries, over.hooks ?? hooks, over.live ?? [live(), orchestrator], { now: SNAP_NOW });
  const byName = (s, wanted) => s['sessions'].find((x) => x['name'] === wanted);

  it('has the envelope of the contract: schema 1, generation time, orchestrator address, sessions', () => {
    const s = snap();
    assert.equal(s['schema'], 1);
    assert.equal(s['generatedAt'], '2026-12-10T22:00:00.000Z');
    assert.equal(s['orchestrator']['name'], 'ORCH-MAIN');
    assert.ok(Array.isArray(s['sessions']));
  });

  it('gives each session exactly the fields of the contract', () => {
    for (const x of snap()['sessions']) {
      assert.deepEqual(sorted(Object.keys(x)), sorted([
        'name', 'ref', 'sessionId', 'pid', 'plan', 'repo', 'worktree', 'state', 'launchedAt', 'closedAt', 'lastEvent', 'artifacts', 'unmanaged',
      ]));
    }
  });

  it('joins a launched session by sessionId: pid and state come from the live session, artifacts from the hook entry', () => {
    const x = byName(snap(), 'PLAN-A');
    assert.deepEqual(x, {
      name: 'PLAN-A', ref: REF, sessionId: SID, pid: 41001, plan: '/repo-wt/a/plan.agent.md', repo: '/repo', worktree: '/repo-wt/a',
      state: 'working', launchedAt: '2026-12-10T19:17:00.000Z', closedAt: null, lastEvent: 'launched',
      artifacts: hooks[0]['artifacts'], unmanaged: false,
    });
    assert.notEqual(x['pid'], 344535);
  });

  it('never joins by pid: a hook entry that has the live pid but another sessionId is not attached', () => {
    const impostor = [{ sessionId: 'someone-else', pid: 41001, artifacts: [{ type: 'branch', ref: 'feat/other', at: '2026-12-10T19:30:00.000Z' }] }];
    assert.deepEqual(byName(snap({ hooks: impostor }), 'PLAN-A')['artifacts'], []);
  });

  it('never joins by name: a live session with the same name but another sessionId stays unmanaged', () => {
    const other = live({ sessionId: 'ffffffff-0000-4000-8000-00000000ffff', ref: 'ffffffff', pid: 41009 });
    const s = snap({ live: [other] });
    const rows = s['sessions'].filter((x) => x['name'] === 'PLAN-A');
    assert.equal(rows.length, 2);
    assert.equal(rows.find((x) => x['sessionId'] === 'ffffffff-0000-4000-8000-00000000ffff')['unmanaged'], true);
    const recorded = rows.find((x) => x['sessionId'] === SID);
    assert.equal(recorded['unmanaged'], false);
    assert.equal(recorded['state'], 'unknown', 'a recorded session that is not live is unknown, never working');
    assert.equal(recorded['pid'], null);
  });

  it('marks a live session that is not in the journal as unmanaged; the posted orchestrator is managed', () => {
    const stranger = { ref: 'deadbeef', sessionId: 'deadbeef-0000-4000-8000-0000000000c3', name: 'PLAN-FINISHED', pid: null, cwd: '/repo', kind: 'background', state: 'done' };
    const s = snap({ live: [live(), orchestrator, stranger] });
    const x = byName(s, 'PLAN-FINISHED');
    assert.equal(x['unmanaged'], true);
    assert.equal(x['state'], 'done');
    assert.equal(x['plan'], null);
    assert.equal(x['worktree'], null);
    assert.equal(x['lastEvent'], null);
    assert.equal(byName(s, 'ORCH-MAIN')['unmanaged'], false);
  });

  it('reads a recorded session that left the live list as closed after a closed event, unknown otherwise', () => {
    const closed = [...entries, { schema: 1, ts: '2026-12-10T21:30:00.000Z', event: 'closed', name: 'PLAN-A', sessionId: SID }];
    const gone = byName(snap({ entries: closed, live: [] }), 'PLAN-A');
    assert.equal(gone['state'], 'closed');
    assert.equal(gone['closedAt'], '2026-12-10T21:30:00.000Z');
    assert.equal(gone['lastEvent'], 'closed');
    const lost = byName(snap({ live: [] }), 'PLAN-A');
    assert.equal(lost['state'], 'unknown');
    assert.equal(lost['pid'], null);
  });

  it('keeps a live active state over an old closed event, and reads closed over a terminal one', () => {
    const closed = [...entries, { schema: 1, ts: '2026-12-10T21:30:00.000Z', event: 'closed', name: 'PLAN-A', sessionId: SID }];
    assert.equal(byName(snap({ entries: closed, live: [live({ state: 'stopped' })] }), 'PLAN-A')['state'], 'closed');
    assert.equal(byName(snap({ entries: closed, live: [live({ state: 'working' })] }), 'PLAN-A')['state'], 'working');
  });

  it('joins a launch recorded without a sessionId through its short ref, and takes the live sessionId', () => {
    const noSid = [{ schema: 1, ts: '2026-12-10T19:17:00.000Z', event: 'launched', name: 'PLAN-A', ref: REF, plan: '/repo-wt/a/plan.agent.md' }];
    const x = byName(snap({ entries: noSid, live: [live()] }), 'PLAN-A');
    assert.equal(x['sessionId'], SID);
    assert.equal(x['pid'], 41001);
    assert.equal(x['unmanaged'], false);
  });

  it('gives an empty valid snapshot for unreadable inputs', () => {
    const s = core.snapshot(undefined, undefined, undefined, { now: SNAP_NOW });
    assert.equal(s['schema'], 1);
    assert.equal(s['orchestrator'], null);
    assert.deepEqual(s['sessions'], []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('stateChanges(entries, snapshot): the transitions to record', () => {
  const entries = [
    { schema: 1, ts: '2026-12-10T19:17:00.000Z', event: 'launched', name: 'PLAN-A', ref: REF, sessionId: SID, state: 'working' },
  ];
  const withState = (state, extra = {}) => ({
    sessions: [{ name: 'PLAN-A', ref: REF, sessionId: SID, state, unmanaged: false, ...extra }],
  });

  it('reports a session whose state differs from the last recorded one', () => {
    assert.deepEqual(core.stateChanges(entries, withState('done')), [{ name: 'PLAN-A', ref: REF, sessionId: SID, state: 'done' }]);
  });

  it('reports nothing when the state is the recorded one, whichever line recorded it', () => {
    assert.deepEqual(core.stateChanges(entries, withState('working')), []);
    const later = [...entries, { schema: 1, ts: '2026-12-10T20:00:00.000Z', event: 'state', name: 'PLAN-A', sessionId: SID, state: 'done' }];
    assert.deepEqual(core.stateChanges(later, withState('done')), []);
    assert.equal(core.stateChanges(later, withState('working')).length, 1);
  });

  it('never reports an unmanaged session, the closed state (the closed event records it) or a state outside the table', () => {
    assert.deepEqual(core.stateChanges(entries, withState('done', { unmanaged: true })), []);
    assert.deepEqual(core.stateChanges(entries, withState('closed')), []);
    assert.deepEqual(core.stateChanges(entries, withState('zombie')), []);
    assert.deepEqual(core.stateChanges(entries, { sessions: [{ name: 'GHOST', ref: 'cafecafe', sessionId: 'cafecafe-x', state: 'done', unmanaged: false }] }), []);
    assert.deepEqual(core.stateChanges(entries, undefined), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('lastVerdict(entries, session) and lastActiveStateTs(entries, session)', () => {
  const SID_OLD = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const line = (event, ts, extra = {}, sessionId = SID, name = 'PLAN-T') => ({ schema: 1, ts, event, name, ref: sessionId.slice(0, 8), sessionId, ...extra });
  const entries = [
    line('launched', '2026-12-10T08:00:00.000Z', {}, SID_OLD),
    line('verdict', '2026-12-10T09:00:00.000Z', { verdict: 'closable' }, SID_OLD),
    line('closed', '2026-12-10T10:00:00.000Z', {}, SID_OLD),
    line('launched', '2026-12-10T11:00:00.000Z'),
    line('verdict', '2026-12-10T12:00:00.000Z', { verdict: 'remaining' }),
    line('state', '2026-12-10T13:00:00.000Z', { state: 'working' }),
    line('state', '2026-12-10T13:30:00.000Z', { state: 'done' }),
    line('verdict', '2026-12-10T14:00:00.000Z', { verdict: 'closable' }),
  ];
  const session = (sessionId) => ({ name: 'PLAN-T', ref: sessionId.slice(0, 8), sessionId });

  it('is the last verdict of the session', () => {
    assert.deepEqual(core.lastVerdict(entries, session(SID)), { verdict: 'closable', ts: '2026-12-10T14:00:00.000Z' });
  });

  it('is null when the session has none', () => {
    assert.equal(core.lastVerdict([line('launched', '2026-12-10T11:00:00.000Z')], session(SID)), null);
    assert.equal(core.lastVerdict(undefined, session(SID)), null);
  });

  it('does not let a namesake inherit the verdict of a closed session (a session that has an id is never matched by name)', () => {
    const fresh = [...entries.slice(0, 3), line('launched', '2026-12-10T11:00:00.000Z')];
    assert.equal(core.lastVerdict(fresh, session(SID)), null);
    assert.deepEqual(core.lastVerdict(fresh, session(SID_OLD)), { verdict: 'closable', ts: '2026-12-10T09:00:00.000Z' });
    assert.equal(core.lastVerdict(entries, { name: 'PLAN-T', ref: 'cafecafe', sessionId: 'cafecafe-0000-4000-8000-00000000cafe' }), null, 'an id that is in no record is not resolved by the name');
  });

  it('matches a session without an id by its short ref, then by its name, among the records that have no id either', () => {
    const noId = [
      { schema: 1, ts: '2026-12-10T11:00:00.000Z', event: 'launched', name: 'PLAN-T', ref: REF },
      { schema: 1, ts: '2026-12-10T12:00:00.000Z', event: 'verdict', name: 'PLAN-T', ref: REF, verdict: 'closable' },
    ];
    assert.equal(core.lastVerdict(noId, { name: 'OTHER', ref: REF, sessionId: null })['verdict'], 'closable');
    assert.equal(core.lastVerdict(noId, { name: 'PLAN-T', ref: null, sessionId: null })['verdict'], 'closable');
    assert.equal(core.lastVerdict(noId, { name: 'ANOTHER', ref: 'cafecafe', sessionId: null }), null);
  });

  it('gives the time of the last transition to an active state (working or blocked) of that session', () => {
    assert.equal(core.lastActiveStateTs(entries, session(SID)), '2026-12-10T13:00:00.000Z');
    const resumed = [...entries, line('state', '2026-12-10T15:00:00.000Z', { state: 'blocked' })];
    assert.equal(core.lastActiveStateTs(resumed, session(SID)), '2026-12-10T15:00:00.000Z');
  });

  it('ignores idle and terminal transitions, and the transitions of another session; null when none', () => {
    const quiet = [line('launched', '2026-12-10T11:00:00.000Z'), line('state', '2026-12-10T12:00:00.000Z', { state: 'idle' }), line('state', '2026-12-10T13:00:00.000Z', { state: 'done' })];
    assert.equal(core.lastActiveStateTs(quiet, session(SID)), null);
    assert.equal(core.lastActiveStateTs(entries, session(SID_OLD)), null);
  });
});

// ---------------------------------------------------------------------------------------------
describe('closeBranches(artifacts, git) -> { branches, unknown }', () => {
  it('is the de-duplicated union of the branch artifacts and of what git sees (artifacts alone are not enough)', () => {
    const r = core.closeBranches(
      [{ type: 'branch', ref: 'feat/a' }, { type: 'change', ref: 'https://forge.example.com/c/1' }, { type: 'branch', ref: 'feat/b' }],
      { current: 'feat/b', branches: ['feat/c'] },
    );
    assert.deepEqual(sorted(r['branches']), ['feat/a', 'feat/b', 'feat/c']);
    assert.equal(r['unknown'], false);
  });

  it('knows the branch from git alone when no artifact was recorded; knows nothing without either', () => {
    assert.deepEqual(core.closeBranches([], { current: 'feat/x', branches: [] }), { branches: ['feat/x'], unknown: false });
    assert.equal(core.closeBranches([], { current: null, branches: [] })['unknown'], true);
    assert.equal(core.closeBranches(undefined, undefined)['unknown'], true);
  });

  it('is unknown when the current branch is not identified, even if other branches exist (detached head)', () => {
    assert.equal(core.closeBranches([{ type: 'branch', ref: 'feat/a' }], { current: null, branches: [] })['unknown'], true);
    assert.equal(core.closeBranches([{ type: 'branch', ref: 'feat/a' }], { current: '', branches: ['feat/a'] })['unknown'], true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('closeGuard(facts) -> { ok, reasons }: fail closed, reason by reason', () => {
  const OK = () => ({
    registered: true,
    state: 'stopped',
    plan: { status: 'done' },
    changes: [{ state: 'merged' }],
    worktrees: [{ path: '/repo-wt/a', clean: true }],
    branches: [{ name: 'feat/x', pushed: true }],
    branchUnknown: false,
    verdict: { verdict: 'closable', ts: '2026-12-10T21:00:00.000Z' },
    lastArtifactTs: '2026-12-10T20:00:00.000Z',
    lastStateTs: '2026-12-10T20:30:00.000Z',
  });
  const reasonsOf = (facts) => sorted(core.closeGuard(facts)['reasons']);

  it('lets everything through, with no reason, when every condition holds', () => {
    assert.deepEqual(core.closeGuard(OK()), { ok: true, reasons: [] });
  });

  it('lets the terminal states through (stopped, done, failed)', () => {
    for (const state of ['stopped', 'done', 'failed']) assert.equal(core.closeGuard({ ...OK(), state })['ok'], true, state);
  });

  const CASES = [
    ['not-registered', { registered: false }],
    ['session-active', { state: 'working' }],
    ['session-active', { state: 'blocked' }],
    ['session-active', { state: 'idle' }],
    ['state-unreadable', { state: 'unknown' }],
    ['state-unreadable', { state: undefined }],
    ['state-unreadable', { state: 'zombie' }],
    ['plan-not-done', { plan: { status: 'in-progress' } }],
    ['plan-not-done', { plan: { status: 'draft' } }],
    ['change-open', { changes: [{ state: 'merged' }, { state: 'opened' }] }],
    ['change-open', { changes: [{ state: 'locked' }] }],
    ['worktree-dirty', { worktrees: [{ path: '/repo-wt/a', clean: false }] }],
    ['unpushed-commits', { branches: [{ name: 'feat/x', pushed: false }] }],
    ['unknown-branch', { branchUnknown: true }],
    ['verdict-missing', { verdict: null }],
    ['verdict-remaining', { verdict: { verdict: 'remaining', ts: '2026-12-10T21:00:00.000Z' } }],
    ['verdict-stale', { verdict: { verdict: 'closable', ts: '2026-12-10T19:00:00.000Z' } }],
    ['verdict-stale', { lastStateTs: '2026-12-10T23:00:00.000Z' }],
    ['verdict-stale', { lastArtifactTs: '2026-12-10T21:00:00.001Z' }],
    ['facts-unreadable', { plan: 'done' }],
  ];
  for (const [reason, delta] of CASES) {
    it(`refuses with ${reason} for ${JSON.stringify(delta)}`, () => {
      const g = core.closeGuard({ ...OK(), ...delta });
      assert.equal(g['ok'], false);
      assert.ok(g['reasons'].includes(reason), JSON.stringify(g));
      for (const r of g['reasons']) assert.ok(core.REASONS.includes(r), r);
    });
  }

  it('gives exactly one reason when exactly one fact is wrong, and every reason when several are', () => {
    assert.deepEqual(reasonsOf({ ...OK(), changes: [{ state: 'opened' }] }), ['change-open']);
    assert.deepEqual(
      reasonsOf({ ...OK(), changes: [{ state: 'opened' }], plan: { status: 'draft' }, branches: [{ name: 'b', pushed: false }] }),
      ['change-open', 'plan-not-done', 'unpushed-commits'],
    );
  });

  it('refuses a session that is not registered with that reason alone, whatever the other facts say', () => {
    assert.deepEqual(core.closeGuard({ ...OK(), registered: false, state: 'working', plan: null }), { ok: false, reasons: ['not-registered'] });
    for (const registered of ['yes', 1, undefined, null]) assert.deepEqual(core.closeGuard({ ...OK(), registered })['reasons'], ['not-registered'], String(registered));
  });

  it('refuses every missing fact: no fact is ok by default', () => {
    for (const key of Object.keys(OK())) {
      const facts = OK();
      delete facts[key];
      const g = core.closeGuard(facts);
      assert.equal(g['ok'], false, key);
      assert.ok(g['reasons'].length > 0, key);
    }
  });

  it('names a missing fact: not-registered, state-unreadable and verdict-missing for the three that have their own reason, facts-unreadable for the others', () => {
    const own = { registered: 'not-registered', state: 'state-unreadable', verdict: 'verdict-missing' };
    for (const key of Object.keys(OK())) {
      const facts = OK();
      delete facts[key];
      const expected = own[key] ?? 'facts-unreadable';
      assert.ok(core.closeGuard(facts)['reasons'].includes(expected), `${key} -> ${expected}`);
    }
  });

  it('refuses a fact of the wrong type with facts-unreadable', () => {
    const wrong = {
      'plan is a string': { plan: 'done' },
      'plan status is a number': { plan: { status: 7 } },
      'plan status is empty': { plan: { status: '' } },
      'changes is a string': { changes: 'x' },
      'a change is empty': { changes: [{}] },
      'a change state is a number': { changes: [{ state: 3 }] },
      'a change state is unknown': { changes: [{ state: 'weird' }] },
      'a change is null': { changes: [null] },
      'worktrees is an object': { worktrees: {} },
      'a worktree clean flag is a string': { worktrees: [{ path: '/w', clean: 'yes' }] },
      'a worktree clean flag is null': { worktrees: [{ path: '/w', clean: null }] },
      'a worktree is null': { worktrees: [null] },
      'branches is a string': { branches: 'x' },
      'a branch has no pushed flag': { branches: [{ name: 'b' }] },
      'a branch pushed flag is null': { branches: [{ name: 'b', pushed: null }] },
      'branchUnknown is a string': { branchUnknown: 'false' },
      'branchUnknown is a number': { branchUnknown: 0 },
      'branchUnknown is null': { branchUnknown: null },
      'lastArtifactTs is not a date': { lastArtifactTs: 'not a date' },
      'lastArtifactTs is a number': { lastArtifactTs: 42 },
      'lastArtifactTs is empty': { lastArtifactTs: '' },
      'lastStateTs is not a date': { lastStateTs: 'not a date' },
      'lastStateTs is a number': { lastStateTs: 42 },
      'verdict is a string': { verdict: 'closable' },
      'verdict has no time': { verdict: { verdict: 'closable' } },
      'verdict time is not a date': { verdict: { verdict: 'closable', ts: 'nope' } },
      'verdict time is a number': { verdict: { verdict: 'closable', ts: 42 } },
      'verdict value is unknown': { verdict: { verdict: 'maybe', ts: '2026-12-10T21:00:00.000Z' } },
    };
    for (const [label, delta] of Object.entries(wrong)) {
      const g = core.closeGuard({ ...OK(), ...delta });
      assert.equal(g['ok'], false, label);
      assert.ok(g['reasons'].includes('facts-unreadable'), `${label}: ${JSON.stringify(g)}`);
    }
  });

  it('refuses facts that are not an object at all', () => {
    for (const facts of [undefined, null, 'x', 42, [], true]) {
      assert.deepEqual(core.closeGuard(facts), { ok: false, reasons: ['facts-unreadable'] }, JSON.stringify(facts));
    }
    const g = core.closeGuard({});
    assert.equal(g['ok'], false);
    assert.ok(g['reasons'].length > 0);
  });

  it('accepts a null time for "nothing happened since" and does not call the verdict stale for it', () => {
    assert.deepEqual(core.closeGuard({ ...OK(), lastArtifactTs: null, lastStateTs: null }), { ok: true, reasons: [] });
  });

  it('calls the verdict stale only when something is strictly later: equal times are fine', () => {
    const at = '2026-12-10T21:00:00.000Z';
    assert.equal(core.closeGuard({ ...OK(), lastArtifactTs: at, lastStateTs: at })['ok'], true);
  });

  it('compares instants, not text: a later time written with an offset makes the verdict stale', () => {
    assert.deepEqual(reasonsOf({ ...OK(), lastArtifactTs: '2026-12-10T23:30:00+02:00' }), ['verdict-stale']);
    assert.equal(core.closeGuard({ ...OK(), lastArtifactTs: '2026-12-10T22:30:00+02:00' })['ok'], true);
  });

  it('says that something remains, and nothing else, for a remaining verdict even when it is also old', () => {
    const facts = { ...OK(), verdict: { verdict: 'remaining', ts: '2026-12-10T10:00:00.000Z' } };
    assert.deepEqual(core.closeGuard(facts)['reasons'], ['verdict-remaining']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('latestTimestamp(candidates)', () => {
  it('is the latest valid instant, normalised to UTC; invalid candidates are ignored', () => {
    assert.equal(
      core.latestTimestamp(['2026-12-10T20:00:00.000Z', 'garbage', null, undefined, 7, '2026-12-10T23:30:00+02:00', '']),
      '2026-12-10T21:30:00.000Z',
    );
  });

  it('is null when nothing is valid', () => {
    assert.equal(core.latestTimestamp([]), null);
    assert.equal(core.latestTimestamp([null, 'x']), null);
  });
});

// ---------------------------------------------------------------------------------------------
describe('parseWorktreesPorcelain(text) and discoveryCommands({ repo })', () => {
  it('reads every worktree with its branch, or null for a detached head', () => {
    const text = [
      'worktree /repo', 'HEAD 1111111111111111111111111111111111111111', 'branch refs/heads/main', '',
      'worktree /repo-wt/a', 'HEAD 2222222222222222222222222222222222222222', 'branch refs/heads/feat/x', '',
      'worktree /repo-wt/loose', 'HEAD 3333333333333333333333333333333333333333', 'detached', '',
    ].join('\n');
    assert.deepEqual(core.parseWorktreesPorcelain(text), [
      { path: '/repo', branch: 'main' },
      { path: '/repo-wt/a', branch: 'feat/x' },
      { path: '/repo-wt/loose', branch: null },
    ]);
  });

  it('gives nothing for an empty or non-text input', () => {
    for (const bad of ['', undefined, null, 42]) assert.deepEqual(core.parseWorktreesPorcelain(bad), []);
  });

  it('builds the two read-only discovery commands, as argv arrays that start with git -C <absolute path>', () => {
    const cmds = core.discoveryCommands({ repo: '/repo' });
    assert.deepEqual(cmds.map((c) => c['argv']), [
      ['git', '-C', '/repo', 'worktree', 'list', '--porcelain'],
      ['git', '-C', '/repo', 'for-each-ref', '--format=%(committerdate:iso-strict)%09%(refname)', 'refs/heads'],
    ]);
    assert.equal(new Set(cmds.map((c) => c['key'])).size, 2);
    refuses(() => core.discoveryCommands({ repo: 'relative/repo' }));
  });
});

// ---------------------------------------------------------------------------------------------
describe('closeCandidates(input): the worktrees and branches to check before a close', () => {
  const LAUNCHED = '2026-12-10T10:00:00.000Z';
  const BEFORE = '2026-12-10T09:00:00.000Z';
  const AFTER = '2026-12-10T11:00:00.000Z';
  const MAIN = '/repo';
  const LAUNCH_WT = '/repo-wt/launch';
  const entry = (p, branch, born) => ({ path: p, branch, born });
  const refs = (...rows) => rows.map(([date, branch]) => `${date}\trefs/heads/${branch}`).join('\n');
  const input = (over = {}) => ({
    launchWorktree: LAUNCH_WT,
    artifactWorktrees: [],
    hookCwd: null,
    worktrees: [entry(MAIN, 'main', BEFORE), entry(LAUNCH_WT, 'feat/launch', BEFORE)],
    mainWorktree: MAIN,
    launchedAt: LAUNCHED,
    refs: refs([BEFORE, 'main'], [BEFORE, 'feat/launch']),
    ...over,
  });
  const run = (over) => core.closeCandidates(input(over));

  it('always retains the launch worktree, even one born before the launch, and its current branch; the main worktree is out', () => {
    const r = run();
    assert.equal(r['ok'], true);
    assert.deepEqual(r['reasons'], []);
    assert.deepEqual(r['worktrees'], [LAUNCH_WT]);
    assert.deepEqual(r['branches'], ['feat/launch']);
  });

  it('retains the launch worktree even when git no longer lists it (the caller ignores what is gone from the disk)', () => {
    const r = run({ worktrees: [entry(MAIN, 'main', BEFORE)] });
    assert.deepEqual(r['worktrees'], [LAUNCH_WT]);
  });

  it('excludes the main worktree wherever it comes from: new, named by an artifact, or the working directory of the hook', () => {
    const r = run({
      worktrees: [entry(MAIN, 'main', AFTER), entry(LAUNCH_WT, 'feat/launch', BEFORE)],
      artifactWorktrees: [MAIN],
      hookCwd: MAIN,
    });
    assert.deepEqual(r['worktrees'], [LAUNCH_WT]);
    assert.equal(r['branches'].includes('main'), false);
  });

  it('retains the main worktree when it is the launch worktree: the launch rule comes first and fails closed', () => {
    const r = run({ launchWorktree: MAIN });
    assert.deepEqual(r['worktrees'], [MAIN]);
    assert.ok(r['branches'].includes('main'));
  });

  it('retains a worktree born after the launch, drops one born before it, and retains one whose birth is unknown', () => {
    const r = run({
      worktrees: [
        entry(MAIN, 'main', BEFORE), entry(LAUNCH_WT, 'feat/launch', BEFORE),
        entry('/repo-wt/new', 'feat/new', AFTER), entry('/repo-wt/old', 'feat/old', BEFORE), entry('/repo-wt/unknown', 'feat/unknown', null),
      ],
    });
    assert.deepEqual(sorted(r['worktrees']), sorted([LAUNCH_WT, '/repo-wt/new', '/repo-wt/unknown']));
    assert.deepEqual(sorted(r['branches']), ['feat/launch', 'feat/new', 'feat/unknown']);
  });

  it('retains a worktree born at the very instant of the launch', () => {
    const r = run({ worktrees: [entry(MAIN, 'main', BEFORE), entry(LAUNCH_WT, 'feat/launch', BEFORE), entry('/repo-wt/same', 'feat/same', LAUNCHED)] });
    assert.ok(r['worktrees'].includes('/repo-wt/same'));
  });

  it('retains a worktree named by an artifact or by the hook cwd when it is a worktree of the repository, even an old one', () => {
    const r = run({
      worktrees: [entry(MAIN, 'main', BEFORE), entry(LAUNCH_WT, 'feat/launch', BEFORE), entry('/repo-wt/art', 'feat/art', BEFORE), entry('/repo-wt/cwd', 'feat/cwd', BEFORE)],
      artifactWorktrees: ['/repo-wt/art'],
      hookCwd: '/repo-wt/cwd',
    });
    assert.deepEqual(sorted(r['worktrees']), sorted([LAUNCH_WT, '/repo-wt/art', '/repo-wt/cwd']));
    assert.deepEqual(sorted(r['branches']), ['feat/art', 'feat/cwd', 'feat/launch']);
  });

  it('drops an artifact worktree or a cwd that is not a worktree of the repository', () => {
    const r = run({ artifactWorktrees: ['/elsewhere/other-repo', 7, null, ''], hookCwd: '/tmp/somewhere' });
    assert.deepEqual(r['worktrees'], [LAUNCH_WT]);
  });

  it('retains every local branch whose tip is at or after the launch, checked out or not, and drops the older ones', () => {
    const r = run({ refs: refs([BEFORE, 'main'], [BEFORE, 'feat/launch'], [AFTER, 'feat/later'], [LAUNCHED, 'feat/exact'], [BEFORE, 'feat/older']) });
    assert.deepEqual(sorted(r['branches']), ['feat/exact', 'feat/later', 'feat/launch']);
  });

  it('lists a worktree or a branch once, however many ways it was found', () => {
    const r = run({
      worktrees: [entry(MAIN, 'main', BEFORE), entry(LAUNCH_WT, 'feat/launch', AFTER)],
      artifactWorktrees: [LAUNCH_WT, LAUNCH_WT],
      hookCwd: LAUNCH_WT,
      refs: refs([AFTER, 'feat/launch']),
    });
    assert.deepEqual(r['worktrees'], [LAUNCH_WT]);
    assert.deepEqual(r['branches'], ['feat/launch']);
  });

  it('accepts a repository that has no branch line', () => {
    assert.equal(run({ refs: '' })['ok'], true);
  });

  it('fails closed with facts-unreadable when the launch time is missing or is not a date', () => {
    for (const launchedAt of [undefined, null, '', 'garbage', 42]) {
      const r = run({ launchedAt });
      assert.equal(r['ok'], false, String(launchedAt));
      assert.deepEqual(r['reasons'], ['facts-unreadable']);
      assert.deepEqual(r['worktrees'], []);
      assert.deepEqual(r['branches'], []);
    }
  });

  it('fails closed with facts-unreadable when one branch line cannot be read', () => {
    const lines = {
      'no tab': 'feat/x',
      'bad date': `not-a-date\trefs/heads/feat/x`,
      'not a local branch': `${AFTER}\trefs/remotes/origin/feat/x`,
      'empty branch name': `${AFTER}\trefs/heads/`,
    };
    for (const [label, bad] of Object.entries(lines)) {
      const r = run({ refs: `${refs([AFTER, 'feat/good'])}\n${bad}` });
      assert.equal(r['ok'], false, label);
      assert.deepEqual(r['reasons'], ['facts-unreadable'], label);
    }
    assert.equal(run({ refs: undefined })['ok'], false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('closeCandidates(input): a path inside a listed worktree retains that worktree (rule 2, subfolders included)', () => {
  const LAUNCHED = '2026-12-10T10:00:00.000Z';
  const BEFORE = '2026-12-10T09:00:00.000Z';
  const MAIN = '/repo';
  const LAUNCH_WT = '/wt/launch';
  const entry = (p, branch, born) => ({ path: p, branch, born });
  const input = (over = {}) => ({
    launchWorktree: LAUNCH_WT,
    artifactWorktrees: [],
    hookCwd: null,
    worktrees: [entry(MAIN, 'main', BEFORE), entry(LAUNCH_WT, 'feat/launch', BEFORE), entry('/wt/old', 'feat/old', BEFORE)],
    mainWorktree: MAIN,
    launchedAt: LAUNCHED,
    refs: `${BEFORE}\trefs/heads/main\n${BEFORE}\trefs/heads/feat/launch\n${BEFORE}\trefs/heads/feat/old`,
    ...over,
  });
  const run = (over) => core.closeCandidates(input(over));

  it('retains the old worktree and its current branch when the hook cwd is a subfolder of it', () => {
    const r = run({ hookCwd: '/wt/old/packages/x' });
    assert.deepEqual(sorted(r['worktrees']), sorted([LAUNCH_WT, '/wt/old']));
    assert.deepEqual(sorted(r['branches']), ['feat/launch', 'feat/old']);
  });

  it('retains the old worktree when an artifact names a subfolder of it', () => {
    const r = run({ artifactWorktrees: ['/wt/old/sub'] });
    assert.deepEqual(sorted(r['worktrees']), sorted([LAUNCH_WT, '/wt/old']));
    assert.deepEqual(sorted(r['branches']), ['feat/launch', 'feat/old']);
  });

  it('does not treat a prefix collision as being inside: /wt/oldx is not in /wt/old', () => {
    const r = run({ hookCwd: '/wt/oldx', artifactWorktrees: ['/wt/oldx/sub'] });
    assert.deepEqual(r['worktrees'], [LAUNCH_WT]);
    assert.deepEqual(r['branches'], ['feat/launch']);
  });

  it('never retains the main worktree because a path is inside it', () => {
    const r = run({ hookCwd: '/repo/packages/x', artifactWorktrees: ['/repo/docs'] });
    assert.deepEqual(r['worktrees'], [LAUNCH_WT]);
    assert.equal(r['branches'].includes('main'), false);
  });

  it('retains the innermost listed worktree for nested worktrees, not the outer one', () => {
    const r = run({
      worktrees: [entry(MAIN, 'main', BEFORE), entry(LAUNCH_WT, 'feat/launch', BEFORE), entry('/wt/a', 'feat/a', BEFORE), entry('/wt/a/b', 'feat/b', BEFORE)],
      hookCwd: '/wt/a/b/c',
    });
    assert.deepEqual(sorted(r['worktrees']), sorted([LAUNCH_WT, '/wt/a/b']));
    assert.equal(r['worktrees'].includes('/wt/a'), false);
    assert.deepEqual(sorted(r['branches']), ['feat/b', 'feat/launch']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('addDirGuard(dirs, repoWorktrees) -> { ok, dirs, refusals }', () => {
  const WORKTREES = ['/repo', '/repo-wt/a', '/repo-wt/b'];

  it('admits a directory that is a worktree of the repository or inside one, normalised', () => {
    const r = core.addDirGuard(['/repo-wt/a', '/repo-wt/a/docs/', '/repo-wt/b/x/../y', '/repo/src'], WORKTREES);
    assert.deepEqual(r, { ok: true, dirs: ['/repo-wt/a', '/repo-wt/a/docs', '/repo-wt/b/y', '/repo/src'], refusals: [] });
  });

  it('admits an empty list', () => {
    assert.deepEqual(core.addDirGuard([], WORKTREES), { ok: true, dirs: [], refusals: [] });
  });

  it('refuses a directory outside every worktree, a parent of a worktree, a prefix collision and a traversal', () => {
    const bad = [
      '/etc', '/srv/secrets/keys', '/repo-wt', '/', '/repo-wt/ab', '/repo-wt/a-evil', '/repo2', '/repo-wt/a/../../etc', '/repo-wt/a/../b/../../x',
    ];
    for (const dir of bad) {
      const r = core.addDirGuard([dir], WORKTREES);
      assert.equal(r['ok'], false, dir);
      assert.equal(r['refusals'].length, 1, dir);
      assert.deepEqual(r['dirs'], [], dir);
    }
  });

  it('refuses a relative path, an empty entry, a non-string and a control character', () => {
    for (const dir of ['repo-wt/a', './x', '../repo-wt/a', '', 42, null, undefined, '/repo-wt/a\n', '/repo-wt/a\u0000', '/repo-wt/a\u001b[0m']) {
      const r = core.addDirGuard([dir], WORKTREES);
      assert.equal(r['ok'], false, JSON.stringify(dir));
      assert.equal(r['refusals'].length, 1, JSON.stringify(dir));
    }
  });

  it('refuses the whole set when one directory is refused, and names only that one', () => {
    const r = core.addDirGuard(['/repo-wt/a', '/srv/secrets/keys'], WORKTREES);
    assert.equal(r['ok'], false);
    assert.deepEqual(r['dirs'], []);
    assert.ok(JSON.stringify(r['refusals']).includes('/srv/secrets/keys'));
    assert.equal(JSON.stringify(r['refusals']).includes('/repo-wt/a'), false);
  });

  it('refuses everything when the list of worktrees is unreadable (fail closed)', () => {
    for (const unreadable of [undefined, null, [], 'x', {}, [42], ['relative/path'], [null]]) {
      const r = core.addDirGuard(['/repo-wt/a'], unreadable);
      assert.equal(r['ok'], false, JSON.stringify(unreadable));
      assert.deepEqual(r['dirs'], []);
    }
  });

  it('refuses a list that is not a list', () => {
    for (const dirs of [undefined, null, '/repo-wt/a', {}]) assert.equal(core.addDirGuard(dirs, WORKTREES)['ok'], false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('forgeFromRemote(remote) and pullState(forge, item)', () => {
  // Remotes are assembled from parts: the file holds no literal that reads as an e-mail address.
  const GITHUB = 'github.com';
  const OTHER = 'git.example.com';
  const scp = (host, project) => `git@${host}:${project}`;
  const ssh = (host, project, port = '') => `ssh://git@${host}${port}/${project}`;
  const https = (host, project, userinfo = '') => `https://${userinfo}${host}/${project}`;

  it('reads github.com, over ssh or https, as the gh forge with its owner and repository', () => {
    const expected = { forge: 'gh', owner: 'octo', repo: 'widget' };
    for (const remote of [
      scp(GITHUB, 'octo/widget.git'), scp(GITHUB, 'octo/widget'), https(GITHUB, 'octo/widget.git'), https(GITHUB, 'octo/widget'),
      https(GITHUB, 'octo/widget/'), ssh(GITHUB, 'octo/widget.git'), https(GITHUB, 'octo/widget.git', 'token@'),
    ]) {
      assert.deepEqual(core.forgeFromRemote(remote), expected, remote);
    }
  });

  it('reads any other host as the glab forge, with that host (port dropped) and the whole project path', () => {
    assert.deepEqual(core.forgeFromRemote(scp(OTHER, 'team/tool.git')), { forge: 'glab', host: OTHER, path: 'team/tool' });
    assert.deepEqual(core.forgeFromRemote(https(OTHER, 'team/sub/tool.git')), { forge: 'glab', host: OTHER, path: 'team/sub/tool' });
    assert.deepEqual(core.forgeFromRemote(ssh(OTHER, 'team/tool.git', ':2222')), { forge: 'glab', host: OTHER, path: 'team/tool' });
  });

  it('compares the host as a whole: a host that merely contains github.com is not GitHub', () => {
    const lookalike = `${GITHUB}.example.com`;
    assert.deepEqual(core.forgeFromRemote(https(lookalike, 'octo/widget.git')), { forge: 'glab', host: lookalike, path: 'octo/widget' });
    assert.equal(core.forgeFromRemote(https(OTHER, `${GITHUB}/widget.git`))['forge'], 'glab');
  });

  it('reads a path or a file URL as a local remote: there is no forge to ask', () => {
    for (const remote of ['/srv/repos/widget.git', 'file:///srv/repos/widget.git', './widget.git', '../origin.git']) {
      assert.deepEqual(core.forgeFromRemote(remote), { forge: 'local' }, remote);
    }
  });

  it('gives null for a remote that cannot be read, so that the guard refuses instead of guessing', () => {
    const unreadable = [
      undefined, null, 42, '', '   ', 'garbage',
      `https://${GITHUB}`, https(GITHUB, 'octo'), scp(GITHUB, 'widget'), scp(OTHER, 'tool.git'), https(GITHUB, 'octo/widget/extra'),
      https(OTHER, 'te am/tool.git'), `${scp(GITHUB, 'octo/widget')}\n`,
    ];
    for (const remote of unreadable) assert.equal(core.forgeFromRemote(remote), null, JSON.stringify(remote));
  });

  it('maps a gh pull request: open is opened, closed with a merge time is merged, closed without one is closed', () => {
    assert.equal(core.pullState('gh', { state: 'open', merged_at: null }), 'opened');
    assert.equal(core.pullState('gh', { state: 'closed', merged_at: '2026-12-10T12:00:00Z' }), 'merged');
    assert.equal(core.pullState('gh', { state: 'closed', merged_at: null }), 'closed');
  });

  it('reads any other gh shape as unreadable (null)', () => {
    for (const item of [{ state: 'merged' }, { state: 'all' }, { state: 'OPEN' }, { state: 42 }, {}, null, undefined, 'open', [], { state: 'closed', merged_at: 42 }]) {
      assert.equal(core.pullState('gh', item), null, JSON.stringify(item));
    }
  });

  it('keeps the state of a glab merge request as it is', () => {
    for (const state of ['opened', 'locked', 'merged', 'closed']) assert.equal(core.pullState('glab', { state }), state);
    for (const item of [{}, { state: 42 }, null, undefined]) assert.equal(core.pullState('glab', item), null, JSON.stringify(item));
  });
});

// ---------------------------------------------------------------------------------------------
describe('collectCommands({ repo, forge, base, worktrees, branches, planPath }) -> [{ key, argv }]', () => {
  const GH = { forge: 'gh', owner: 'octo', repo: 'widget' };
  const GLAB = { forge: 'glab', host: 'git.example.com', path: 'team/sub/tool' };
  const base = (over = {}) => ({
    repo: '/repo', forge: GH, worktrees: [{ path: '/repo-wt/a' }], branches: [{ name: 'feat/x' }], planPath: 'docs/plans/plan-x.agent.md', ...over,
  });
  const collect = (over) => core.collectCommands(base(over));
  const argvOf = (cmds, key) => cmds.find((c) => c['key'] === key)?.['argv'];
  const query = (endpoint) => new URLSearchParams(endpoint.slice(endpoint.indexOf('?') + 1));

  it('lists the read-only git commands, each one an argv array that starts with git -C <absolute path>', () => {
    const cmds = collect();
    assert.deepEqual(argvOf(cmds, 'fetch'), ['git', '-C', '/repo', 'fetch', '--quiet', 'origin']);
    assert.deepEqual(argvOf(cmds, 'wt-status:/repo-wt/a'), ['git', '-C', '/repo-wt/a', 'status', '--porcelain']);
    assert.deepEqual(argvOf(cmds, 'br-tip:feat/x'), ['git', '-C', '/repo', 'rev-parse', '--verify', '--quiet', 'refs/heads/feat/x']);
    assert.deepEqual(argvOf(cmds, 'br-ahead:feat/x'), ['git', '-C', '/repo', 'rev-list', '--count', 'refs/remotes/origin/feat/x..refs/heads/feat/x']);
    assert.deepEqual(argvOf(cmds, 'br-date:feat/x'), ['git', '-C', '/repo', 'log', '-1', '--format=%cI', 'refs/heads/feat/x']);
    assert.deepEqual(argvOf(cmds, 'plan'), ['git', '-C', '/repo', 'show', 'origin/main:docs/plans/plan-x.agent.md']);
  });

  it('reads the plan on the base branch that is given', () => {
    assert.deepEqual(argvOf(collect({ base: 'trunk' }), 'plan'), ['git', '-C', '/repo', 'show', 'origin/trunk:docs/plans/plan-x.agent.md']);
  });

  it('asks the pull requests of a gh forge with gh api, one request per branch, on that owner and repository', () => {
    const argv = argvOf(collect(), 'change:feat/x');
    assert.deepEqual(argv.slice(0, 2), ['gh', 'api']);
    assert.equal(argv.length, 3);
    assert.ok(argv[2].startsWith('repos/octo/widget/pulls?'), argv[2]);
    const q = query(argv[2]);
    assert.equal(q.get('state'), 'all');
    assert.equal(q.get('head'), 'octo:feat/x');
  });

  it('asks the merge requests of a glab forge with glab api --hostname, the project path encoded, never -R', () => {
    const argv = argvOf(collect({ forge: GLAB }), 'change:feat/x');
    assert.deepEqual(argv.slice(0, 4), ['glab', 'api', '--hostname', 'git.example.com']);
    assert.equal(argv.length, 5);
    assert.ok(argv[4].startsWith('projects/team%2Fsub%2Ftool/merge_requests?'), argv[4]);
    const q = query(argv[4]);
    assert.equal(q.get('state'), 'all');
    assert.equal(q.get('source_branch'), 'feat/x');
    assert.equal(argv.includes('-R'), false);
  });

  it('asks nothing of any forge for a local remote', () => {
    const cmds = collect({ forge: { forge: 'local' } });
    assert.equal(cmds.some((c) => c['key'].startsWith('change:')), false);
    for (const { argv } of cmds) assert.equal(argv[0], 'git');
  });

  it('keeps a hostile branch name as one single argv element, never split and never read as an option', () => {
    const hostile = 'x; rm -rf ~ $(id)';
    const cmds = collect({ branches: [{ name: hostile }] });
    assert.ok(cmds.some((c) => c['argv'].some((t) => t.includes(hostile))));
    for (const { argv } of cmds) for (const token of argv) assert.equal(['rm', '-rf', '~'].includes(token), false);
    for (const forge of [GH, GLAB]) {
      const argv = argvOf(collect({ forge, branches: [{ name: hostile }] }), `change:${hostile}`);
      assert.equal(argv.filter((t) => t.includes('rm')).length <= 1, true);
      assert.equal(argv.filter((t) => t === 'rm' || t === '-rf').length, 0);
    }
  });

  it('only reads: no destructive git verb, no stop, no writing HTTP method', () => {
    const forbidden = ['rm', 'remove', 'prune', 'reset', 'clean', 'push', 'checkout', 'switch', 'delete', 'DELETE', '--method', '-X', '--force', '-f', '-D', 'stop', 'claude'];
    for (const forge of [GH, GLAB, { forge: 'local' }]) {
      for (const { argv } of collect({ forge })) for (const token of argv) assert.equal(forbidden.includes(token), false, token);
    }
  });

  it('refuses what it cannot build safely instead of building an approximation', () => {
    assert.ok(collect().length > 0, 'a valid input does build');
    refuses(() => collect({ repo: 'relative/repo' }));
    refuses(() => collect({ repo: '/repo/../elsewhere' }));
    refuses(() => collect({ forge: null }), 'an unreadable forge');
    refuses(() => collect({ forge: undefined }));
    refuses(() => collect({ forge: { forge: 'bitbucket' } }));
    refuses(() => collect({ worktrees: [{ path: '../wt' }] }));
    refuses(() => collect({ worktrees: [{ path: 'wt/a' }] }));
    for (const name of ['', '-D', '--force', 'a\nb', 'a\u0000b', undefined]) refuses(() => collect({ branches: [{ name }] }), JSON.stringify(name));
    for (const planPath of ['/abs/plan.agent.md', '../plan.agent.md', 'a/../../b', '-x', '', 'a\nb']) refuses(() => collect({ planPath }), JSON.stringify(planPath));
  });

  it('asks for no plan when none is given', () => {
    assert.equal(argvOf(collect({ planPath: undefined }), 'plan'), undefined);
    assert.equal(argvOf(collect({ planPath: null }), 'plan'), undefined);
  });
});

// ---------------------------------------------------------------------------------------------
describe('factsFromCollect(commands, outputs, { forge }): what the outputs say, fail closed', () => {
  const GH = { forge: 'gh', owner: 'octo', repo: 'widget' };
  const GLAB = { forge: 'glab', host: 'git.example.com', path: 'team/tool' };
  const TIP = '1111111111111111111111111111111111111111';
  const OTHER_TIP = '2222222222222222222222222222222222222222';
  const out = (text, code = 0) => ({ code, out: text });
  const PLAN_DONE = '---\nstatus: done\ncreated: 2026-12-01\n---\n# Plan\n';

  const commandsFor = (forge, over = {}) => core.collectCommands({
    repo: '/repo', forge, worktrees: [{ path: '/repo-wt/a' }], branches: [{ name: 'feat/x' }], planPath: 'docs/plan.agent.md', ...over,
  });
  /** Outputs of a session whose every fact is fine; `over` replaces single outputs. */
  const outputs = (over = {}) => ({
    fetch: out(''),
    'wt-status:/repo-wt/a': out(''),
    'br-tip:feat/x': out(`${TIP}\n`),
    'br-ahead:feat/x': out('0\n'),
    'br-date:feat/x': out('2026-12-10T12:00:00+00:00\n'),
    'change:feat/x': out('[]'),
    plan: out(PLAN_DONE),
    ...over,
  });
  const facts = (over, forge = GH) => core.factsFromCollect(commandsFor(forge), outputs(over), { forge });

  it('reads a clean, pushed, merged session whose plan is done', () => {
    const f = facts({ 'change:feat/x': out(JSON.stringify([{ state: 'closed', merged_at: '2026-12-10T12:30:00Z' }])) });
    assert.deepEqual(f, {
      worktrees: [{ path: '/repo-wt/a', clean: true }],
      branches: [{ name: 'feat/x', pushed: true }],
      changes: [{ state: 'merged' }],
      plan: { status: 'done' },
      lastCommitTs: '2026-12-10T12:00:00.000Z',
    });
  });

  it('reads a worktree as dirty when git status prints anything, and as unreadable (null) when the command failed', () => {
    assert.equal(facts({ 'wt-status:/repo-wt/a': out(' M file.txt\n') })['worktrees'][0]['clean'], false);
    assert.equal(facts({ 'wt-status:/repo-wt/a': out('', 128) })['worktrees'][0]['clean'], null);
    assert.equal(facts({ 'wt-status:/repo-wt/a': undefined })['worktrees'][0]['clean'], null);
  });

  it('reads a branch as pushed when origin is not ahead of it, not pushed when it is', () => {
    assert.equal(facts({ 'br-ahead:feat/x': out('0\n') })['branches'][0]['pushed'], true);
    assert.equal(facts({ 'br-ahead:feat/x': out('3\n') })['branches'][0]['pushed'], false);
  });

  it('reads a branch that no longer exists locally as pushed (nothing to lose), and a git error as unreadable', () => {
    assert.equal(facts({ 'br-tip:feat/x': out('', 1) })['branches'][0]['pushed'], true);
    assert.equal(facts({ 'br-tip:feat/x': out('', 128) })['branches'][0]['pushed'], null);
  });

  it('reads a branch without a remote counterpart as not pushed ...', () => {
    assert.equal(facts({ 'br-ahead:feat/x': out('', 128) })['branches'][0]['pushed'], false);
    assert.equal(facts({ 'br-ahead:feat/x': out('lots\n') })['branches'][0]['pushed'], false);
  });

  it('... unless a merged change carries exactly the tip (squash merge and deleted remote branch), on gh and on glab', () => {
    const gone = { 'br-ahead:feat/x': out('', 128) };
    const ghMerged = (sha) => out(JSON.stringify([{ state: 'closed', merged_at: '2026-12-10T12:30:00Z', head: { sha } }]));
    assert.equal(facts({ ...gone, 'change:feat/x': ghMerged(TIP) })['branches'][0]['pushed'], true);
    assert.equal(facts({ ...gone, 'change:feat/x': ghMerged(OTHER_TIP) })['branches'][0]['pushed'], false);
    const glabItem = (state, sha) => out(JSON.stringify([{ state, sha }]));
    assert.equal(facts({ ...gone, 'change:feat/x': glabItem('merged', TIP) }, GLAB)['branches'][0]['pushed'], true);
    assert.equal(facts({ ...gone, 'change:feat/x': glabItem('merged', OTHER_TIP) }, GLAB)['branches'][0]['pushed'], false);
    assert.equal(facts({ ...gone, 'change:feat/x': glabItem('opened', TIP) }, GLAB)['branches'][0]['pushed'], false, 'an open change does not excuse an unpushed tip');
    assert.equal(facts({ ...gone, 'change:feat/x': glabItem('closed', TIP) }, GLAB)['branches'][0]['pushed'], false, 'a closed unmerged change does not either');
  });

  it('maps gh pull requests to the vocabulary of the guard, and keeps glab states as they are', () => {
    const gh = out(JSON.stringify([{ state: 'open', merged_at: null }, { state: 'closed', merged_at: null }, { state: 'closed', merged_at: '2026-12-10T12:30:00Z' }]));
    assert.deepEqual(facts({ 'change:feat/x': gh })['changes'], [{ state: 'opened' }, { state: 'closed' }, { state: 'merged' }]);
    const glab = out(JSON.stringify([{ state: 'opened' }, { state: 'locked' }, { state: 'merged' }]));
    assert.deepEqual(facts({ 'change:feat/x': glab }, GLAB)['changes'], [{ state: 'opened' }, { state: 'locked' }, { state: 'merged' }]);
  });

  it('gathers the changes of every branch', () => {
    const forge = GH;
    const commands = commandsFor(forge, { branches: [{ name: 'feat/x' }, { name: 'feat/y' }] });
    const outs = outputs({
      'change:feat/x': out(JSON.stringify([{ state: 'open', merged_at: null }])),
      'br-tip:feat/y': out(`${TIP}\n`), 'br-ahead:feat/y': out('0\n'), 'br-date:feat/y': out('2026-12-10T13:00:00+00:00\n'),
      'change:feat/y': out(JSON.stringify([{ state: 'closed', merged_at: '2026-12-10T12:30:00Z' }])),
    });
    const f = core.factsFromCollect(commands, outs, { forge });
    assert.deepEqual(f['changes'], [{ state: 'opened' }, { state: 'merged' }]);
    assert.deepEqual(f['branches'].map((b) => b['name']), ['feat/x', 'feat/y']);
  });

  it('leaves the changes undefined (unreadable) when a forge answer is a failure, not JSON, not a list or has an unreadable item', () => {
    const bad = [out('[]', 1), out('not json'), out('{}'), out(JSON.stringify([{ state: 'weird' }])), out(JSON.stringify([null])), undefined];
    for (const answer of bad) assert.equal(facts({ 'change:feat/x': answer })['changes'], undefined, JSON.stringify(answer));
  });

  it('has no change to read for a local remote, and says so with an empty list', () => {
    const forge = { forge: 'local' };
    const f = core.factsFromCollect(commandsFor(forge), outputs(), { forge });
    assert.deepEqual(f['changes'], []);
  });

  it('reads the status of the plan from its front matter, with or without quotes and a trailing comment', () => {
    for (const [text, status] of [['---\nstatus: done\n---\n', 'done'], ['---\nstatus: "in-progress"\n---\n', 'in-progress'], ["---\nstatus: ready # a comment\n---\n", 'ready']]) {
      assert.deepEqual(facts({ plan: out(text) })['plan'], { status }, text);
    }
  });

  it('leaves the plan undefined when it cannot be read: no front matter, no status, git show failed or the fetch failed', () => {
    assert.equal(facts({ plan: out('# Just a title\n') })['plan'], undefined);
    assert.equal(facts({ plan: out('---\ncreated: 2026-12-01\n---\n') })['plan'], undefined);
    assert.equal(facts({ plan: out('', 128) })['plan'], undefined);
    assert.equal(facts({ plan: undefined })['plan'], undefined);
    assert.equal(facts({ fetch: out('', 1) })['plan'], undefined, 'a plan read without a fresh fetch is not trusted');
    assert.equal(facts({ fetch: undefined })['plan'], undefined);
  });

  it('gives the latest commit time of the branches, in UTC, and null when no branch has one', () => {
    const forge = GH;
    const commands = commandsFor(forge, { branches: [{ name: 'feat/x' }, { name: 'feat/y' }] });
    const outs = outputs({
      'br-date:feat/x': out('2026-12-10T19:00:00+00:00\n'),
      'br-tip:feat/y': out(`${TIP}\n`), 'br-ahead:feat/y': out('0\n'), 'br-date:feat/y': out('2026-12-10T23:30:00+02:00\n'), 'change:feat/y': out('[]'),
    });
    assert.equal(core.factsFromCollect(commands, outs, { forge })['lastCommitTs'], '2026-12-10T21:30:00.000Z');
    assert.equal(facts({ 'br-date:feat/x': out('', 128) })['lastCommitTs'], null);
    assert.equal(facts({ 'br-date:feat/x': out('garbage') })['lastCommitTs'], null);
  });

  it('feeds the guard: the facts of a finished session hold, and a commit made after the verdict makes it stale', () => {
    const f = facts({ 'change:feat/x': out(JSON.stringify([{ state: 'closed', merged_at: '2026-12-10T12:30:00Z' }])) });
    const guardFacts = (verdictTs) => ({
      registered: true, state: 'done', plan: f['plan'], changes: f['changes'], worktrees: f['worktrees'], branches: f['branches'],
      branchUnknown: false, verdict: { verdict: 'closable', ts: verdictTs },
      lastArtifactTs: core.latestTimestamp(['2026-12-10T11:00:00.000Z', f['lastCommitTs']]), lastStateTs: null,
    });
    assert.deepEqual(core.closeGuard(guardFacts('2026-12-10T13:00:00.000Z')), { ok: true, reasons: [] });
    assert.deepEqual(core.closeGuard(guardFacts('2026-12-10T11:30:00.000Z'))['reasons'], ['verdict-stale']);
  });

  it('feeds the guard: an unreadable fact reaches it as a fact it refuses', () => {
    const f = facts({ plan: undefined, 'wt-status:/repo-wt/a': out('', 128) });
    const g = core.closeGuard({
      registered: true, state: 'done', plan: f['plan'], changes: f['changes'], worktrees: f['worktrees'], branches: f['branches'],
      branchUnknown: false, verdict: { verdict: 'closable', ts: '2026-12-10T13:00:00.000Z' }, lastArtifactTs: null, lastStateTs: null,
    });
    assert.equal(g['ok'], false);
    assert.ok(g['reasons'].includes('facts-unreadable'));
  });
});

// ---------------------------------------------------------------------------------------------
describe('permissionGuard(requested, reference) -> { ok, mode, reason }; a null mode means "inherit" (no flag)', () => {
  const ORDER = ['plan', 'default', 'acceptEdits', 'auto'];

  it('asks nothing: no request is ok with no flag, whatever the reference is, even an unreadable one', () => {
    for (const reference of ['auto', 'default', null, undefined, 'whatever']) {
      const g = core.permissionGuard(undefined, reference);
      assert.equal(g['ok'], true);
      assert.equal(g['mode'], null);
    }
    assert.equal(core.permissionGuard(null, 'plan')['ok'], true);
  });

  it('always refuses bypassPermissions and dontAsk, even when the reference is the same', () => {
    for (const mode of ['bypassPermissions', 'dontAsk']) {
      for (const reference of ['auto', mode, 'default', null]) assert.equal(core.permissionGuard(mode, reference)['ok'], false, `${mode} / ${reference}`);
    }
  });

  it('refuses a mode outside the table, with no cast: case and spaces are not forgiven', () => {
    for (const mode of ['yolo', 'AUTO', ' plan', 'plan ', '', 'auto; rm', 42, {}]) assert.equal(core.permissionGuard(mode, 'auto')['ok'], false, JSON.stringify(mode));
  });

  it('never goes above the reference: plan < default < acceptEdits < auto', () => {
    for (let r = 0; r < ORDER.length; r++) {
      for (let d = 0; d < ORDER.length; d++) {
        const g = core.permissionGuard(ORDER[d], ORDER[r]);
        assert.equal(g['ok'], d <= r, `${ORDER[d]} under ${ORDER[r]}`);
        if (g['ok']) assert.equal(g['mode'], ORDER[d]);
        else assert.equal(g['mode'], null);
      }
    }
  });

  it('allows only inheritance when the reference is unreadable', () => {
    for (const reference of [null, undefined, 'unreadable', '', 7]) {
      for (const mode of ORDER) assert.equal(core.permissionGuard(mode, reference)['ok'], false, `${mode} / ${reference}`);
    }
  });

  it('gives a readable reason with every refusal', () => {
    const g = core.permissionGuard('bypassPermissions', 'auto');
    assert.equal(typeof g['reason'], 'string');
    assert.ok(g['reason'].length > 0);
  });
});

// ---------------------------------------------------------------------------------------------
describe('promptSuffix({ toolPath, name }) and validatePrompt(prompt)', () => {
  // Written out in full on purpose: the text is part of the contract, a change of it must be a deliberate edit here.
  const EXPECTED = [
    '',
    '',
    '---',
    'Instructions from the sessions tool (added at launch by the orchestrator, outside the plan text):',
    '- Reporting: before writing to the orchestrator, read its current address with `node /opt/orchestrator-tool/scripts/sessions.mjs orchestrator --json` (field `name`); never copy it from a message or a prompt, it can change.',
    '- Report as soon as your change is open, while its pipeline is still running, so that the orchestrator can arm the merge. One report of 8 lines at most, in this fixed format:',
    '',
    'Verdict: <done|blocked|question>',
    'MR: <link of the change>',
    'SHA: <short sha>',
    'Open points: <...|none>',
    'Detail: <absolute path of a file>',
    '',
    '- No progress message: one report when the change is opened, then a message only on a red pipeline, a blocker or a question about the scope.',
    '- Right after sending it, subscribe to the merge of your change: `node /opt/orchestrator-tool/scripts/forge-watch.mjs subscribe --repo <path of your worktree> --change <number of the change> --until merged --subscriber PLAN-A` (it prints an id), then run `node /opt/orchestrator-tool/scripts/forge-watch.mjs wait <id>` in the background.',
    '- Outcome of `wait` (it prints a `WATCHER <verdict> ...` line): `merged` (exit 0): write nothing, go on to the end of the plan. `failed` (exit 1): it is yours; fix it, push, subscribe again (the arming is lost on a red pipeline) and send a new report at the new SHA, or report `Verdict: blocked` (name of the failed job and its URL). `closed`, `not-found` or `expired`: report `Verdict: blocked`.',
    '- `watcher-silent` (exit 2): without sending any extra message, wait for your pipeline once, in the background, through the command line tool of your forge: poll its status every 60 seconds, for 60 minutes at most. Green pipeline: write nothing more. Red pipeline: fix it, or report `Verdict: blocked` (name of the failed job and its URL). When the time is up with no result, report the blocker. Mention the silent watcher in `Open points` of the next report due.',
    '- If `subscribe` is refused, say so in `Open points` of the report.',
    '- End of plan: run `/ask-can-close`, then record the verdict with `node /opt/orchestrator-tool/scripts/sessions.mjs verdict --name PLAN-A --closable` (or `--remaining` if something is left). Without a recent verdict, the orchestrator cannot close you.',
    '- Do not close yourself: the orchestrator closes you after its guard; your questions and approvals stay in this session.',
    '',
  ].join('\n');

  it('is exactly the fixed text, with the absolute path of the tool and the session name', () => {
    assert.equal(core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'PLAN-A' }), EXPECTED);
  });

  it('tells where to read the address, what to run at the end of the plan, and not to close oneself', () => {
    const text = core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'PLAN-A' });
    for (const needed of ['orchestrator --json', '/ask-can-close', 'verdict --name PLAN-A --closable', '--remaining', 'Do not close yourself']) {
      assert.ok(text.includes(needed), needed);
    }
  });

  it('puts the name of the session in the verdict command, whatever the name is', () => {
    assert.ok(core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'Other.Name-2' }).includes('verdict --name Other.Name-2 --closable'));
  });

  it('asks for ONE report of 8 lines at most as soon as the change is open, in the fixed format, and for no progress message', () => {
    const text = core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'PLAN-A' });
    for (const needed of [
      'Report as soon as your change is open, while its pipeline is still running',
      'One report of 8 lines at most',
      '\nVerdict: <done|blocked|question>\nMR: <link of the change>\nSHA: <short sha>\nOpen points: <...|none>\nDetail: <absolute path of a file>\n',
      'No progress message',
    ]) assert.ok(text.includes(needed), needed);
  });

  it('tells to subscribe to the merge with the forge watcher of the tool, under the name of the session, then to wait in the background', () => {
    const text = core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'Other.Name-2' });
    assert.ok(text.includes('`node /opt/orchestrator-tool/scripts/forge-watch.mjs subscribe --repo <path of your worktree> --change <number of the change> --until merged --subscriber Other.Name-2`'));
    assert.ok(text.includes('`node /opt/orchestrator-tool/scripts/forge-watch.mjs wait <id>` in the background'));
  });

  it('tells what each outcome of `wait` means: merged is silent, failed is the session\'s own, the others block, a silent watcher gets one bounded wait', () => {
    const text = core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'PLAN-A' });
    for (const needed of [
      '`merged` (exit 0): write nothing, go on to the end of the plan',
      '`failed` (exit 1): it is yours; fix it, push, subscribe again',
      'or report `Verdict: blocked`',
      '`closed`, `not-found` or `expired`: report `Verdict: blocked`',
      '`watcher-silent` (exit 2)',
      'poll its status every 60 seconds, for 60 minutes at most',
      'Mention the silent watcher in `Open points`',
      'If `subscribe` is refused, say so in `Open points`',
    ]) assert.ok(text.includes(needed), needed);
  });

  it('keeps the steps in order: address, report, subscribe, outcomes, end of plan, do not close yourself', () => {
    const text = core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'PLAN-A' });
    const marks = ['- Reporting:', '- Report as soon as', '- No progress message', '- Right after sending it, subscribe', '- Outcome of `wait`', '- `watcher-silent`', '- If `subscribe` is refused', '- End of plan:', '- Do not close yourself'];
    const places = marks.map((mark) => text.indexOf(mark));
    for (const [i, place] of places.entries()) assert.ok(place >= 0, marks[i]);
    assert.deepEqual([...places].sort((a, b) => a - b), places);
  });

  it('keeps the harness out of the text: no adapter in the arguments, no harness name, no name of a sending tool', () => {
    const text = core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'PLAN-A' });
    for (const forbidden of ['claude', 'sendmessage', 'uds:', 'bash', 'opencode', 'socket']) {
      assert.equal(text.toLowerCase().includes(forbidden), false, forbidden);
    }
    assert.ok(core.promptSuffix.length <= 1, 'one parameter: the options object');
    const adapter = { id: 'claude-code', provider: 'anthropic' };
    assert.equal(core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'PLAN-A', adapter }, adapter), EXPECTED, 'an adapter changes nothing');
  });

  it('refuses a tool path that is not absolute and a name that is empty or has a control character', () => {
    refuses(() => core.promptSuffix({ toolPath: 'relative/tool', name: 'PLAN-A' }));
    refuses(() => core.promptSuffix({ toolPath: '', name: 'PLAN-A' }));
    refuses(() => core.promptSuffix({ toolPath: undefined, name: 'PLAN-A' }));
    refuses(() => core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: '' }));
    refuses(() => core.promptSuffix({ toolPath: '/opt/orchestrator-tool', name: 'A\nB' }));
    refuses(() => core.promptSuffix({ toolPath: '/opt/orchestrator-tool' }));
    refuses(() => core.promptSuffix());
  });

  it('judges the final prompt: a text, no NUL, at most 120 KiB in bytes', () => {
    assert.deepEqual(core.validatePrompt('do the work'), { ok: true, reason: null });
    assert.equal(core.PROMPT_MAX, 120 * 1024);
    for (const empty of ['', '   \n', undefined, null, 42]) assert.deepEqual(core.validatePrompt(empty), { ok: false, reason: 'prompt-empty' }, JSON.stringify(empty));
    assert.deepEqual(core.validatePrompt('a\u0000b'), { ok: false, reason: 'prompt-invalid' });
  });

  it('counts bytes, not characters, and allows exactly the limit', () => {
    assert.equal(core.validatePrompt('x'.repeat(120 * 1024))['ok'], true);
    assert.deepEqual(core.validatePrompt('x'.repeat(120 * 1024 + 1)), { ok: false, reason: 'prompt-too-long' });
    const accented = 'é'.repeat(61441); // 61441 characters, 122882 bytes
    assert.deepEqual(core.validatePrompt(accented), { ok: false, reason: 'prompt-too-long' });
    assert.equal(core.validatePrompt('é'.repeat(61440))['ok'], true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('readPolicy(text, { provider, tier }) -> { ok, model, effort, warnings }', () => {
  const COPY = fixtureText('model-policy.toml');
  const read = (provider, tier, text = COPY) => core.readPolicy(text, { provider, tier });

  it('gives the model and the effort of a tier of a provider, from a copy of the policy file', () => {
    assert.deepEqual(read('anthropic', 'standard'), { ok: true, model: 'claude-sonnet-5-5', effort: 'high', warnings: [] });
    assert.deepEqual(read('anthropic', 'deep'), { ok: true, model: 'claude-opus-5-5', effort: 'high', warnings: [] });
    const noDeep = read('deepseek', 'deep');
    assert.equal(noDeep['ok'], false);
    assert.deepEqual(noDeep['warnings'], []);
    assert.equal(read('deepseek', 'standard')['model'], 'deepseek-v4-pro');
    assert.equal(read('deepseek', 'standard')['effort'], 'high');
  });

  it('gives no effort (null) for a tier that has none: the harness default applies', () => {
    const fast = read('anthropic', 'fast');
    assert.equal(fast['ok'], true);
    assert.equal(fast['model'], 'claude-haiku-5-5');
    assert.equal(fast['effort'], null);
  });

  it('refuses a tier that has no model for that provider, even when a fallback is declared for it', () => {
    const g = read('github-copilot', 'deep');
    assert.equal(g['ok'], false);
    assert.equal(typeof g['reason'], 'string');
    assert.ok(g['reason'].length > 0);
    assert.equal(read('github-copilot', 'standard')['ok'], true);
  });

  it('refuses unknown providers and tiers and reads a policy-defined apex', () => {
    assert.equal(read('nobody', 'standard')['ok'], false);
    for (const tier of ['apex', 'inherit', 'FAST', '', undefined, null, 'standard ']) {
      assert.equal(read('anthropic', tier)['ok'], false, String(tier));
    }
    const text = '[tiers.anthropic]\napex = "model-apex"\nstandard = "model-std"\n';
    // R2 adds apex to the tier vocabulary, but it still needs a provider policy entry.
    assert.equal(read('anthropic', 'apex', text)['model'], 'model-apex');
    assert.equal(read('anthropic', 'standard', text)['model'], 'model-std');
  });

  it('warns about a line it cannot read, keeps reading, and still gives the other values', () => {
    const text = [
      '[tiers.anthropic]',
      'standard = "model-std"   # a trailing comment is fine',
      'this line is not a setting',
      'fast = unquoted',
      '',
      '[efforts.anthropic]',
      'standard = "high"',
    ].join('\n');
    const g = read('anthropic', 'standard', text);
    assert.equal(g['ok'], true);
    assert.equal(g['model'], 'model-std');
    assert.equal(g['effort'], 'high');
    assert.equal(g['warnings'].length, 2);
    for (const w of g['warnings']) assert.match(w, /^warning: /);
    assert.equal(read('anthropic', 'fast', text)['ok'], false, 'the unreadable line gives no model');
  });

  it('is readable on the real policy file of this repository for the three tiers, without pinning any model id', () => {
    const real = readFileSync(REAL_POLICY, 'utf8');
    for (const tier of ['fast', 'standard', 'deep']) {
      const g = read('anthropic', tier, real);
      assert.equal(g['ok'], true, tier);
      assert.equal(typeof g['model'], 'string');
      assert.ok(g['model'].length > 0);
    }
  });

  it('gives a refusal, not an exception, for a text that is not text', () => {
    for (const text of [undefined, null, 42, '']) assert.equal(core.readPolicy(text, { provider: 'anthropic', tier: 'standard' })['ok'], false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('harness registry: adapterFor(id)', () => {
  it('gives the claude-code adapter for its id, and the very functions of its module', () => {
    const adapter = registry.adapterFor('claude-code');
    assert.notEqual(adapter, null);
    assert.equal(adapter['id'], 'claude-code');
    for (const member of ['listArgv', 'parseSessions', 'launchArgv', 'parseLaunchOutput', 'stopArgv', 'permissionFiles']) {
      assert.equal(typeof adapter[member], 'function', member);
      assert.equal(adapter[member], claude[member], member);
    }
  });

  it('gives the opencode adapter for its id', () => {
    // R2: opencode joins the closed registry (it was null before).
    assert.equal(registry.adapterFor('opencode')?.id, 'opencode');
  });

  it('gives null for any other id: no adapter is implemented for them, and nothing is looked up among inherited properties', () => {
    // R2: opencode is no longer in this list; pi and the rest still have no adapter.
    for (const id of ['pi', 'none', '', 'Claude-Code', 'claude-code ', undefined, null, 42, {}, '__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      assert.equal(registry.adapterFor(id), null, JSON.stringify(id));
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('adapter claude-code: the members of the adapter interface, exactly', () => {
  it('exports these eleven members and nothing else (no reportInstruction: the report is not tied to a harness)', () => {
    assert.equal(claude.id, 'claude-code');
    assert.equal(claude.provider, 'anthropic');
    // R2: the adapter owns the graceful close protocol (exitSteps) and the reading of its session card (readSessionCard).
    assert.deepEqual(sorted(Object.keys(claudeLoaded.module)), sorted([
      'id', 'provider', 'listArgv', 'parseSessions', 'launchArgv', 'parseLaunchOutput', 'stopArgv', 'permissionFiles', 'callerSessionId',
      'exitSteps', 'readSessionCard',
    ]));
  });

  it('names a provider that the policy file knows, so that a tier resolves to a model', () => {
    const g = core.readPolicy(readFileSync(REAL_POLICY, 'utf8'), { provider: claude.provider, tier: 'standard' });
    assert.equal(g['ok'], true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('adapter claude-code: listArgv(), stopArgv(ref), permissionFiles(repo)', () => {
  it('lists the sessions with one read-only command', () => {
    assert.deepEqual(claude.listArgv(), ['claude', 'agents', '--json', '--all']);
  });

  it('stops by the short id, one argv, and refuses anything that is not eight hexadecimal digits', () => {
    assert.deepEqual(claude.stopArgv(REF), ['claude', 'stop', REF]);
    for (const ref of ['', '00a7da8', '00a7da8f0', '00a7da8f; rm', '../x', '00A7DA8F', undefined, null, 42]) {
      refuses(() => claude.stopArgv(ref), JSON.stringify(ref));
    }
  });

  it('reads the settings of the user, then those of the repository, in that order, as absolute paths', () => {
    const { env } = process;
    const saved = env['HOME'];
    env['HOME'] = '/var/lib/fake-home';
    try {
      assert.deepEqual(claude.permissionFiles('/repo'), [
        join(homedir(), '.claude', 'settings.json'),
        '/repo/.claude/settings.json',
        join('/repo', '.claude', LOCAL_SETTINGS),
      ]);
      assert.equal(homedir(), '/var/lib/fake-home', 'the user settings follow the home folder of the moment');
    } finally {
      if (saved === undefined) delete env['HOME'];
      else env['HOME'] = saved;
    }
  });

  it('refuses a repository path that is not absolute', () => {
    for (const repo of ['repo', '', undefined, null]) refuses(() => claude.permissionFiles(repo), JSON.stringify(repo));
  });
});

// ---------------------------------------------------------------------------------------------
describe('adapter claude-code: parseSessions(text) -> { sessions, warnings }', () => {
  const parse = (file) => claude.parseSessions(fixtureText(file));
  const find = (sessions, wanted) => sessions.find((s) => s['name'] === wanted);

  it('reads a background session at work: the short id is the id of the harness, the state is working', () => {
    const { sessions, warnings } = parse('agents-working.json');
    assert.deepEqual(warnings, []);
    assert.equal(sessions.length, 3);
    assert.deepEqual(find(sessions, 'PLAN-ALPHA'), {
      ref: 'a1b2c3d4', sessionId: 'a1b2c3d4-0000-4000-8000-0000000000a1', name: 'PLAN-ALPHA', pid: 41001, cwd: '/work/alpha', kind: 'background', state: 'working',
    });
  });

  it('reads an interactive session, which has no short id: the ref is the first eight characters of the sessionId, the state comes from its status', () => {
    const orchestrator = find(parse('agents-working.json')['sessions'], 'ORCH-MAIN');
    assert.equal(orchestrator['ref'], '0f0f0f0f');
    assert.equal(orchestrator['kind'], 'interactive');
    assert.equal(orchestrator['pid'], 41002);
    assert.equal(orchestrator['state'], 'working');
    assert.ok(orchestrator['sessionId'].startsWith(orchestrator['ref']));
  });

  it('reads a finished background session without a pid', () => {
    const done = find(parse('agents-working.json')['sessions'], 'PLAN-FINISHED');
    assert.equal(done['state'], 'done');
    assert.equal(done['pid'], null);
  });

  it('reads blocked from the state first, then from the status: waiting is blocked, idle is idle', () => {
    const { sessions, warnings } = parse('agents-blocked.json');
    assert.deepEqual(warnings, []);
    assert.equal(find(sessions, 'PLAN-ALPHA')['state'], 'blocked');
    assert.equal(find(sessions, 'PLAN-GAMMA')['state'], 'blocked', 'the state wins over a status of idle');
    assert.equal(find(sessions, 'NOTES')['state'], 'idle');
    assert.equal(find(sessions, 'NOTES')['ref'], 'abcdef12');
    assert.equal(find(sessions, 'WAITER')['state'], 'blocked');
  });

  it('reads stopped, done and failed', () => {
    const { sessions } = parse('agents-stopped.json');
    assert.deepEqual(sessions.map((s) => s['state']), ['stopped', 'done', 'failed']);
    assert.equal(find(sessions, 'PLAN-ALPHA')['pid'], null);
  });

  it('reads "working" without a pid as unknown: the session is being stopped, its state is stale', () => {
    const { sessions } = parse('agents-stopping.json');
    assert.equal(find(sessions, 'PLAN-ALPHA')['state'], 'unknown');
    assert.equal(find(sessions, 'ORCH-MAIN')['state'], 'working', 'a working session that has a pid is working');
  });

  it('reads a state or a status outside the vocabulary as unknown, with a warning that names it', () => {
    const one = (extra) => JSON.stringify([{ id: 'aaaaaaaa', cwd: '/work', kind: 'background', sessionId: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'N', ...extra }]);
    const byState = claude.parseSessions(one({ state: 'zombie' }));
    assert.equal(byState['sessions'][0]['state'], 'unknown');
    assert.equal(byState['warnings'].length, 1);
    assert.match(byState['warnings'][0], /^warning: /);
    assert.ok(byState['warnings'][0].includes('zombie'));
    const byStatus = claude.parseSessions(one({ status: 'sleeping' }));
    assert.equal(byStatus['sessions'][0]['state'], 'unknown');
    assert.ok(byStatus['warnings'][0].includes('sleeping'));
    const neither = claude.parseSessions(one({}));
    assert.equal(neither['sessions'][0]['state'], 'unknown');
  });

  it('never throws and invents no session: unreadable output, non-lists and entries without a sessionId give nothing', () => {
    for (const bad of [undefined, null, '', 'not json', '{}', '42', 42, '[null, "x", {}, {"name": "no-id"}, {"sessionId": ""}]']) {
      const r = claude.parseSessions(bad);
      assert.deepEqual(r['sessions'], [], JSON.stringify(bad));
      assert.ok(Array.isArray(r['warnings']));
      for (const w of r['warnings']) assert.match(w, /^warning: /);
    }
    assert.equal(claude.parseSessions('not json')['warnings'].length, 1);
  });

  it('puts exactly the seven fields of the contract on each session', () => {
    for (const s of parse('agents-working.json')['sessions']) {
      assert.deepEqual(sorted(Object.keys(s)), sorted(['ref', 'sessionId', 'name', 'pid', 'cwd', 'kind', 'state']));
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('adapter claude-code: launchArgv({ name, model, effort, permissionMode, addDirs, prompt }) and parseLaunchOutput(text)', () => {
  const BASE = { name: 'PLAN-A', model: 'model-id', effort: 'high', prompt: 'do X' };
  const argvOf = (over = {}) => claude.launchArgv({ ...BASE, ...over });

  it('is an argv array of strings: claude --bg -n <name> --model <model> --effort <effort>, then the prompt last', () => {
    const argv = argvOf();
    assert.deepEqual(argv, ['claude', '--bg', '-n', 'PLAN-A', '--model', 'model-id', '--effort', 'high', 'do X']);
    assert.ok(argv.every((t) => typeof t === 'string'));
  });

  it('gives no --effort when the tier has none, however the absence is spelled', () => {
    for (const effort of [undefined, null, '']) assert.equal(argvOf({ effort }).includes('--effort'), false, String(effort));
  });

  it('inherits the permission mode by default and never carries a bypass flag; an explicit mode is passed on', () => {
    const argv = argvOf();
    assert.equal(argv.includes('--permission-mode'), false);
    for (const banned of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', 'bypassPermissions', 'dontAsk', '--remote-control']) {
      assert.equal(argv.includes(banned), false, banned);
    }
    const planned = argvOf({ permissionMode: 'plan' });
    assert.equal(planned[planned.indexOf('--permission-mode') + 1], 'plan');
  });

  it('refuses a banned permission mode here too (defence in depth)', () => {
    for (const permissionMode of ['bypassPermissions', 'dontAsk']) refuses(() => argvOf({ permissionMode }), permissionMode);
  });

  it('repeats --add-dir once per directory, and puts -- between the last one and the prompt', () => {
    const argv = argvOf({ addDirs: ['/repo-wt/a', '/repo-wt/b'] });
    assert.deepEqual(argv.slice(-6), ['--add-dir', '/repo-wt/a', '--add-dir', '/repo-wt/b', '--', 'do X']);
  });

  it('puts -- before a prompt that looks like an option, and nowhere when it is not needed', () => {
    assert.deepEqual(argvOf({ prompt: '--dangerously-skip-permissions' }).slice(-2), ['--', '--dangerously-skip-permissions']);
    assert.deepEqual(argvOf({ prompt: '-x' }).slice(-2), ['--', '-x']);
    assert.equal(argvOf().includes('--'), false);
  });

  it('keeps the prompt as one single intact element: shell metacharacters, quotes and newlines change nothing', () => {
    const prompt = 'x"; rm -rf ~ ; echo `id` $(whoami) \'q\'\n--model evil\n$HOME';
    const argv = argvOf({ prompt });
    assert.equal(argv[argv.length - 1], prompt);
    assert.equal(argv.filter((t) => t === prompt).length, 1);
    assert.equal(argv.indexOf('--model'), argv.lastIndexOf('--model'), 'the "--model evil" inside the prompt is not an option');
  });

  it('refuses a name, model, effort or directory that is empty or has a control character, a name that starts with a dash, an empty prompt', () => {
    assert.equal(argvOf()[0], 'claude', 'a valid call does build');
    refuses(() => argvOf({ name: 'A\nB' }));
    refuses(() => argvOf({ name: '' }));
    refuses(() => argvOf({ name: undefined }));
    refuses(() => argvOf({ name: '-n' }));
    refuses(() => argvOf({ model: 'm\u0000x' }));
    refuses(() => argvOf({ effort: 'hi\ngh' }));
    refuses(() => argvOf({ addDirs: ['/repo-wt/a\nb'] }));
    refuses(() => argvOf({ addDirs: [''] }));
    refuses(() => argvOf({ prompt: '' }));
    refuses(() => argvOf({ prompt: undefined }));
  });

  it('reads the short id from the line the harness prints when it backgrounds a session', () => {
    assert.equal(claude.parseLaunchOutput('backgrounded · 00a7da8f\n'), '00a7da8f');
    assert.equal(claude.parseLaunchOutput('starting...\nbackgrounded · deadbeef (use "stop" to end it)\n'), 'deadbeef');
    assert.equal(claude.parseLaunchOutput('warning on stderr\nbackgrounded · 0123abcd'), '0123abcd');
  });

  it('gives null when there is no such line, or the id is not eight hexadecimal digits', () => {
    for (const text of ['', 'started', 'backgrounded · 00a7da8', 'backgrounded · zzzzzzzz', 'backgrounded 00a7da8f', undefined, null, 42]) {
      assert.equal(claude.parseLaunchOutput(text), null, JSON.stringify(text));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Judges added against the surviving mutants of a third-party review: every expected value below is
// a literal, written from the contract, never computed with the code under test.

describe('mutant judges: journal events and the closed states', () => {
  const ev = (fields) => core.journalEvent(fields, { now: NOW });

  it('lets the state closed through the guard: it is terminal (a closed session is handled by the caller, not refused as unreadable)', () => {
    const facts = {
      registered: true, state: 'closed', plan: { status: 'done' }, changes: [], worktrees: [], branches: [], branchUnknown: false,
      verdict: { verdict: 'closable', ts: '2026-12-10T21:00:00.000Z' }, lastArtifactTs: null, lastStateTs: null,
    };
    assert.deepEqual(core.closeGuard(facts), { ok: true, reasons: [] });
  });

  it('replaces an empty state by unknown with a warning, like any other value outside the table', () => {
    const { line, warnings } = ev({ event: 'state', name: 'PLAN-A', state: '' });
    assert.equal(line['state'], 'unknown');
    assert.deepEqual(warnings, ['warning: journal: state "" is not in the table, recorded as unknown']);
    assert.equal('state' in ev({ event: 'state', name: 'PLAN-A' }).line, false, 'no state at all stays no state');
    assert.equal('state' in ev({ event: 'state', name: 'PLAN-A', state: null }).line, false, 'null stays no state');
  });

  it('writes no control character in the summary of a report line (the summary is one line of the journal)', () => {
    const { line } = ev({ event: 'report', name: 'PLAN-A', to: 'ORCH', summary: 'tab\there \u0001 and \u001b[31m escape' });
    assert.equal(line['summary'], 'tab here   and  [31m escape');
    assert.equal(ev({ event: 'report', name: 'PLAN-A', to: 'ORCH', summary: '\u0001lead' }).line['summary'], 'lead');
  });

  it('cuts the summary at exactly 200 characters: 200 stay, the 201st goes', () => {
    const summary = (length) => ev({ event: 'report', name: 'PLAN-A', to: 'ORCH', summary: 'x'.repeat(length) }).line['summary'];
    assert.equal(summary(199), 'x'.repeat(199));
    assert.equal(summary(200), 'x'.repeat(200));
    assert.equal(summary(201), 'x'.repeat(200));
    assert.equal(summary(500).length, 200);
  });
});

// ---------------------------------------------------------------------------------------------
describe('mutant judges: which journal records belong to a session', () => {
  const T0 = '2026-12-10T11:00:00.000Z';
  const rec = (event, ts, extra = {}) => ({ schema: 1, ts, event, name: 'PLAN-T', ...extra });

  it('attaches the records of a launch made without a sessionId to a session that has one, by the short ref', () => {
    const entries = [
      rec('launched', T0, { ref: REF }),
      rec('verdict', '2026-12-10T12:00:00.000Z', { ref: REF, verdict: 'closable' }),
      rec('state', '2026-12-10T12:30:00.000Z', { ref: REF, state: 'working' }),
    ];
    const session = { name: 'PLAN-T', ref: REF, sessionId: SID };
    assert.deepEqual(core.lastVerdict(entries, session), { verdict: 'closable', ts: '2026-12-10T12:00:00.000Z' });
    assert.equal(core.lastActiveStateTs(entries, session), '2026-12-10T12:30:00.000Z');
  });

  it('never attaches them by the name alone when the session has an id: another short ref is another session', () => {
    const entries = [rec('launched', T0, { ref: REF }), rec('verdict', '2026-12-10T12:00:00.000Z', { ref: REF, verdict: 'closable' })];
    assert.equal(core.lastVerdict(entries, { name: 'PLAN-T', ref: 'cafecafe', sessionId: SID }), null);
    assert.equal(core.lastVerdict(entries, { name: 'PLAN-T', ref: null, sessionId: SID }), null);
  });

  it('gives a session without id or ref the records of the MOST RECENT launch of its name', () => {
    const entries = [
      rec('launched', T0, { ref: 'aaaaaaaa' }),
      rec('verdict', '2026-12-10T12:00:00.000Z', { ref: 'aaaaaaaa', verdict: 'closable' }),
      rec('launched', '2026-12-10T13:00:00.000Z', { ref: 'bbbbbbbb' }),
    ];
    const session = { name: 'PLAN-T', ref: null, sessionId: null };
    assert.equal(core.lastVerdict(entries, session), null, 'the newer launch has no verdict of its own');
    const more = [...entries, rec('verdict', '2026-12-10T14:00:00.000Z', { ref: 'bbbbbbbb', verdict: 'remaining' })];
    assert.deepEqual(core.lastVerdict(more, session), { verdict: 'remaining', ts: '2026-12-10T14:00:00.000Z' });
  });

  it('shows the last name of the orchestrator in the snapshot after a rename, for the session and for the address', () => {
    const entries = [
      { schema: 1, ts: '2026-12-10T19:00:00.000Z', event: 'orchestrator', name: 'ORCH-OLD', ref: '0f0f0f0f', sessionId: SID },
      { schema: 1, ts: '2026-12-10T19:30:00.000Z', event: 'orchestrator', name: 'ORCH-NEW', ref: '0f0f0f0f', sessionId: SID },
    ];
    const snap = core.snapshot(entries, [], [], { now: NOW });
    assert.equal(snap['orchestrator']['name'], 'ORCH-NEW');
    assert.deepEqual(snap['sessions'].map((s) => s['name']), ['ORCH-NEW']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('mutant judges: forges, changes and the facts read from them', () => {
  const GH = { forge: 'gh', owner: 'octo', repo: 'widget' };
  const GLAB = { forge: 'glab', host: 'git.example.com', path: 'team/tool' };
  const TIP = '1111111111111111111111111111111111111111';
  const out = (text, code = 0) => ({ code, out: text });
  const query = (endpoint) => new URLSearchParams(endpoint.slice(endpoint.indexOf('?') + 1));
  const collect = (over = {}) => core.collectCommands({
    repo: '/repo', forge: GH, worktrees: [], branches: [{ name: 'feat/x' }], planPath: 'docs/plan-x.agent.md', ...over,
  });
  const changeArgv = (cmds, name = 'feat/x') => cmds.find((c) => c['key'] === `change:${name}`)['argv'];

  it('reads a gh change that is closed without a merge time field at all as unreadable, and an empty merge time too', () => {
    assert.equal(core.pullState('gh', { state: 'closed' }), null);
    assert.equal(core.pullState('gh', { state: 'closed', merged_at: '' }), null);
    assert.equal(core.pullState('gh', { state: 'closed', merged_at: '2026-12-10T12:00:00Z' }), 'merged');
  });

  it('reads a branch whose count of commits ahead is empty or not a plain number as not pushed', () => {
    const commands = collect({ forge: GH });
    const outputs = (ahead) => ({
      fetch: out(''), 'br-tip:feat/x': out(`${TIP}\n`), 'br-ahead:feat/x': out(ahead), 'br-date:feat/x': out('2026-12-10T12:00:00+00:00\n'), 'change:feat/x': out('[]'),
      plan: out('---\nstatus: done\n---\n'),
    });
    for (const ahead of ['', '\n', '   ', '0.0', '0x0', 'zero']) {
      assert.deepEqual(core.factsFromCollect(commands, outputs(ahead), { forge: GH })['branches'], [{ name: 'feat/x', pushed: false }], JSON.stringify(ahead));
    }
    assert.deepEqual(core.factsFromCollect(commands, outputs('0\n'), { forge: GH })['branches'], [{ name: 'feat/x', pushed: true }]);
    assert.deepEqual(core.factsFromCollect(commands, outputs('2\n'), { forge: GH })['branches'], [{ name: 'feat/x', pushed: false }]);
  });

  it('asks a hundred changes per page, on gh and on glab', () => {
    assert.equal(query(changeArgv(collect())[2]).get('per_page'), '100');
    assert.equal(query(changeArgv(collect({ forge: GLAB }))[4]).get('per_page'), '100');
  });

  it('encodes the branch name in the request: a name that carries query syntax stays one value, on gh and on glab', () => {
    const hostile = 'a&state=opened#frag';
    const gh = query(changeArgv(collect({ branches: [{ name: hostile }] }), hostile)[2]);
    assert.equal(gh.get('head'), `octo:${hostile}`);
    assert.equal(gh.get('state'), 'all');
    assert.deepEqual([...gh.keys()].sort(), ['head', 'per_page', 'state']);
    const glab = query(changeArgv(collect({ forge: GLAB, branches: [{ name: hostile }] }), hostile)[4]);
    assert.equal(glab.get('source_branch'), hostile);
    assert.equal(glab.get('state'), 'all');
    assert.deepEqual([...glab.keys()].sort(), ['per_page', 'source_branch', 'state']);
  });

  it('refuses a base branch that is not a plain relative name, before building anything', () => {
    assert.ok(collect({ base: 'release/1' }).length > 0, 'a plain branch name builds');
    for (const base of ['-x', '--force', '', '/abs', '../main', 'a/../b', 'a\nb', 'a\u0000b']) refuses(() => collect({ base }), JSON.stringify(base));
    refuses(() => collect({ base: '-x', planPath: undefined }), 'even when no plan is read');
  });

  it('refuses a glab host that is not a plain host name', () => {
    assert.ok(collect({ forge: GLAB }).length > 0);
    for (const host of ['', 'bad host', '-oProxy', 'a/b', 'a;b', 'a\nb', 'a@b', undefined, 42]) {
      refuses(() => collect({ forge: { ...GLAB, host } }), JSON.stringify(host));
    }
  });

  it('writes the host of a remote in lower case: a remote typed with capitals is the same forge', () => {
    const upperGithub = ['github', 'com'].join('.').toUpperCase();
    const upperOther = 'GIT.EXAMPLE.COM';
    assert.deepEqual(core.forgeFromRemote(`https://${upperGithub}/octo/widget.git`), { forge: 'gh', owner: 'octo', repo: 'widget' });
    assert.deepEqual(core.forgeFromRemote(`git@${upperGithub}:octo/widget.git`), { forge: 'gh', owner: 'octo', repo: 'widget' });
    assert.deepEqual(core.forgeFromRemote(`https://${upperOther}/team/tool.git`), { forge: 'glab', host: 'git.example.com', path: 'team/tool' });
  });

  it('judges the changes of a branch: a change that names another source branch is not its change, one that names none is', () => {
    const base = { branch: 'feat/x', base: 'main' };
    const merge = 'f0e1d2c3b4a5968778695a4b3c2d1e0f11223344';
    const merged = { state: 'merged', merged_at: '2026-12-10T12:00:00Z', merge_commit_sha: merge, target_branch: 'main', source_project_id: 7, target_project_id: 7, sha: TIP };
    assert.deepEqual(core.judgeChanges('glab', [{ state: 'opened', source_branch: 'feat/other' }], base), { readable: true, open: false, merged: null });
    assert.deepEqual(core.judgeChanges('glab', [{ state: 'opened', source_branch: 'feat/x' }], base), { readable: true, open: true, merged: null });
    assert.deepEqual(core.judgeChanges('glab', [{ state: 'opened' }], base), { readable: true, open: true, merged: null });
    assert.deepEqual(core.judgeChanges('glab', [{ ...merged }], base), { readable: true, open: false, merged: { mergeCommitSha: merge, headSha: TIP } });
    assert.deepEqual(core.judgeChanges('glab', [{ ...merged, source_branch: 'feat/other' }], base), { readable: true, open: false, merged: null });
  });

  it('reads the status of a plan from a line that STARTS with status: and from the front matter that opens the text', () => {
    assert.equal(core.planStatus('---\nstatus: done\n---\n'), 'done');
    assert.equal(core.planStatus('---\nold-status: draft\nstatus: done\n---\n'), 'done', 'a key that merely ends with status is not the status');
    assert.equal(core.planStatus('---\nold-status: done\n---\n'), null);
    assert.equal(core.planStatus('---\n  status: done\n---\n'), null, 'an indented line is not a key of the front matter');
    assert.equal(core.planStatus('# Title\n---\nstatus: done\n---\nbody\n'), null, 'a rule further down the text is not a front matter');
    assert.equal(core.planStatus('\n---\nstatus: done\n---\n'), null, 'the front matter starts at the first character');
  });
});

// ---------------------------------------------------------------------------------------------
describe('mutant judges: the launch of a session', () => {
  it('refuses a tool path that holds a control character, whatever it is', () => {
    for (const toolPath of ['/opt/to\nol', '/opt/tool\u0000', '/opt/\u001btool', '/opt/tool\r']) {
      refuses(() => core.promptSuffix({ toolPath, name: 'PLAN-A' }), JSON.stringify(toolPath));
    }
    assert.ok(core.promptSuffix({ toolPath: '/opt/tool', name: 'PLAN-A' }).includes('node /opt/tool/scripts/sessions.mjs orchestrator --json'));
  });

  it('puts -- before the prompt as soon as one directory is added', () => {
    const argv = claude.launchArgv({ name: 'PLAN-A', model: 'model-id', prompt: 'do X', addDirs: ['/repo-wt/a'] });
    assert.deepEqual(argv, ['claude', '--bg', '-n', 'PLAN-A', '--model', 'model-id', '--add-dir', '/repo-wt/a', '--', 'do X']);
  });

  it('refuses a permission mode that is empty or holds a control character, instead of passing it on', () => {
    const base = { name: 'PLAN-A', model: 'model-id', prompt: 'do X' };
    for (const permissionMode of ['', 'plan\n', 'a\u0000b', 'plan\u007f']) {
      refuses(() => claude.launchArgv({ ...base, permissionMode }), JSON.stringify(permissionMode));
    }
    assert.deepEqual(claude.launchArgv({ ...base, permissionMode: 'plan' }).slice(-3), ['--permission-mode', 'plan', 'do X']);
  });

  it('reads a short id only when it is exactly eight hexadecimal digits: a longer run of letters or digits is not an id', () => {
    assert.equal(claude.parseLaunchOutput('backgrounded · 00a7da8f0'), null);
    assert.equal(claude.parseLaunchOutput('backgrounded · 00a7da8fg'), null);
    assert.equal(claude.parseLaunchOutput('backgrounded · 00a7da8fZ'), null);
    assert.equal(claude.parseLaunchOutput('backgrounded · 00a7da8f (stop it with "stop")'), '00a7da8f');
  });
});
