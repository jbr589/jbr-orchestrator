// Judges of the message sources of the monitor: scripts/monitor.mjs
//
// Besides the verdicts of the forge watcher and the changes of the session list, the monitor now reads the thread and the questions
// and prints, one line for each, ONCE:
//   QUESTION <name> \u2014 <header>             a question without an answer, asked by a session that the tool launched, that is open, and
//                                              is not the orchestrator (<name> is the name of the session)
//   MESSAGE <from> (<name>) <id> \u2014 <text>   a MESSAGE of the thread whose recipients include S0
//   SIGNAL <kind> <from> (<name>) <id>          a BLOCKED or ERROR line of the thread written by the model (writer: model); a BLOCKED
//                                              written by a report (writer: command) is not a signal
//   DELIVERY-FAILED <address> <id>              a MESSAGE for an OpenCode session that could not be delivered after 30 minutes of retries
// Texts are shown on ONE line, without control characters.
//
// Delivery: for each MESSAGE addressed to an open OpenCode session, the monitor runs the delivery command at every pass
// (`sessions.mjs deliver --id <id> --json`; MAGCC_MONITOR_TEST_DELIVER replaces the program, which is then run as `<program> --id <id> --json`):
// exit 0 is done for good, a failure is tried again at the next pass; 30 minutes after the message (the clock is MAGCC_MONITOR_TEST_NOW
// when it is set) one DELIVERY-FAILED line is printed and the message is not tried again.
//
// Once: with no cursor the monitor replays the last 24 hours (nothing older), and every entry is printed once even when the cursor is
// lost and the replay happens again: what was printed is remembered in <state>/monitor/batches.jsonl.
//
// The monitor runs with --once --harness none: no program of the harness is called; the delivery program is a fake.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  SID, at, castJournal, readJsonLines, runScript, scratch, threadRecord, writeProgram, writeThreadFile,
} from './fixtures/messaging/kit.mjs';

