// Judges of the numbers of the sessions: `sessions.mjs launch --confirm` and the identity that follows from it.
//
// Every session launched by the tool gets a number, `S<n>`, which is the address of the session in the thread. Contract fixed here:
//   the number   `launch --confirm` appends a `launched` line of the registry journal that carries `sessionNumber` (an integer, 1 or
//                more); n = max(largest sessionNumber of the journal, the high mark) + 1; a number is never given twice
//   the lock     the number is taken under an exclusive lock, <state>/sessions/number.lock, so that two launches at the same moment
//                never get the same number
//   the mark     <state>/sessions/number.high = { schema: 1, high: n, ts }: it covers a journal that was truncated or moved; it lives
//                under the STATE folder: the registry folder only ever holds journal.jsonl and the files of the hooks
//   the launcher `launched` carries `launcherSessionId` (the session id of the session that ran the command, from
//                CLAUDE_CODE_SESSION_ID) when the command runs inside a session, and has no such key otherwise
//   a launch whose session id is not known (the harness is slow to list the new session) has no `sessionId`: the thread then finds the
//                sender through the hook entry <sessionId>.json of the registry folder, which names the session; with no such entry the
//                sender is refused with `sender-unresolved`, and the message names the command that repairs it (`sessions.mjs ...`)
//
// The harness is a fake binary (MAGCC_SESSIONS_HARNESS_BIN); the repository and its linked worktree are real and throw-away.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  SID, installFakeHarness, launchArgs, launchedLine, makeWorktree, orchestratorLine, readJournal, runScript, runThread, scratch, spawnScript,
  writeJournal,
} from './fixtures/messaging/kit.mjs';

const setup = (t) => {
  const ctx = scratch(t, 'number');
  const harness = installFakeHarness(ctx);
  const { wt } = makeWorktree(ctx, 'w');
  writeJournal(ctx, [orchestratorLine()]);
  // The harness lists the new session at once (otherwise `launch` waits several seconds for it).
  harness.setAgents([{ id: '1234abcd', sessionId: SID.stranger, name: 'LISTED', cwd: wt, kind: 'background', state: 'working', pid: 41001 }]);
  return { ctx, harness, wt, env: harness.env };
};
const launch = (s, name, env = {}) => {
  const r = runScript(s.ctx, 'scripts/sessions.mjs', launchArgs(s.wt, name), { env: { ...s.env, ...env } });
  assert.equal(r.code, 0, `launch ${name}: ${r.err}`);
  return r;
};
const launchedLines = (ctx) => readJournal(ctx).filter((line) => line.event === 'launched');
const markFile = (ctx) => join(ctx.state, 'sessions', 'number.high');

