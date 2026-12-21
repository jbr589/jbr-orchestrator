// Judges of the command line of the thread: scripts/thread.mjs
//
//   thread say <S..> [<S..>...] --file F [--json]    a MESSAGE (writer: model) to 1 to 8 distinct, open sessions
//   thread signal BLOCKED|ERROR [--file F] [--json]  a state line of the model (writer: model)
//   thread read [--me] [--owned] [--kind K]... [--from S..] [--to S..] [--mr project!n] [--since ISO] [--limit n] [--json]
//   thread wait [--me] [--owned] [--kind K]... [--timeout s] [--json]
//   thread whoami [--json]
//
// Who is writing is never typed. The sender is found from the registry journal (journal.jsonl of MAGCC_SESSIONS_DIR):
//   Claude    CLAUDE_CODE_SESSION_ID, matched to the `sessionId` of a `launched` line
//   OpenCode  the real top folder of the git worktree of the current folder, matched to the `worktree` of exactly one open session
//   S0        the role of the orchestrator: a caller whose session id is on ANY `orchestrator` line of the journal (the lineage)
// A `launched` line carries the number of the session (`sessionNumber`) and, for OpenCode, `harness: 'opencode'` (absent = claude).
// Identity is not authentication: it only tells honest sessions apart.
//
// Exit codes: 0 done, 1 refused (stderr: `REFUSED <code>: <message>`; with --json, stdout: {"error":"<code>","message":...}), 2 usage.
// `wait`: 0 a batch was delivered, 1 the delay expired, 2 the thread cannot be read, 3 identity refused, 4 usage, 5 a wait is already armed.
// A refusal writes nothing. `say` to a Claude session without an armed wait still writes, exits 0 and prints
// `NOT-WAITING: S<n> ...` on stderr.
//
// Every test works in its own throw-away folders (state, registry, home). The state of the machine is never touched.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  SID, castJournal, launchedLine, makeWorktree, orchestratorLine, readThreadLines, runThread, scratch, spawnScript, textFile,
  threadDir, threadFile, threadRecord, until, writeJournal, writePresence, writeThreadFile,
} from './fixtures/messaging/kit.mjs';

const as = (sid) => ({ env: { CLAUDE_CODE_SESSION_ID: sid } });
const asS1 = as(SID.s1);
const asS2 = as(SID.s2);
const asOrch = as(SID.orch);
const refused = (r, code, exit = 1) => {
  assert.equal(r.code, exit, `exit code (stderr: ${r.err})`);
  assert.match(r.err, new RegExp(`^REFUSED ${code}: `, 'm'));
};
const cast = (t) => {
  const ctx = scratch(t, 'thread');
  castJournal(ctx);
  return ctx;
};

