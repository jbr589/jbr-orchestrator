// Tests of the command line of the monitor: scripts/monitor.mjs
//
//   monitor [--once] [--threshold <tokens>] [--window <seconds>] [--harness claude-code|none]
//
// The monitor is started in the background by the orchestrator. It watches what the orchestrator would otherwise have
// to ask for, and it ends at its FIRST batch: its output wakes the orchestrator, which starts it again.
//   --once       one pass, now: the lines that are ready are printed, then the monitor ends (even with no line)
//   --window     seconds, 0 to 120 (45 by default): a batch is printed this long after its first line, so the lines
//                that come together leave together
//   --threshold  the context size above which a `CONTEXT` line is added (200000 by default; "above" is strict)
//   --harness    where the list of sessions comes from: `claude-code` (the adapter of the repository, through the
//                binary of MAGCC_SESSIONS_HARNESS_BIN) or `none` (no program is ever called, there is no session event)
// Exit codes: 0, 2 for a usage error (`monitor: <message>` on stderr, nothing on stdout, nothing written).
//
// The command is spawned. Nothing real is ever run: the harness is a fake binary, the state, the registry and the
// home folder are throw-away folders.
//
// What it reads
//   the journal of the forge watcher   <state>/forge-watch/journal.jsonl     only the complete lines added since the last pass
//   the registry of the sessions       <registry>/journal.jsonl              MAGCC_SESSIONS_DIR (the filters below)
//   the list of the harness            `claude agents --json --all`          a session is known by its `sessionId`
//   the orchestrator                   the last `orchestrator` event of the registry (its name, its sessionId)
//   the transcript of the orchestrator <home>/.claude/projects/<folder>/<sessionId>.jsonl
//
// What it prints (one batch, one write, in this order; the lines are fixed)
//   WATCHER <project> !<change> <verdict> <sha8 | cause | -> <url | ->     (the sha only for a merged verdict)
//   OPENED <name>                  a session that came into the list
//   CLOSED <name>                  a session that left the list
//   CONTEXT <n>k (threshold <s>k)  last, when the context of the orchestrator is above the threshold; n is the number of
//                                  tokens over 1000 with at most 3 decimals, a dot, no grouping: 250k, 200.001k, 1234.567k
//   The context is input + cache read + cache written of the LAST call of the main conversation: a sidechain
//   call and a `<synthetic>` message are not calls, and the output tokens are not part of it.
//
// What it leaves out (and counts)
//   OPENED  for a session the registry says it launched (a `launched` event with that sessionId)
//   CLOSED  for a session the registry closed less than 60 s ago (a `closed` event with that sessionId)
//   WATCHER for a verdict whose subscriber is not the orchestrator; if the registry cannot be read (a bad line, or no
//           registry) the verdicts are all kept, and a bad line is a `warning:` on stderr
//
// State (under the state folder, the folder 0700, the files 0600)
//   monitor/cursor.json     replaced   where the last pass stopped. Absent: the monitor arms itself at the present end of
//                                       what it reads and prints nothing. Invalid: the same, with a `warning:`.
//   monitor/batches.jsonl   appended   one JSON line per batch that was printed: { ts, emitted: true, retained: {...}, dropped: {...} }
//                                       (the two objects count what was kept and what was left out, by cause)
//
// Test override: MAGCC_MONITOR_TEST_POLL_MS=<n> replaces the length of the pause between two passes, and the time between
// two reads of the list of the harness, by n milliseconds.

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Replay: MAGCC_JUDGE_MONITOR=<file> judges another implementation of the command (a throw-away reference, for instance).
const SCRIPT = process.env['MAGCC_JUDGE_MONITOR'] ?? fileURLToPath(new URL('../scripts/monitor.mjs', import.meta.url));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const MERGE = 'f0e1d2c3b4a5968778695a4b3c2d1e0f11223344';
const MR_URL = 'https://git.example.com/team/tool/-/merge_requests/7';
const SID_ORCH = '0f0f0f0f-0000-4000-8000-0000000000b2';
const SID_A = 'a1a1a1a1-0000-4000-8000-0000000000a1';
const SID_B = 'b2b2b2b2-0000-4000-8000-0000000000b3';
const SID_C = 'c3c3c3c3-0000-4000-8000-0000000000c4';

let tmp;
let home;
let harnessDir;
let caseCount = 0;
let stateDir;
let registryDir;