describe('session numbers: launch --confirm', () => {
  it('gives sessionNumber 1 to the first launch of an empty registry and 2 to the next, on the launched line', async (t) => {
    const s = setup(t);
    launch(s, 'FIRST');
    launch(s, 'SECOND');
    const [first, second] = launchedLines(s.ctx);
    assert.deepEqual([first.name, first.sessionNumber], ['FIRST', 1]);
    assert.deepEqual([second.name, second.sessionNumber], ['SECOND', 2]);
    assert.equal(JSON.parse(readFileSync(markFile(s.ctx), 'utf8')).high, 2, 'the high mark follows');
  });

  it('gives distinct numbers to launches that run at the same moment: 8 launches, 8 numbers, 1 to 8, and 8 whole lines', async (t) => {
    const s = setup(t);
    const runs = Array.from({ length: 8 }, (_, i) => spawnScript(s.ctx, 'scripts/sessions.mjs', launchArgs(s.wt, `PAR-${i}`), { env: s.env }));
    const results = await Promise.all(runs.map((run) => run.done));
    for (const [i, r] of results.entries()) assert.equal(r.code, 0, `PAR-${i}: ${r.err}`);
    const numbers = launchedLines(s.ctx).map((line) => line.sessionNumber).sort((a, b) => a - b);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(existsSync(join(s.ctx.state, 'sessions', 'number.lock')), false, 'the lock is released');
  });

  it('never gives a number again: after the journal is cut back to the orchestrator line, the high mark still gives the next number', async (t) => {
    const s = setup(t);
    launch(s, 'A');
    launch(s, 'B');
    writeJournal(s.ctx, [orchestratorLine()]);
    launch(s, 'C');
    assert.equal(launchedLines(s.ctx)[0].sessionNumber, 3);
  });

  it('starts after the high mark when it is above every number of the journal, and after the journal when the journal is above the mark', async (t) => {
    const s = setup(t);
    mkdirSync(join(s.ctx.state, 'sessions'), { recursive: true, mode: 0o700 });
    writeFileSync(markFile(s.ctx), JSON.stringify({ schema: 1, high: 41, ts: new Date().toISOString() }));
    writeJournal(s.ctx, [orchestratorLine(), launchedLine('OLD', SID.s5, 7)]);
    launch(s, 'NEW');
    assert.equal(launchedLines(s.ctx).at(-1).sessionNumber, 42);
    writeFileSync(markFile(s.ctx), JSON.stringify({ schema: 1, high: 3, ts: new Date().toISOString() }));
    launch(s, 'NEWER');
    assert.equal(launchedLines(s.ctx).at(-1).sessionNumber, 43, 'the journal says 42: a lower mark does not take the number back');
  });

  it('adds no file to the registry folder: it holds journal.jsonl and nothing else after the launches (number files live under the state folder)', async (t) => {
    const s = setup(t);
    launch(s, 'ONLY');
    assert.deepEqual(readdirSync(s.ctx.registry).sort(), ['journal.jsonl']);
    assert.ok(existsSync(markFile(s.ctx)));
  });

  it('records the session id of the launcher when the command runs inside a session, and no launcher otherwise', async (t) => {
    const s = setup(t);
    launch(s, 'FROM-SESSION', { CLAUDE_CODE_SESSION_ID: SID.orch });
    launch(s, 'FROM-SHELL');
    const [inside, outside] = launchedLines(s.ctx);
    assert.equal(inside.launcherSessionId, SID.orch);
    assert.equal('launcherSessionId' in outside, false);
  });

  it('records the session id the harness lists for the new session, so that the session finds its own number from that id', async (t) => {
    const s = setup(t);
    s.harness.setAgents([{ id: '1234abcd', sessionId: SID.s5, name: 'LISTED', cwd: s.wt, kind: 'background', state: 'working', pid: 41001 }]);
    launch(s, 'KNOWN');
    const line = launchedLines(s.ctx)[0];
    assert.deepEqual([line.name, line.sessionId, line.sessionNumber], ['KNOWN', SID.s5, 1]);
    const who = runThread(s.ctx, ['whoami', '--json'], { env: { CLAUDE_CODE_SESSION_ID: SID.s5 } });
    assert.equal(who.code, 0, who.err);
    assert.deepEqual([JSON.parse(who.out).address, JSON.parse(who.out).name], ['S1', 'KNOWN']);
  });
});

describe('session numbers: a launch whose session id is unknown', () => {
  const lateJournal = (ctx) => writeJournal(ctx, [orchestratorLine(), launchedLine('LATE', SID.s5, 5, { sessionId: undefined })]);

  it('finds the sender by the hook entry <sessionId>.json that carries the name of the session', async (t) => {
    const ctx = scratch(t, 'number');
    lateJournal(ctx);
    writeFileSync(join(ctx.registry, `${SID.s5}.json`), JSON.stringify({ sessionId: SID.s5, name: 'LATE', pid: 4242, cwd: ctx.root, startedAt: new Date().toISOString(), status: 'open' }));
    const r = runThread(ctx, ['whoami'], { env: { CLAUDE_CODE_SESSION_ID: SID.s5 } });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), `S5 LATE claude ${SID.s5}`);
  });

  it('refuses sender-unresolved when no hook entry names the session, and the message names the command that repairs it', async (t) => {
    const ctx = scratch(t, 'number');
    lateJournal(ctx);
    const r = runThread(ctx, ['whoami'], { env: { CLAUDE_CODE_SESSION_ID: SID.s5 } });
    assert.equal(r.code, 1);
    assert.match(r.err, /^REFUSED sender-unresolved: .*sessions\.mjs \w+/m);
    const entryOfAnotherName = join(ctx.registry, `${SID.s5}.json`);
    writeFileSync(entryOfAnotherName, JSON.stringify({ sessionId: SID.s5, name: 'SOMEONE-ELSE', pid: 4242, cwd: ctx.root, startedAt: new Date().toISOString(), status: 'open' }));
    assert.equal(runThread(ctx, ['whoami'], { env: { CLAUDE_CODE_SESSION_ID: SID.s5 } }).code, 1, 'an entry with another name does not name this session');
  });
});