describe('thread: say', () => {
  it('writes a MESSAGE from the resolved sender, prints its id, and warns on stderr when a Claude recipient has no armed wait', async (t) => {
    const ctx = cast(t);
    const r = runThread(ctx, ['say', 'S2', '--file', textFile(ctx, 'm.txt', 'are you there')], asS1);
    assert.equal(r.code, 0, r.err);
    const [line, ...others] = readThreadLines(ctx);
    assert.equal(others.length, 0);
    assert.equal(r.out.trim(), line.id);
    assert.match(line.id, /^f-[0-9a-f]{16}$/);
    assert.deepEqual(
      { schema: line.schema, from: line.from, session_id: line.session_id, harness: line.harness, writer: line.writer, kind: line.kind, to: line.to, body: line.body, mr: line.mr, ci: line.ci },
      { schema: 1, from: 'S1', session_id: SID.s1, harness: 'claude', writer: 'model', kind: 'MESSAGE', to: ['S2'], body: 'are you there', mr: null, ci: null },
    );
    assert.ok(Math.abs(Date.parse(line.ts) - Date.now()) < 120_000);
    assert.match(r.err, /^NOT-WAITING: S2 /m);
  });

  it('says nothing about waiting when the recipient has an armed wait (a live presence of that very session), and --json tells it', async (t) => {
    const ctx = cast(t);
    writePresence(ctx, 'S2', SID.s2);
    const r = runThread(ctx, ['say', 'S2', 'S0', 'S3', '--file', textFile(ctx, 'm.txt', 'hello all'), '--json'], asS1);
    assert.equal(r.code, 0, r.err);
    assert.ok(!/NOT-WAITING/.test(r.err), r.err);
    const answer = JSON.parse(r.out);
    assert.match(answer.id, /^f-[0-9a-f]{16}$/);
    assert.deepEqual(answer.recipients, [
      { address: 'S2', harness: 'claude', waiting: true },
      { address: 'S0', harness: 'claude', waiting: null },
      { address: 'S3', harness: 'opencode', waiting: null },
    ]);
    assert.deepEqual(readThreadLines(ctx)[0].to, ['S2', 'S0', 'S3']);
  });

  it('does not take a presence of another session or of a dead process for an armed wait', async (t) => {
    const ctx = cast(t);
    writePresence(ctx, 'S2', SID.stranger);
    const r = runThread(ctx, ['say', 'S2', '--file', textFile(ctx, 'm.txt', 'ping')], asS1);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /^NOT-WAITING: S2 /m, 'the presence belongs to another session id');
  });

  it('refuses, and writes nothing, a closed recipient, an unknown one, oneself, a duplicate, nine recipients, an empty body and a body over 2000 bytes', async (t) => {
    const ctx = cast(t);
    const ask = (recipients, body) => runThread(ctx, ['say', ...recipients, '--file', textFile(ctx, 'm.txt', body)], asS1);
    refused(ask(['S4'], 'x'), 'recipient-closed');
    refused(ask(['S9'], 'x'), 'recipient-unknown');
    refused(ask(['S1'], 'x'), 'recipient-self');
    refused(ask(['S2', 'S2'], 'x'), 'recipient-invalid');
    refused(ask(['S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10'], 'x'), 'too-many-recipients');
    refused(ask(['S2'], ''), 'message-format');
    refused(ask(['S2'], 'a'.repeat(2001)), 'message-too-long');
    const json = runThread(ctx, ['say', 'S4', '--file', textFile(ctx, 'm.txt', 'x'), '--json'], asS1);
    assert.equal(json.code, 1);
    assert.equal(JSON.parse(json.out).error, 'recipient-closed');
    assert.equal(existsSync(threadFile(ctx)), false, 'nothing was written by any refusal');
  });

  it('refuses S0 as a sender: the orchestrator answers with the reply verb, not with say or signal', async (t) => {
    const ctx = cast(t);
    refused(runThread(ctx, ['say', 'S1', '--file', textFile(ctx, 'm.txt', 'x')], asOrch), 'orchestrator-not-allowed');
    refused(runThread(ctx, ['signal', 'BLOCKED'], asOrch), 'orchestrator-not-allowed');
    assert.equal(existsSync(threadFile(ctx)), false);
  });
});

describe('thread: signal', () => {
  it('writes BLOCKED or ERROR with writer model and an optional body, and refuses any other kind', async (t) => {
    const ctx = cast(t);
    const ok = runThread(ctx, ['signal', 'BLOCKED', '--file', textFile(ctx, 'why.txt', 'the plan file is missing')], asS1);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(runThread(ctx, ['signal', 'ERROR'], asS1).code, 0);
    const [blocked, error] = readThreadLines(ctx);
    assert.deepEqual([blocked.kind, blocked.writer, blocked.from, blocked.to, blocked.body], ['BLOCKED', 'model', 'S1', null, 'the plan file is missing']);
    assert.deepEqual([error.kind, error.writer, error.body], ['ERROR', 'model', null]);
    refused(runThread(ctx, ['signal', 'MESSAGE'], asS1), 'kind-not-allowed');
    refused(runThread(ctx, ['signal', 'DONE'], asS1), 'kind-not-allowed');
    refused(runThread(ctx, ['signal', 'CI_GREEN'], asS1), 'kind-not-allowed');
    refused(runThread(ctx, ['signal', 'NOPE'], asS1), 'kind-unknown');
    assert.equal(readThreadLines(ctx).length, 2, 'the refusals wrote nothing');
  });
});