const FAKE_HARNESS = `
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(argv) + '\\n');
if (fs.existsSync(path.join(dir, 'fail'))) process.exit(1);
if (argv[0] === 'agents') {
  const pending = path.join(process.env.MAGCC_STATE_DIR, 'next-verdict.json');
  if (fs.existsSync(pending)) {
    const { journal, line } = JSON.parse(fs.readFileSync(pending, 'utf8'));
    fs.appendFileSync(journal, line);
    fs.unlinkSync(pending);
  }
  try { process.stdout.write(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')); } catch { process.stdout.write('[]'); }
  process.exit(0);
}
process.exit(1);
`;

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'magcc-monitor-')));
  home = join(tmp, 'home');
  harnessDir = join(tmp, 'harness');
  for (const folder of [home, harnessDir, join(tmp, 'cases')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(harnessDir, 'claude'), `#!${process.execPath}\n${FAKE_HARNESS}\n`);
  chmodSync(join(harnessDir, 'claude'), 0o755);
});

after(() => rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => {
  caseCount += 1;
  stateDir = join(tmp, 'cases', `state-${caseCount}`);
  registryDir = join(tmp, 'cases', `registry-${caseCount}`);
  for (const file of ['calls.log', 'agents.json', 'fail']) rmSync(join(harnessDir, file), { force: true });
  rmSync(join(home, '.claude'), { recursive: true, force: true });
});

const paths = () => ({
  journal: join(stateDir, 'forge-watch', 'journal.jsonl'),
  cursor: join(stateDir, 'monitor', 'cursor.json'),
  batches: join(stateDir, 'monitor', 'batches.jsonl'),
  monitorDir: join(stateDir, 'monitor'),
  registry: join(registryDir, 'journal.jsonl'),
});

function environment(env = {}) {
  const full = { ...process.env };
  for (const key of Object.keys(full)) if ((key.startsWith('MAGCC_') && !key.startsWith('MAGCC_JUDGE_')) || key.startsWith('XDG_')) delete full[key];
  Object.assign(full, {
    HOME: home, USERPROFILE: home, MAGCC_STATE_DIR: stateDir, MAGCC_SESSIONS_DIR: registryDir,
    MAGCC_SESSIONS_HARNESS_BIN: join(harnessDir, 'claude'), MAGCC_SESSIONS_TEST: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH: `${harnessDir}${delimiter}${process.env['PATH']}`,
    ...env,
  });
  for (const [key, value] of Object.entries(full)) if (value === undefined) delete full[key];
  return full;
}
function run(args, { env = {}, nodeArgs = [], timeout = 60_000 } = {}) {
  const r = spawnSync(process.execPath, [...nodeArgs, SCRIPT, ...args], { encoding: 'utf8', env: environment(env), cwd: tmp, timeout });
  return { code: r.status, out: r.stdout, err: r.stderr, error: r.error };
}

// --- the state and the registry, from the test's point of view
// Durations are measured on a monotonic clock: the wall clock jumps under load (WSL), a duration read on it is not one.
const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);
const iso = (msAgo = 0) => new Date(new Date().getTime() - msAgo).toISOString();
const linesOf = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const objectsOf = (file) => linesOf(file).map((line) => JSON.parse(line));
const toText = (lines) => lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n';
function appendTo(file, lines) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${existsSync(file) ? readFileSync(file, 'utf8') : ''}${toText(lines)}`);
}
const registryLine = (event, extra = {}) => ({ schema: 1, ts: iso(), event, ...extra });
const orchestrator = (extra = {}) => registryLine('orchestrator', { name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_ORCH, pid: 4242, ...extra });
const launched = (name, sessionId, extra = {}) => registryLine('launched', { name, ref: sessionId.slice(0, 8), sessionId, ...extra });
const closed = (name, sessionId, extra = {}) => registryLine('closed', { name, ref: sessionId.slice(0, 8), sessionId, ...extra });
const verdict = (extra = {}) => ({
  v: 1, ts: iso(), id: 'w-1a2b3c4d', forge: 'glab', host: 'git.example.com', project: 'team/tool', change: 7, until: 'merged',
  subscriber: 'ORCH-MAIN', verdict: 'merged', cause: null, sha: MERGE, url: MR_URL, job: null, ...extra,
});
const MERGED_LINE = `WATCHER team/tool !7 merged ${MERGE.slice(0, 8)} ${MR_URL}`;

const agent = (name, sessionId, extra = {}) => ({
  id: sessionId.slice(0, 8), sessionId, name, cwd: '/work/tree', kind: 'background', state: 'working', pid: 41001, startedAt: 1, ...extra,
});
const setAgents = (list) => writeFileSync(join(harnessDir, 'agents.json'), JSON.stringify(list));
const harnessCalls = () => {
  const file = join(harnessDir, 'calls.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};

/** A transcript of the orchestrator: the main conversation, with the last call of the given size. */
function setTranscript(lines, folder = '-work-project') {
  const dir = join(home, '.claude', 'projects', folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SID_ORCH}.jsonl`), toText(lines));
}
const assistant = (input, { model = 'model-x', sidechain = false, cacheRead = 300, cacheWritten = 50, output = 9_999 } = {}) => ({
  type: 'assistant', isSidechain: sidechain,
  message: { model, usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWritten, output_tokens: output } },
});

