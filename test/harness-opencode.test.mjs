import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adapterFor } from '../scripts/lib/harness/index.mjs';

const sessionId = 'ses_test-session';
const cwd = '/test/worktree';
const model = 'test-provider/test-model';

function member(key) {
  const adapter = adapterFor('opencode');
  assert.notEqual(adapter, null, 'the closed registry contains opencode');
  assert.equal(typeof adapter[key], 'function', `opencode exposes ${key}`);
  return adapter[key];
}

test('OpenCode launchArgv starts a named first turn with an explicit identity and model', () => {
  assert.deepEqual(member('launchArgv')({ sessionId, cwd, name: 'test-session', model, prompt: 'Test brief' }), [
    'opencode', 'run', '-s', sessionId, '-m', model, '--title', 'test-session', 'Test brief',
  ]);
});

test('OpenCode turnArgv keeps a flag-like prompt in one literal argument', () => {
  assert.deepEqual(member('turnArgv')({ sessionId, cwd, model, prompt: '--test brief' }), [
    'opencode', 'run', '-s', sessionId, '-m', model, '--', '--test brief',
  ]);
});

test('OpenCode resumeArgv reattaches to the same id without a prompt or a shell', () => {
  assert.deepEqual(member('resumeArgv')({ sessionId, cwd }), ['opencode', '-s', sessionId]);
});

test('OpenCode forges a session id from a validated slug', () => {
  const forge = member('sessionIdFromSlug');
  assert.equal(forge('test-session'), sessionId);
  for (const bad of ['', '../test', 'test\n', 'Test', 'x'.repeat(64)]) {
    assert.throws(() => forge(bad), /slug/i);
  }
});

test('OpenCode tests the proven version for interactive windows', () => {
  assert.ok(adapterFor('opencode')?.testedVersions?.includes('2.5.1'), 'testedVersions includes 2.5.1');
});

test('OpenCode isAlive inspects exact argv boundaries in a simulated proc tree', (t) => {
  const isAlive = member('isAlive');
  const procDir = mkdtempSync(join(tmpdir(), 'sessions-proc-'));
  t.after(() => rmSync(procDir, { recursive: true, force: true }));
  const proc = (pid, argv) => {
    mkdirSync(join(procDir, String(pid)), { recursive: true });
    writeFileSync(join(procDir, String(pid), 'cmdline'), `${argv.join('\0')}\0`);
    writeFileSync(join(procDir, String(pid), 'stat'), `${pid} (opencode) S 1 ${'0 '.repeat(17)}123\n`);
  };
  proc(100, ['/test/bin/opencode', '-s', `${sessionId}-other`]);
  proc(101, ['/test/bin/unrelated', 'opencode', '-s', sessionId]);
  proc(102, ['/test/bin/opencode', 'run', '-s', 'ses_other', sessionId]);
  assert.equal(isAlive(sessionId, { procDir }), false);
  proc(103, ['/test/bin/opencode', '-s', sessionId]);
  assert.equal(isAlive(sessionId, { procDir }), true);
  proc(103, ['/test/bin/opencode', 'run', '-s', sessionId, '-m', model, 'Test brief']);
  assert.equal(isAlive(sessionId, { procDir }), true);
});

test('OpenCode has an adapter-specific prompt suffix with no Claude-only close command', () => {
  const suffix = member('promptSuffix')({ name: 'test-session', toolPath: '/test/tool' });
  assert.equal(typeof suffix, 'string');
  assert.match(suffix, /report/i);
  assert.doesNotMatch(suffix, /\/ask-can-close|claude stop/i);
});

test('OpenCode refuses a Claude-only chrome option when building argv', () => {
  const make = member('launchArgv');
  assert.throws(() => make({ sessionId, cwd, model, name: 'test-session', prompt: 'Test brief', harnessOptions: ['chrome'] }), /chrome/i);
});

// <state>/harness/opencode-events.jsonl: one JSON object per line. All rows
// require ts (ISO instant), event, sessionId (ses_<slug>), and absolute cwd.
// title is optional and appears in reader output only if approved by config.
// detail is optional text, or { type, tool? } for permission.asked.
// run.exited additionally requires a non-negative integer exitCode and may
// carry sentAt (ISO instant) and signal (string or null).
const base = { ts: '2026-01-02T03:04:05.000Z', sessionId, cwd };
const events = [
  { event: 'session.execution.started' },
  { event: 'session.execution.succeeded' },
  { event: 'session.execution.failed' },
  { event: 'session.execution.interrupted' },
  { event: 'permission.asked', detail: { type: 'edit', tool: 'test-tool' } },
  { event: 'form.created', detail: 'Question asked' },
  { event: 'run.exited', exitCode: 0, sentAt: base.ts, signal: null },
].map((event) => ({ ...base, ...event }));
const jsonl = (rows) => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;

test('the OpenCode event reader retains all seven recognized events and drops unknown events with WARN', () => {
  const parse = member('parseEvents');
  const unknown = { ...base, event: 'session.execution.unrecognized' };
  const expected = [...events.slice(0, 1), unknown, ...events.slice(1)];
  const { entries, warnings } = parse(jsonl(expected), { titles: [] });
  assert.deepEqual(entries, events);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^WARN\b/);
});

test('OpenCode event rows refuse invalid timestamps, session ids, paths, and exit codes', () => {
  const parse = member('parseEvents');
  const { entries, warnings } = parse(jsonl([
    { ...events[0], ts: 'yesterday' },
    { ...events[0], sessionId: 'test-session' },
    { ...events[0], cwd: 'test-worktree' },
    { ...events.at(-1), exitCode: -1 },
  ]), { titles: [] });
  assert.deepEqual(entries, []);
  assert.equal(warnings.length, 4);
  assert.ok(warnings.every((warning) => /^WARN\b/.test(warning)));
});

test('OpenCode event titles appear only on exact configured approval', () => {
  const parse = member('parseEvents');
  const approved = { ...events[0], title: 'test-session' };
  const other = { ...events[1], title: 'test-session-other' };
  assert.deepEqual(parse(jsonl([approved, other]), { titles: ['test-session'] }).entries, [approved, events[1]]);
  assert.deepEqual(parse(jsonl([approved]), { titles: [] }).entries, [events[0]]);
});

test('status reads OpenCode activity from the public state root and warns about unknown events', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'sessions-opencode-state-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const registry = join(home, 'registry');
  const state = join(home, 'state');
  mkdirSync(registry);
  mkdirSync(join(state, 'harness'), { recursive: true });
  const ts = new Date().toISOString();
  writeFileSync(join(registry, 'journal.jsonl'), jsonl([
    { schema: 1, ts, name: 'test-session', event: 'launched', harness: 'opencode', sessionId, worktree: home },
  ]));
  writeFileSync(join(state, 'harness', 'opencode-events.jsonl'), jsonl([
    { ...events[1], ts, cwd: home }, { ...base, ts, cwd: home, event: 'test-unknown' },
  ]));
  writeFileSync(join(home, 'opencode'), '#!/bin/sh\n[ "$1" = --version ] || exit 99\nprintf "2.5.1\\n"\n', { mode: 0o700 });
  const cli = fileURLToPath(new URL('../scripts/sessions.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'status', '--harness', 'opencode', '--json'], {
    encoding: 'utf8', timeout: 5000,
    env: { HOME: home, USERPROFILE: home, PATH: home, MAGCC_STATE_DIR: state, MAGCC_SESSIONS_DIR: registry },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^WARN\b/m);
  assert.equal(JSON.parse(r.stdout).sessions.find((entry) => entry.sessionId === sessionId)?.state, 'done');
});