describe('thread: who is writing', () => {
  it('never takes the sender from an option: --from, --de and --name are a usage error (2, and 4 for wait) on every command, and nothing is written', async (t) => {
    const ctx = cast(t);
    const file = textFile(ctx, 'm.txt', 'x');
    for (const flag of [['--from', 'S3'], ['--de', 'S3'], ['--name', 'THREE']]) {
      assert.equal(runThread(ctx, ['say', 'S2', '--file', file, ...flag], asS1).code, 2, `say ${flag}`);
      assert.equal(runThread(ctx, ['signal', 'ERROR', ...flag], asS1).code, 2, `signal ${flag}`);
      assert.equal(runThread(ctx, ['whoami', ...flag], asS1).code, 2, `whoami ${flag}`);
      assert.equal(runThread(ctx, ['wait', '--timeout', '1', ...flag], asS1).code, 4, `wait ${flag}`);
    }
    assert.equal(existsSync(threadFile(ctx)), false);
    assert.equal(existsSync(join(threadDir(ctx), 'presence', 'S1.json')), false, 'no presence was left behind');
  });

  it('refuses a caller that no session of the journal matches: sender-unresolved (exit 3 for wait)', async (t) => {
    const ctx = cast(t);
    refused(runThread(ctx, ['whoami'], as(SID.stranger)), 'sender-unresolved');
    refused(runThread(ctx, ['whoami']), 'sender-unresolved');
    refused(runThread(ctx, ['say', 'S2', '--file', textFile(ctx, 'm.txt', 'x')], as(SID.stranger)), 'sender-unresolved');
    refused(runThread(ctx, ['wait', '--timeout', '1'], as(SID.stranger)), 'sender-unresolved', 3);
    assert.equal(existsSync(threadFile(ctx)), false);
  });

  it('refuses a session that has no number (launched before numbers existed): sender-unnumbered (exit 3 for wait)', async (t) => {
    const ctx = scratch(t, 'thread');
    writeJournal(ctx, [orchestratorLine(), launchedLine('OLD', SID.s5, null), launchedLine('TWO', SID.s2, 2)]);
    refused(runThread(ctx, ['whoami'], as(SID.s5)), 'sender-unnumbered');
    refused(runThread(ctx, ['say', 'S2', '--file', textFile(ctx, 'm.txt', 'x')], as(SID.s5)), 'sender-unnumbered');
    refused(runThread(ctx, ['wait', '--timeout', '1'], as(SID.s5)), 'sender-unnumbered', 3);
  });

  it('finds an OpenCode session by the git worktree of the current folder, and refuses two open sessions in the same worktree: sender-ambiguous', async (t) => {
    const ctx = scratch(t, 'thread');
    const { wt } = makeWorktree(ctx, 'oc');
    const other = makeWorktree(ctx, 'other');
    writeJournal(ctx, [
      orchestratorLine(),
      launchedLine('OCA', SID.s3, 3, { harness: 'opencode', worktree: wt }),
      launchedLine('OTHER', SID.s2, 2, { harness: 'opencode', worktree: other.wt }),
    ]);
    const found = runThread(ctx, ['whoami', '--json'], { cwd: wt });
    assert.equal(found.code, 0, found.err);
    assert.deepEqual(JSON.parse(found.out), { address: 'S3', number: 3, name: 'OCA', session_id: SID.s3, harness: 'opencode', role: 'session' });
    mkdirSync(join(wt, 'sub'), { recursive: true });
    assert.equal(runThread(ctx, ['whoami'], { cwd: join(wt, 'sub') }).out.split(' ')[0], 'S3', 'any folder inside the worktree');
    writeJournal(ctx, [orchestratorLine(), launchedLine('OCA', SID.s3, 3, { harness: 'opencode', worktree: wt }), launchedLine('OCB', SID.s5, 5, { harness: 'opencode', worktree: wt })]);
    refused(runThread(ctx, ['whoami'], { cwd: wt }), 'sender-ambiguous');
    refused(runThread(ctx, ['say', 'S5', '--file', textFile(ctx, 'm.txt', 'x')], { cwd: wt }), 'sender-ambiguous');
  });

  it('tells who it is: S1 by its session id, and S0 for every session of the lineage of the orchestrator (an older one too)', async (t) => {
    const ctx = scratch(t, 'thread');
    writeJournal(ctx, [
      orchestratorLine({ name: 'ORCH-OLD', sessionId: SID.oldOrch, ref: SID.oldOrch.slice(0, 8) }), launchedLine('ONE', SID.s1, 1),
      orchestratorLine(),
    ]);
    const one = runThread(ctx, ['whoami'], asS1);
    assert.equal(one.code, 0, one.err);
    assert.equal(one.out.trim(), `S1 ONE claude ${SID.s1}`);
    const orch = JSON.parse(runThread(ctx, ['whoami', '--json'], asOrch).out);
    assert.deepEqual(orch, { address: 'S0', number: 0, name: 'ORCH-MAIN', session_id: SID.orch, harness: 'claude', role: 'orchestrator' });
    const old = JSON.parse(runThread(ctx, ['whoami', '--json'], as(SID.oldOrch)).out);
    assert.deepEqual([old.address, old.role, old.session_id], ['S0', 'orchestrator', SID.oldOrch], 'an older orchestrator keeps the role, and signs with its own session id');
  });
});