/** The monitor is armed: a first pass that sees the present state and prints nothing. */
function arm(extra = []) {
  const r = run(['--once', ...extra]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '', 'arming prints nothing');
  return r;
}
const mode = (file) => statSync(file).mode & 0o777;

// ---------------------------------------------------------------------------------------------
describe('arming and the cursor', () => {
  it('a first pass prints nothing, even with a journal that is not empty, and leaves a cursor 0600 in a folder 0700', () => {
    appendTo(paths().journal, [verdict()]);
    appendTo(paths().registry, [orchestrator()]);
    setAgents([agent('PLAN-A', SID_A)]);
    const r = arm();
    assert.equal(r.err, '');
    assert.equal(typeof JSON.parse(readFileSync(paths().cursor, 'utf8')), 'object');
    assert.equal(mode(paths().cursor), 0o600);
    assert.equal(mode(paths().monitorDir), 0o700);
    assert.deepEqual(linesOf(paths().batches), []);
  });
  it('after it, the lines that are added are printed once', () => {
    appendTo(paths().registry, [orchestrator()]);
    setTranscript([assistant(1_000)]);
    appendTo(paths().journal, [verdict({ id: 'w-00000001' })]);
    arm();
    appendTo(paths().journal, [verdict({ id: 'w-00000002' })]);
    const first = run(['--once']);
    assert.equal(first.code, 0, first.err);
    assert.equal(first.out, `${MERGED_LINE}\n`);
    assert.equal(first.err, '');
    const second = run(['--once']);
    assert.equal(second.out, '');
  });
  it('a pass with nothing new prints nothing and ends', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    const r = run(['--once']);
    assert.deepEqual([r.code, r.out, r.err], [0, '', '']);
  });
  it('an invalid cursor (garbage, an empty file, not an object) is a warning and a new arming: what was there is not replayed', () => {
    appendTo(paths().registry, [orchestrator()]);
    for (const bad of ['garbage', '', '[]', '42', '"x"', 'null']) {
      rmSync(stateDir, { recursive: true, force: true });
      arm();
      writeFileSync(paths().cursor, bad);
      appendTo(paths().journal, [verdict({ id: 'w-00000009' })]);
      const r = run(['--once']);
      assert.equal(r.code, 0, bad);
      assert.equal(r.out, '', `${JSON.stringify(bad)}: the line added before the new arming is not replayed`);
      assert.match(r.err, /^warning: /m, bad);
      assert.equal(typeof JSON.parse(readFileSync(paths().cursor, 'utf8')), 'object', 'a valid cursor again');
      assert.notEqual(readFileSync(paths().cursor, 'utf8'), bad);
      appendTo(paths().journal, [verdict({ id: 'w-0000000a' })]);
      assert.equal(run(['--once']).out, `${MERGED_LINE}\n`, `${JSON.stringify(bad)}: and it follows the journal again`);
    }
  });
  it('a cursor whose list of sessions is not valid is a warning and a new arming: the old list is not compared to the new one', () => {
    appendTo(paths().registry, [orchestrator()]);
    setAgents([agent('PLAN-A', SID_A)]);
    const badLists = [{}, 'x', [1], [null], [{ sessionId: 'old-1' }], [{ name: 'OLD' }], [{ sessionId: '', name: 'OLD' }], [{ sessionId: 7, name: 'OLD' }]];
    for (const sessions of badLists) {
      rmSync(stateDir, { recursive: true, force: true });
      arm();
      const cursor = JSON.parse(readFileSync(paths().cursor, 'utf8'));
      writeFileSync(paths().cursor, JSON.stringify({ ...cursor, sessions }));
      const r = run(['--once']);
      assert.equal(r.code, 0, `${JSON.stringify(sessions)}: ${r.err}`);
      assert.equal(r.out, '', `${JSON.stringify(sessions)}: no OPENED or CLOSED is made up from a list that cannot be read`);
      assert.match(r.err, /^warning: cursor\.json: /m, JSON.stringify(sessions));
      assert.deepEqual(JSON.parse(readFileSync(paths().cursor, 'utf8'))['sessions'], [{ sessionId: SID_A, name: 'PLAN-A' }]);
    }
  });
  it('replaces the cursor and leaves the target of a link alone', () => {
    appendTo(paths().registry, [orchestrator()]);
    const external = join(tmp, 'cases', `cursor-${caseCount}.json`);
    writeFileSync(external, 'untouched\n');
    mkdirSync(paths().monitorDir, { recursive: true });
    symlinkSync(external, paths().cursor);
    // an unreadable cursor is a new arming, and the arming writes the cursor
    assert.equal(run(['--once']).code, 0);
    assert.equal(readFileSync(external, 'utf8'), 'untouched\n');
    assert.equal(lstatSync(paths().cursor).isSymbolicLink(), false);
    assert.equal(typeof JSON.parse(readFileSync(paths().cursor, 'utf8')), 'object');
  });
  it('replaces the cursor after a pass too: a link is replaced by a plain file and its target is left alone', () => {
    appendTo(paths().registry, [orchestrator()]);
    setTranscript([assistant(1_000)]);
    arm();
    const external = join(tmp, 'cases', `cursor-after-${caseCount}.json`);
    const before = readFileSync(paths().cursor, 'utf8');
    writeFileSync(external, before);
    rmSync(paths().cursor);
    symlinkSync(external, paths().cursor);
    appendTo(paths().journal, [verdict()]);
    assert.equal(run(['--once']).out, `${MERGED_LINE}\n`);
    assert.equal(readFileSync(external, 'utf8'), before);
    assert.equal(lstatSync(paths().cursor).isSymbolicLink(), false);
    assert.notEqual(readFileSync(paths().cursor, 'utf8'), before, 'the cursor moved');
  });
  it('does not take a line that is still being written: it waits until the line is complete', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    const line = JSON.stringify(verdict());
    mkdirSync(join(paths().journal, '..'), { recursive: true });
    writeFileSync(paths().journal, line.slice(0, 60));
    assert.equal(run(['--once']).out, '');
    writeFileSync(paths().journal, `${line}\n`);
    assert.equal(run(['--once']).out, `${MERGED_LINE}\n`);
    assert.equal(run(['--once']).out, '');
  });
  it('reads a journal that was cut shorter than its cursor from its start, in the same file', () => {
    appendTo(paths().registry, [orchestrator()]);
    appendTo(paths().journal, [verdict({ id: 'w-00000001' }), verdict({ id: 'w-00000002' }), verdict({ id: 'w-00000003' })]);
    arm();
    const armed = JSON.parse(readFileSync(paths().cursor, 'utf8'));
    const before = statSync(paths().journal);
    writeFileSync(paths().journal, toText([verdict({ id: 'w-00000004', change: 9 })]));
    const later = statSync(paths().journal);
    assert.equal(later.ino, before.ino, 'the same file, cut in place');
    assert.ok(later.size < armed['journal']['offset'], 'shorter than the position of the cursor');
    const r = run(['--once']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `WATCHER team/tool !9 merged ${MERGE.slice(0, 8)} ${MR_URL}\n`);
  });
  it('reads a journal that was replaced by another file from its start, even when the new file is longer than the cursor', () => {
    appendTo(paths().registry, [orchestrator()]);
    appendTo(paths().journal, [verdict({ id: 'w-00000001', change: 7 })]);
    arm();
    const armed = JSON.parse(readFileSync(paths().cursor, 'utf8'));
    const before = statSync(paths().journal);
    const fresh = `${paths().journal}.fresh`;
    writeFileSync(fresh, toText([verdict({ id: 'w-00000002', change: 8 }), verdict({ id: 'w-00000003', change: 9 })]));
    renameSync(fresh, paths().journal);
    const later = statSync(paths().journal);
    assert.notEqual(later.ino, before.ino, 'another file');
    assert.ok(later.size > armed['journal']['offset'], 'longer than the position of the cursor');
    const r = run(['--once']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `WATCHER team/tool !8 merged ${MERGE.slice(0, 8)} ${MR_URL}\nWATCHER team/tool !9 merged ${MERGE.slice(0, 8)} ${MR_URL}\n`);
  });
});