const asked = (ctx, lines) => {
  mkdirSync(join(ctx.state, 'questions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(ctx.state, 'questions', 'asked.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};
const answered = (ctx, lines) => writeFileSync(join(ctx.state, 'questions', 'answered.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
const question = (sessionId, name, minutesAgo, header) => ({ ts: at(minutesAgo), session_id: sessionId, session_name: name, cwd: '/work', questions: [{ header, question: `${header}?` }] });

const monitor = (ctx, env = {}) => {
  const r = runScript(ctx, 'scripts/monitor.mjs', ['--once', '--harness', 'none'], { env });
  assert.equal(r.code, 0, `monitor: ${r.err}`);
  return r;
};
const lines = (r) => r.out.split('\n').filter(Boolean);
const restart = (ctx) => rmSync(join(ctx.state, 'monitor', 'cursor.json'), { force: true });
const cast = (t) => {
  const ctx = scratch(t, 'monitor');
  castJournal(ctx);
  return ctx;
};

describe('monitor: QUESTION', () => {
  it('prints one line for a question without an answer, once; not again on the next pass, and not again after the cursor is lost', (t) => {
    const ctx = cast(t);
    asked(ctx, [question(SID.s1, 'ONE', 10, 'Scope')]);
    assert.deepEqual(lines(monitor(ctx)), ['QUESTION ONE \u2014 Scope']);
    assert.deepEqual(lines(monitor(ctx)), []);
    restart(ctx);
    assert.deepEqual(lines(monitor(ctx)), [], 'the replay after a restart does not print it twice');
    asked(ctx, [question(SID.s1, 'ONE', 10, 'Scope'), question(SID.s2, 'TWO', 1, 'Target')]);
    assert.deepEqual(lines(monitor(ctx)), ['QUESTION TWO \u2014 Target'], 'only what is new');
  });

  it('leaves out an answered question, a closed session, the orchestrator, and a session that the tool did not launch', (t) => {
    const ctx = cast(t);
    asked(ctx, [
      question(SID.s1, 'ONE', 30, 'Answered'), question(SID.s4, 'FOUR', 20, 'Closed'), question(SID.orch, 'ORCH-MAIN', 15, 'Orchestrator'),
      question(SID.stranger, 'STRANGER', 12, 'Unknown'), question(SID.s2, 'TWO', 5, 'Pending'),
    ]);
    answered(ctx, [{ ts: at(25), session_id: SID.s1, session_name: 'ONE', cwd: '/work', questions: [{ header: 'Answered', question: 'Answered?', answers: ['A'], note: null }] }]);
    assert.deepEqual(lines(monitor(ctx)), ['QUESTION TWO \u2014 Pending']);
  });

  it('shows a header on one line, without control characters', (t) => {
    const ctx = cast(t);
    asked(ctx, [question(SID.s1, 'ONE', 3, 'Two\nlines\u001b[31m and\u0007 bells')]);
    const out = lines(monitor(ctx));
    assert.equal(out.length, 1);
    assert.match(out[0], /^QUESTION ONE \u2014 Two.*lines.* and.* bells$/);
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(out[0]));
  });
});

describe('monitor: MESSAGE and SIGNAL', () => {
  const message = (extra = {}) => threadRecord({ id: `f-${Math.random().toString(16).slice(2, 18).padEnd(16, '0')}`, from: 'S1', session_id: SID.s1, to: ['S0'], ts: at(5), ...extra });

  it('prints a MESSAGE addressed to S0 once, with its sender and its text, and none addressed to somebody else or older than 24 hours', (t) => {
    const ctx = cast(t);
    const mine = message({ id: 'f-00000000000000e1', body: 'need a decision on the branch' });
    writeThreadFile(ctx, [
      mine, message({ id: 'f-00000000000000e2', to: ['S2'], body: 'not for the orchestrator' }),
      message({ id: 'f-00000000000000e3', to: ['S2', 'S0'], body: 'and for both' }),
      message({ id: 'f-00000000000000e4', ts: at(60 * 25), body: 'too old' }),
    ]);
    const out = lines(monitor(ctx));
    assert.equal(out.length, 2, out.join('|'));
    assert.match(out[0], /^MESSAGE S1 \(ONE\) f-00000000000000e1 \u2014 need a decision on the branch$/);
    assert.match(out[1], /^MESSAGE S1 \(ONE\) f-00000000000000e3 \u2014 and for both$/);
    assert.deepEqual(lines(monitor(ctx)), []);
    restart(ctx);
    assert.deepEqual(lines(monitor(ctx)), [], 'not twice after a restart');
    writeThreadFile(ctx, [mine, message({ id: 'f-00000000000000e5', body: 'a new one' })]);
    assert.deepEqual(lines(monitor(ctx)), ['MESSAGE S1 (ONE) f-00000000000000e5 \u2014 a new one'], 'only what is new');
  });

  it('shows the text of a message on one line, without control characters', (t) => {
    const ctx = cast(t);
    writeThreadFile(ctx, [message({ id: 'f-00000000000000e6', body: 'first line\nsecond\u001b[2J line\u0007' })]);
    const out = lines(monitor(ctx));
    assert.equal(out.length, 1, out.join('|'));
    assert.match(out[0], /^MESSAGE S1 \(ONE\) f-00000000000000e6 \u2014 first line.*second.* line$/);
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(out[0]));
  });

  it('prints a SIGNAL for BLOCKED and ERROR written by the model, and nothing for a BLOCKED that a report wrote or for an ordinary state', (t) => {
    const ctx = cast(t);
    const state = (id, kind, writer) => threadRecord({ id, from: 'S1', session_id: SID.s1, kind, writer, to: null, body: null, ts: at(4) });
    writeThreadFile(ctx, [
      state('f-00000000000000f1', 'BLOCKED', 'model'), state('f-00000000000000f2', 'ERROR', 'model'), state('f-00000000000000f3', 'BLOCKED', 'command'),
      state('f-00000000000000f4', 'DONE', 'command'), state('f-00000000000000f5', 'IDLE', 'hook'),
    ]);
    const out = lines(monitor(ctx));
    assert.equal(out.length, 2, out.join('|'));
    assert.match(out[0], /^SIGNAL BLOCKED S1 \(ONE\) f-00000000000000f1\b/);
    assert.match(out[1], /^SIGNAL ERROR S1 \(ONE\) f-00000000000000f2\b/);
  });
});

describe('monitor: delivery to OpenCode sessions', () => {
  const T0 = '2026-12-19T10:00:00.000Z';
  const toThree = (id = 'f-00000000000000a1') => threadRecord({ id, ts: T0, from: 'S1', session_id: SID.s1, to: ['S3'], body: 'for the OpenCode session' });
  const fakeDeliver = (ctx, exit) => {
    const program = join(ctx.root, 'deliver-fake');
    writeProgram(program, `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(join(ctx.root, 'deliver.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ id: process.argv[3], results: [{ address: 'S3', delivered: ${exit === 0}, reason: ${exit === 0 ? 'undefined' : "'session-busy'"} }] }));
process.exit(${exit});
`);
    return program;
  };
  const calls = (ctx) => readJsonLines(join(ctx.root, 'deliver.log'));
  const at30 = (minutes) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();

  it('tries again at every pass for 30 minutes, then prints one DELIVERY-FAILED line and stops trying', (t) => {
    const ctx = cast(t);
    writeThreadFile(ctx, [toThree()]);
    const env = (minutes) => ({ MAGCC_MONITOR_TEST_DELIVER: fakeDeliver(ctx, 1), MAGCC_MONITOR_TEST_NOW: at30(minutes) });
    assert.deepEqual(lines(monitor(ctx, env(1))), []);
    assert.deepEqual(lines(monitor(ctx, env(10))), []);
    assert.deepEqual(calls(ctx), [['--id', 'f-00000000000000a1', '--json'], ['--id', 'f-00000000000000a1', '--json']], 'one try per pass');
    const failed = lines(monitor(ctx, env(31)));
    assert.equal(failed.length, 1, failed.join('|'));
    assert.match(failed[0], /^DELIVERY-FAILED S3 f-00000000000000a1\b/);
    const callsBefore = calls(ctx).length;
    assert.deepEqual(lines(monitor(ctx, env(45))), [], 'one line only');
    assert.equal(calls(ctx).length, callsBefore, 'no more tries after the line');
  });

  it('delivers once for good: a successful delivery is not run again at the next pass, and prints nothing', (t) => {
    const ctx = cast(t);
    writeThreadFile(ctx, [toThree()]);
    const env = (minutes) => ({ MAGCC_MONITOR_TEST_DELIVER: fakeDeliver(ctx, 0), MAGCC_MONITOR_TEST_NOW: at30(minutes) });
    assert.deepEqual(lines(monitor(ctx, env(1))), []);
    assert.deepEqual(lines(monitor(ctx, env(5))), []);
    assert.equal(calls(ctx).length, 1);
    assert.deepEqual(lines(monitor(ctx, env(40))), [], 'and never a DELIVERY-FAILED for a delivered message');
  });

  it('runs the delivery for a message to an open OpenCode session only: not for S0, a Claude session or a closed session', (t) => {
    const ctx = cast(t);
    writeThreadFile(ctx, [
      threadRecord({ id: 'f-00000000000000b1', ts: T0, from: 'S1', session_id: SID.s1, to: ['S2', 'S0'], body: 'claude and orchestrator' }),
      threadRecord({ id: 'f-00000000000000b2', ts: T0, from: 'S1', session_id: SID.s1, to: ['S4'], body: 'closed' }),
      threadRecord({ id: 'f-00000000000000b3', ts: T0, from: 'S1', session_id: SID.s1, to: ['S3'], body: 'opencode' }),
    ]);
    monitor(ctx, { MAGCC_MONITOR_TEST_DELIVER: fakeDeliver(ctx, 0), MAGCC_MONITOR_TEST_NOW: at30(2) });
    assert.deepEqual(calls(ctx), [['--id', 'f-00000000000000b3', '--json']]);
  });
});