describe('thread: read', () => {
  const sample = () => [
    threadRecord({ id: 'f-0000000000000001', from: 'S1', session_id: SID.s1, to: ['S2'], body: 'one\ntwo' }),
    threadRecord({ id: 'f-0000000000000002', from: 'S2', session_id: SID.s2, to: ['S1'], body: 'back' }),
    threadRecord({ id: 'f-0000000000000003', from: 'S1', session_id: SID.s1, kind: 'BLOCKED', to: null, body: null }),
  ];

  it('prints the lines as THREAD <id> <kind> <from> (<name>) -> <to> <change> <sha> <ts>, the body indented by 4 spaces, and moves no cursor', async (t) => {
    const ctx = cast(t);
    writeThreadFile(ctx, sample());
    const r = runThread(ctx, ['read', '--kind', 'MESSAGE', '--limit', '5'], asS1);
    assert.equal(r.code, 0, r.err);
    const out = r.out.split('\n');
    assert.match(out[0], /^THREAD f-0000000000000001 MESSAGE S1 \(ONE\) -> S2 - - \S+$/);
    assert.deepEqual(out.slice(1, 3), ['    one', '    two']);
    assert.match(out[3], /^THREAD f-0000000000000002 MESSAGE S2 \(TWO\) -> S1 - - /);
    assert.equal(existsSync(join(threadDir(ctx), 'cursors')), false, 'read leaves the cursors alone');
  });

  it('gives the last matching lines (the oldest first) with --limit, and one stored JSON record per line with --json', async (t) => {
    const ctx = cast(t);
    const records = sample();
    writeThreadFile(ctx, records);
    const r = runThread(ctx, ['read', '--limit', '2', '--json'], asS1);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.out.trim().split('\n').map((line) => JSON.parse(line)), records.slice(1));
    assert.equal(runThread(ctx, ['read', '--limit', '0'], asS1).code, 2);
    assert.equal(runThread(ctx, ['read', '--limit', '1001'], asS1).code, 2);
    const me = runThread(ctx, ['read', '--me', '--json'], asS1);
    assert.deepEqual(me.out.trim().split('\n').map((line) => JSON.parse(line).id), ['f-0000000000000002'], '--me: the messages addressed to the caller');
    refused(runThread(ctx, ['read', '--me'], as(SID.stranger)), 'sender-unresolved');
  });

  it('skips a line outside the vocabulary with a WARN on stderr and prints the others', async (t) => {
    const ctx = cast(t);
    mkdirSync(threadDir(ctx), { recursive: true });
    writeFileSync(threadFile(ctx), [JSON.stringify(sample()[0]), JSON.stringify({ ...sample()[1], kind: 'SHOUT' }), JSON.stringify(sample()[2])].join('\n') + '\n');
    const r = runThread(ctx, ['read', '--json'], asS1);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.out.trim().split('\n').map((line) => JSON.parse(line).id), ['f-0000000000000001', 'f-0000000000000003']);
    assert.match(r.err, /^WARN thread: /m);
  });
});