describe('what the watcher says', () => {
  const printed = (extra, subscriber) => {
    rmSync(stateDir, { recursive: true, force: true });
    appendTo(paths().registry, [orchestrator()]);
    arm();
    appendTo(paths().journal, [verdict({ ...extra, ...(subscriber ? { subscriber } : {}) })]);
    const r = run(['--once']);
    assert.equal(r.code, 0, r.err);
    return r.out;
  };
  it('prints each verdict as one line: the sha for merged, the cause for failed, a dash for the rest', () => {
    assert.equal(printed({}), `${MERGED_LINE}\n`);
    assert.equal(printed({ verdict: 'failed', cause: 'job-failed', sha: HEAD, job: 'verify', url: 'https://git.example.com/team/tool/-/jobs/305' }),
      'WATCHER team/tool !7 failed job-failed https://git.example.com/team/tool/-/jobs/305\n');
    assert.equal(printed({ verdict: 'failed', cause: 'canceled', sha: HEAD, url: null }), 'WATCHER team/tool !7 failed canceled -\n');
    assert.equal(printed({ verdict: 'closed', sha: null }), `WATCHER team/tool !7 closed - ${MR_URL}\n`);
    assert.equal(printed({ verdict: 'not-found', sha: null, url: null }), 'WATCHER team/tool !7 not-found - -\n');
    assert.equal(printed({ verdict: 'expired', sha: null, url: null }), 'WATCHER team/tool !7 expired - -\n');
  });
  it('prints several verdicts in the order of the journal, in one write', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    appendTo(paths().journal, [verdict({ id: 'w-00000001', change: 7 }), verdict({ id: 'w-00000002', change: 8, verdict: 'closed', sha: null })]);
    assert.equal(run(['--once']).out, `${MERGED_LINE}\nWATCHER team/tool !8 closed - ${MR_URL}\n`);
  });
  it('prints MERGED instead of WATCHER for an approval that merged', () => {
    assert.equal(printed({ action: 'arm' }), `MERGED team/tool !7 ${MERGE.slice(0, 8)}\n`);
    assert.equal(run(['--once']).out, '', 'the approval is emitted only once');
  });
  it('leaves out a verdict that is for another subscriber', () => {
    assert.equal(printed({}, 'SOMEONE-ELSE'), '');
    appendTo(paths().journal, [verdict({ id: 'w-00000003', subscriber: 'SOMEONE-ELSE' }), verdict({ id: 'w-00000004' })]);
    assert.equal(run(['--once']).out, `${MERGED_LINE}\n`);
  });
  it('keeps every verdict, with a warning, when the registry has a line that cannot be read', () => {
    appendTo(paths().registry, [orchestrator(), 'this is not json']);
    arm();
    appendTo(paths().journal, [verdict({ subscriber: 'SOMEONE-ELSE' })]);
    const r = run(['--once']);
    assert.equal(r.out, `${MERGED_LINE}\n`);
    assert.match(r.err, /^warning: /m);
  });
  it('keeps every verdict when there is no registry at all', () => {
    arm();
    appendTo(paths().journal, [verdict({ subscriber: 'SOMEONE-ELSE' })]);
    const r = run(['--once']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${MERGED_LINE}\n`);
  });
  it('drops a line of the journal that is not a verdict, or longer than 4 KiB, with a warning, and goes on', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    appendTo(paths().journal, [
      'not json',
      verdict({ id: 'w-00000005', verdict: 'watcher-silent' }),
      verdict({ id: 'w-00000006', url: `https://git.example.com/${'x'.repeat(4200)}` }),
      verdict({ id: 'w-00000007' }),
    ]);
    const r = run(['--once']);
    assert.equal(r.out, `${MERGED_LINE}\n`);
    assert.match(r.err, /^warning: /m);
  });
});

describe('what the harness says', () => {
  it('asks the harness for its list, read-only, once per pass', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    assert.deepEqual(harnessCalls(), [['agents', '--json', '--all']]);
    run(['--once']);
    assert.equal(harnessCalls().length, 2);
  });
  it('prints OPENED for a session that came and CLOSED for one that left, with its name', () => {
    appendTo(paths().registry, [orchestrator()]);
    setTranscript([assistant(1_000)]);
    setAgents([agent('PLAN-A', SID_A)]);
    arm();
    setAgents([agent('PLAN-B', SID_B)]);
    const r = run(['--once']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.out.split('\n').filter(Boolean).sort(), ['CLOSED PLAN-A', 'OPENED PLAN-B']);
    assert.equal(r.err, '');
    assert.equal(run(['--once']).out, '', 'and it is said once');
  });
  it('a session that is still there, in any state, says nothing', () => {
    appendTo(paths().registry, [orchestrator()]);
    setAgents([agent('PLAN-A', SID_A)]);
    arm();
    setAgents([agent('PLAN-A', SID_A, { state: 'idle' })]);
    assert.equal(run(['--once']).out, '');
    setAgents([agent('PLAN-A', SID_A, { state: 'blocked' })]);
    assert.equal(run(['--once']).out, '');
  });
  it('leaves out OPENED for a session that the registry says it launched', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    setAgents([agent('PLAN-B', SID_B), agent('PLAN-A', SID_A)]);
    appendTo(paths().registry, [launched('PLAN-B', SID_B)]);
    assert.equal(run(['--once']).out, 'OPENED PLAN-A\n');
  });
  it('leaves out CLOSED for a session that the registry closed less than 60 s ago, and keeps the older ones', () => {
    appendTo(paths().registry, [orchestrator(), launched('PLAN-A', SID_A), launched('PLAN-B', SID_B)]);
    setAgents([agent('PLAN-A', SID_A), agent('PLAN-B', SID_B)]);
    arm();
    setAgents([]);
    appendTo(paths().registry, [closed('PLAN-A', SID_A, { ts: iso(5_000) }), closed('PLAN-B', SID_B, { ts: iso(120_000) })]);
    assert.equal(run(['--once']).out, 'CLOSED PLAN-B\n');
  });
  it('does not hold back a CLOSED for a close that is dated in the future: past the allowed skew it is not a close of the tool', () => {
    appendTo(paths().registry, [orchestrator(), launched('PLAN-A', SID_A), launched('PLAN-B', SID_B), launched('PLAN-C', SID_C)]);
    setAgents([agent('PLAN-A', SID_A), agent('PLAN-B', SID_B), agent('PLAN-C', SID_C)]);
    arm();
    setAgents([]);
    appendTo(paths().registry, [
      closed('PLAN-A', SID_A, { ts: iso(-5_000) }), // a little ahead of the clock: inside the skew, a close of the tool
      closed('PLAN-B', SID_B, { ts: iso(-35_000) }), // beyond the skew
      closed('PLAN-C', SID_C, { ts: iso(-3_600_000) }), // an hour ahead
    ]);
    assert.deepEqual(run(['--once']).out.split('\n').filter(Boolean).sort(), ['CLOSED PLAN-B', 'CLOSED PLAN-C']);
  });
  it('prints the watcher first, then OPENED, then CLOSED, whatever the order in which they happened', () => {
    appendTo(paths().registry, [orchestrator()]);
    setTranscript([assistant(1_000)]);
    setAgents([agent('PLAN-A', SID_A)]);
    arm();
    setAgents([agent('PLAN-B', SID_B)]);
    appendTo(paths().journal, [verdict()]);
    const r = run(['--once']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${MERGED_LINE}\nOPENED PLAN-B\nCLOSED PLAN-A\n`);
  });
  it('a list that cannot be read is a warning, not an empty list: nobody is said to be closed', () => {
    appendTo(paths().registry, [orchestrator()]);
    setAgents([agent('PLAN-A', SID_A)]);
    arm();
    writeFileSync(join(harnessDir, 'fail'), '');
    const failed = run(['--once']);
    assert.equal(failed.code, 0);
    assert.equal(failed.out, '');
    assert.match(failed.err, /^warning: /m);
    rmSync(join(harnessDir, 'fail'));
    assert.equal(run(['--once']).out, '', 'the session that was there is still there');
  });
  it('--harness none calls no program and reports no session, but still reports the watcher', () => {
    appendTo(paths().registry, [orchestrator()]);
    setAgents([agent('PLAN-A', SID_A)]);
    assert.equal(run(['--once', '--harness', 'none']).out, '');
    setAgents([]);
    appendTo(paths().journal, [verdict()]);
    const r = run(['--once', '--harness', 'none']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${MERGED_LINE}\n`);
    assert.deepEqual(harnessCalls(), []);
  });
});