describe('thread: wait', () => {
  it('delivers the lines already waiting for the caller, saves the cursor, and does not deliver them twice; the presence is gone at the end', async (t) => {
    const ctx = cast(t);
    writeThreadFile(ctx, [threadRecord({ id: 'f-0000000000000009', from: 'S1', to: ['S2'], body: 'for you' }), threadRecord({ id: 'f-000000000000000a', from: 'S1', to: ['S3'], body: 'not you' })]);
    const first = runThread(ctx, ['wait', '--timeout', '5'], asS2);
    assert.equal(first.code, 0, first.err);
    assert.match(first.out, /^THREAD f-0000000000000009 MESSAGE S1 \(ONE\) -> S2 /);
    assert.ok(!first.out.includes('f-000000000000000a'));
    assert.ok(existsSync(join(threadDir(ctx), 'cursors', 'S2.json')), 'the cursor was saved');
    assert.equal(existsSync(join(threadDir(ctx), 'presence', 'S2.json')), false, 'the presence is gone');
    const second = runThread(ctx, ['wait', '--timeout', '1'], asS2);
    assert.equal(second.code, 1, 'nothing new: the delay expires');
    assert.equal(second.out, '');
  });

  it('keeps waiting, then wakes up on a message that is written later, and prints JSON Lines with --json', async (t) => {
    const ctx = cast(t);
    const waiter = spawnScript(ctx, 'scripts/thread.mjs', ['wait', '--timeout', '20', '--json'], asS2);
    assert.ok(await until(() => existsSync(join(threadDir(ctx), 'presence', 'S2.json'))), 'the wait is armed');
    assert.equal(runThread(ctx, ['say', 'S2', '--file', textFile(ctx, 'm.txt', 'wake up')], asS1).code, 0);
    const done = await waiter.done;
    assert.equal(done.code, 0, done.err);
    const line = JSON.parse(done.out.trim());
    assert.deepEqual([line.kind, line.from, line.to, line.body], ['MESSAGE', 'S1', ['S2'], 'wake up']);
    assert.equal(existsSync(join(threadDir(ctx), 'presence', 'S2.json')), false);
  });

  it('wakes up on the lines of the watcher under the caller name with --owned, and on nothing else', async (t) => {
    const ctx = cast(t);
    writeThreadFile(ctx, [
      threadRecord({ id: 'f-00000000000000b1', from: 'S2', kind: 'CI_GREEN', writer: 'watcher', to: null, body: null, mr: { project: 'team/tool', number: 7 }, sha: 'a'.repeat(40) }),
      threadRecord({ id: 'f-00000000000000b2', from: 'S1', kind: 'CI_RED', writer: 'watcher', to: null, body: null, mr: { project: 'team/tool', number: 8 }, sha: 'b'.repeat(40) }),
    ]);
    const r = runThread(ctx, ['wait', '--owned', '--timeout', '5', '--json'], asS1);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.out.trim().split('\n').map((l) => JSON.parse(l).id), ['f-00000000000000b2']);
  });

  it('exits 4 on a usage error (a delay outside 1 to 86400, an unknown kind, an argument), writing no presence', async (t) => {
    const ctx = cast(t);
    for (const args of [['--timeout', '0'], ['--timeout', '86401'], ['--timeout', 'soon'], ['--kind', 'NOPE'], ['S2']]) {
      assert.equal(runThread(ctx, ['wait', ...args], asS1).code, 4, args.join(' '));
    }
    assert.equal(existsSync(join(threadDir(ctx), 'presence', 'S1.json')), false);
  });

  it('exits 5 (already-waiting) for a second wait of the same address while one is armed, and removes its presence when it is stopped', async (t) => {
    const ctx = cast(t);
    const first = spawnScript(ctx, 'scripts/thread.mjs', ['wait', '--timeout', '30'], asS2);
    const presence = join(threadDir(ctx), 'presence', 'S2.json');
    assert.ok(await until(() => existsSync(presence)), 'the first wait is armed');
    const second = runThread(ctx, ['wait', '--timeout', '2'], asS2);
    refused(second, 'already-waiting', 5);
    assert.ok(existsSync(presence), 'the second wait did not remove the presence of the first');
    first.child.kill('SIGTERM');
    await first.done;
    assert.equal(existsSync(presence), false, 'a stopped wait leaves no presence');
  });

  it('exits 2 when the thread cannot be read', async (t) => {
    const ctx = cast(t);
    mkdirSync(threadFile(ctx), { recursive: true });
    const r = runThread(ctx, ['wait', '--timeout', '2'], asS2);
    assert.equal(r.code, 2, r.err);
    assert.notEqual(r.err, '');
    assert.equal(existsSync(join(threadDir(ctx), 'presence', 'S2.json')), false);
  });
});