describe('the context of the orchestrator', () => {
  const batch = (extra = []) => {
    appendTo(paths().journal, [verdict({ id: `w-${(++caseCount).toString(16).padStart(8, '0')}` })]);
    return run(['--once', ...extra]);
  };
  const ready = () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
  };
  const transcript = (input) => setTranscript([
    assistant(input), assistant(800_000, { model: '<synthetic>' }), assistant(900_000, { sidechain: true }),
    { type: 'user', message: { content: 'x'.repeat(40_000) } },
  ]);

  it('adds a CONTEXT line, last, when the context is above the threshold: input + cache read + cache written, nothing else', () => {
    ready();
    transcript(199_651); // 199651 + 300 + 50 = 200001
    const r = batch();
    assert.equal(r.out, `${MERGED_LINE}\nCONTEXT 200.001k (threshold 200k)\n`);
    assert.equal(r.err, '');
  });
  it('"above" is strict: exactly the threshold adds nothing', () => {
    ready();
    transcript(199_650); // 200000
    assert.equal(batch().out, `${MERGED_LINE}\n`);
  });
  it('--threshold moves the line', () => {
    ready();
    transcript(199_651);
    assert.equal(batch(['--threshold', '200001']).out, `${MERGED_LINE}\n`);
    assert.equal(batch(['--threshold', '201000']).out, `${MERGED_LINE}\n`);
    assert.equal(batch(['--threshold', '150000']).out, `${MERGED_LINE}\nCONTEXT 200.001k (threshold 150k)\n`);
    assert.equal(batch(['--threshold', '0']).out, `${MERGED_LINE}\nCONTEXT 200.001k (threshold 0k)\n`);
  });
  it('writes the numbers without a locale: a dot, no grouping, 3 decimals at most, none when whole', () => {
    ready();
    setTranscript([assistant(249_650)]);
    assert.equal(batch().out, `${MERGED_LINE}\nCONTEXT 250k (threshold 200k)\n`);
    setTranscript([assistant(1_234_217)]);
    assert.equal(batch().out, `${MERGED_LINE}\nCONTEXT 1234.567k (threshold 200k)\n`);
    assert.equal(batch(['--threshold', '1500']).out, `${MERGED_LINE}\nCONTEXT 1234.567k (threshold 1.5k)\n`);
  });
  it('the call that counts is the last one of the main conversation, whatever comes after it', () => {
    ready();
    setTranscript([assistant(500_000), assistant(100_000), assistant(900_000, { sidechain: true }), assistant(800_000, { model: '<synthetic>' }), { type: 'user', message: { content: 'ok' } }]);
    assert.equal(batch().out, `${MERGED_LINE}\n`, '100350 is under the threshold');
  });
  it('without a batch there is no line, whatever the context', () => {
    ready();
    transcript(500_000);
    assert.equal(run(['--once']).out, '');
  });
  it('without a readable transcript the batch is printed without the line, with a warning', () => {
    ready();
    const r = batch();
    assert.equal(r.out, `${MERGED_LINE}\n`);
    assert.match(r.err, /^warning: .*transcript/m);
  });
  it('a session id that is not a plain id is never followed to a file', () => {
    appendTo(paths().registry, [orchestrator({ sessionId: '../../escape' })]);
    arm();
    setTranscript([assistant(1_000)]);
    writeFileSync(join(home, '.claude', 'escape.jsonl'), toText([assistant(900_000)]));
    const r = batch();
    assert.equal(r.out, `${MERGED_LINE}\n`);
    assert.match(r.err, /^warning: /m);
  });
  it('the line follows the session of the LAST orchestrator event', () => {
    appendTo(paths().registry, [orchestrator({ sessionId: 'dead0000-0000-4000-8000-000000000000' }), orchestrator()]);
    arm();
    transcript(199_651);
    assert.equal(batch().out, `${MERGED_LINE}\nCONTEXT 200.001k (threshold 200k)\n`);
  });
});

describe('the window and the batches', () => {
  const nonEmpty = (text) => text.split('\n').filter(Boolean);
  function start(args, env = { MAGCC_MONITOR_TEST_POLL_MS: '40' }) {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: environment(env), cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'] });
    const seen = { out: '', err: '' };
    child.stdout.on('data', (chunk) => { seen.out += chunk; });
    child.stderr.on('data', (chunk) => { seen.err += chunk; });
    const exited = new Promise((resolve) => child.on('close', resolve));
    return { child, seen, exited };
  }
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  it('without --once it waits for the first line, prints the batch, and ends', async () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    const m = start(['--window', '0']);
    await pause(300);
    assert.equal(m.child.exitCode, null, 'still waiting');
    assert.equal(m.seen.out, '');
    appendTo(paths().journal, [verdict()]);
    const code = await Promise.race([m.exited, pause(10_000).then(() => 'timeout')]);
    if (code === 'timeout') m.child.kill('SIGKILL');
    assert.equal(code, 0, m.seen.err);
    assert.equal(m.seen.out, `${MERGED_LINE}\n`);
  });
  it('the window groups what comes together: the batch leaves the window after its first line', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    appendTo(paths().journal, [verdict({ id: 'w-00000001', change: 7 })]);
    // The harness adds the second verdict after the first pass reads the journal.
    writeFileSync(join(stateDir, 'next-verdict.json'), JSON.stringify({
      journal: paths().journal,
      line: toText([verdict({ id: 'w-00000002', change: 8 })]),
    }));
    // Each completed harness call advances the child clock by 2 s, independent of CPU scheduling.
    const calls = join(harnessDir, 'calls.log');
    const armedCalls = linesOf(calls).length;
    const clock = `
      import { readFileSync } from 'node:fs';
      Date['now'] = () => {
        const polls = readFileSync(${JSON.stringify(calls)}, 'utf8').trimEnd().split('\\n').length - ${armedCalls};
        return Date.parse('2026-01-01T00:00:00Z') + polls * 2_000;
      };
    `;
    const r = run(['--window', '4'], {
      env: { MAGCC_MONITOR_TEST_POLL_MS: '40' },
      nodeArgs: [`--import=data:text/javascript,${encodeURIComponent(clock)}`],
    });
    assert.equal(r.code, 0, r.error ?? r.err);
    assert.equal(r.out, `${MERGED_LINE}\nWATCHER team/tool !8 merged ${MERGE.slice(0, 8)} ${MR_URL}\n`);
    const [batch] = objectsOf(paths().batches);
    assert.equal(batch['ts'], '2026-01-01T00:00:04.000Z', 'the second verdict does not extend the first deadline');
    appendTo(paths().journal, [verdict({ id: 'w-00000003', change: 9 })]);
    assert.equal(run(['--once']).out, `WATCHER team/tool !9 merged ${MERGE.slice(0, 8)} ${MR_URL}\n`, 'what came after the batch is for the next one');
  });
  it('the default window is long: after 3 s nothing has been printed and it is still running', async () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    const m = start([]);
    await pause(300);
    appendTo(paths().journal, [verdict()]);
    await pause(2_700);
    assert.equal(m.child.exitCode, null);
    assert.equal(m.seen.out, '');
    m.child.kill('SIGKILL');
    await m.exited;
  });
  it('while a batch is forming the saved cursor stays where it was: a monitor that is stopped there is replayed by the next one', async () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    const armed = readFileSync(paths().cursor, 'utf8');
    const m = start(['--window', '30']);
    await pause(300);
    appendTo(paths().journal, [verdict()]);
    await pause(800); // many passes of 40 ms: the line is read and the batch is waiting for its window
    assert.equal(m.child.exitCode, null, 'the window is open');
    assert.equal(m.seen.out, '');
    assert.equal(readFileSync(paths().cursor, 'utf8'), armed, 'the cursor was not moved by the line that waits');
    m.child.kill('SIGKILL');
    await m.exited;
    assert.equal(run(['--once']).out, `${MERGED_LINE}\n`, 'the next monitor replays it');
  });
  it('--once ignores the window', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    appendTo(paths().journal, [verdict()]);
    const started = monotonicMs();
    const r = run(['--once', '--window', '120']);
    assert.equal(r.out, `${MERGED_LINE}\n`);
    assert.ok(monotonicMs() - started < 10_000);
  });
  it('a printed batch is one line appended to batches.jsonl, 0600, with what was kept and what was left out', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    appendTo(paths().journal, [verdict({ id: 'w-00000001' }), verdict({ id: 'w-00000002', subscriber: 'SOMEONE-ELSE' })]);
    assert.equal(run(['--once']).out, `${MERGED_LINE}\n`);
    const [batch, ...others] = objectsOf(paths().batches);
    assert.deepEqual(others, []);
    assert.match(batch['ts'], ISO);
    assert.equal(batch['emitted'], true);
    const total = (counts) => Object.values(counts).reduce((sum, n) => sum + n, 0);
    assert.equal(total(batch['retained']), 1);
    assert.equal(total(batch['dropped']), 1);
    assert.equal(mode(paths().batches), 0o600);
  });
  it('batches.jsonl only grows: a link is followed, the old lines stay, and a pass that prints nothing adds nothing', () => {
    appendTo(paths().registry, [orchestrator()]);
    const external = join(tmp, 'cases', `batches-${caseCount}.jsonl`);
    writeFileSync(external, '{"old":true}\n');
    arm();
    symlinkSync(external, paths().batches);
    appendTo(paths().journal, [verdict({ id: 'w-00000001' })]);
    assert.equal(run(['--once']).out, `${MERGED_LINE}\n`);
    assert.equal(lstatSync(paths().batches).isSymbolicLink(), true);
    const lines = nonEmpty(readFileSync(external, 'utf8'));
    assert.equal(lines.length, 2);
    assert.equal(lines[0], '{"old":true}');
    assert.equal(JSON.parse(lines[1])['emitted'], true);
    assert.equal(run(['--once']).out, '');
    assert.equal(nonEmpty(readFileSync(external, 'utf8')).length, 2);
  });
  it('a pass that only left things out is not a printed batch', () => {
    appendTo(paths().registry, [orchestrator()]);
    arm();
    appendTo(paths().journal, [verdict({ subscriber: 'SOMEONE-ELSE' })]);
    assert.equal(run(['--once']).out, '');
    for (const batch of objectsOf(paths().batches)) assert.equal(batch['emitted'], false);
  });
  it('--window accepts 0 and 120, refuses the rest', () => {
    for (const ok of ['0', '120', '45']) assert.equal(run(['--once', '--window', ok]).code, 0, ok);
    for (const bad of ['-1', '121', 'abc', '', '1e3']) {
      const r = run(['--once', '--window', bad]);
      assert.equal(r.code, 2, JSON.stringify(bad));
      assert.equal(r.out, '');
      assert.match(r.err, /^monitor: /);
    }
  });
  it('refuses a bad usage with exit 2, a message, and nothing written', () => {
    rmSync(stateDir, { recursive: true, force: true });
    const bad = [
      ['--threshold', 'abc'], ['--threshold', '-5'], ['--threshold', '1.5'], ['--threshold', ''], ['--threshold'],
      ['--harness', 'opencode'], ['--harness', ''], ['--nope'], ['extra'], ['--window'],
    ];
    for (const args of bad) {
      const r = run(['--once', ...args]);
      assert.equal(r.code, 2, JSON.stringify(args));
      assert.equal(r.out, '', JSON.stringify(args));
      assert.match(r.err, /^monitor: /, JSON.stringify(args));
    }
    assert.equal(existsSync(paths().cursor), false);
    assert.deepEqual(harnessCalls(), []);
  });
});
