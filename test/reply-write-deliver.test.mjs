// Judges of the three verbs that carry a message to a session: `reply`, `write` and `deliver` of `sessions.mjs`.
//
//   reply   --name N --file F [--json]     the orchestrator answers a session (reserved to the lineage of the orchestrator)
//   write   --name N --file F [--wait] [--json]   hands a brief to an OpenCode session: one turn of that session
//   deliver --id f-<16 hex> [--json]       delivers a MESSAGE of the thread to each of its open, numbered OpenCode recipients
//
// Claude sessions are not woken by these verbs: they read the thread (`thread wait`). So, for a Claude recipient, `reply` writes a MESSAGE
// line `from: S0, writer: command` to the thread and, when the recipient has no armed wait, says `PENDING:` (the answer is there, nobody has read
// it yet); with an armed wait (a live presence of that very session) it says no `PENDING:`.
// An OpenCode recipient is reached by starting a turn of its session, through the adapter of the harness, under an exclusive lock:
//   turn      the adapter builds the command with `turnArgv({ sessionId, prompt })`; an adapter WITHOUT `turnArgv`, or no adapter at all,
//             gives the refusal `harness-not-supported`, and nothing is written, nothing is started
//   running   a turn that is still running makes the next one refuse with `session-busy`
//   state     starting a turn records `state: working` for the session in the journal
//   deliver   the prompt is `MESSAGE from <from> (<name>) \u2014 thread <id>:\n<body>` (then the instructions of the tool); the state of each
//             delivery is a line of <state>/thread/deliveries.jsonl: `attempted` before the start, `sent` after it, `failed` when the start
//             fails; a delivery already `sent` is not done again (exit 0, reason `already-delivered`); an `attempted` without an outcome is never
//             retried (`delivery-uncertain`); a `failed` one is retried
// Refusal codes: not-orchestrator, target-not-found (unknown, or closed), target-not-opencode, harness-not-supported, session-busy,
// message-not-found, not-a-message, delivery-uncertain, envoi-opencode (the turn could not start).
//
// The adapters are fakes (fixtures/messaging/adapters.mjs), handed to the tool by MAGCC_SESSIONS_TEST_ADAPTERS (honoured with
// MAGCC_SESSIONS_TEST=1 only): with `turnArgv`, without it, and one whose `turnArgv` points to a program that does not exist.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  SID, adapterEnv, castJournal, readDeliveries, readJournal, readThreadLines, runVerb, scratch, sleep, snapshotOf, textFile, threadDir,
  threadRecord, until, writePresence, writeThreadFile,
} from './fixtures/messaging/kit.mjs';

const asOrch = { CLAUDE_CODE_SESSION_ID: SID.orch };
const asS1 = { CLAUDE_CODE_SESSION_ID: SID.s1 };
const THREE = SID.s3;
const cast = (t) => {
  const ctx = scratch(t, 'rwd');
  castJournal(ctx);
  return ctx;
};
const refused = (r, code) => {
  assert.equal(r.code, 1, `exit code (stderr: ${r.err})`);
  assert.match(r.err, new RegExp(`^Refused \\(${code}\\): `, 'm'));
};
const stateEvents = (ctx, name) => readJournal(ctx).filter((line) => line.event === 'state' && line.name === name);

describe('reply: to a Claude session', () => {
  it('writes a MESSAGE from S0 to the thread and says PENDING when the recipient has no armed wait', async (t) => {
    const ctx = cast(t);
    const r = runVerb(ctx, ['reply', '--name', 'TWO', '--file', textFile(ctx, 'a.txt', 'use the second branch')], { env: asOrch });
    assert.equal(r.code, 0, r.err);
    const [line, ...others] = readThreadLines(ctx);
    assert.equal(others.length, 0);
    assert.deepEqual(
      { from: line.from, session_id: line.session_id, writer: line.writer, kind: line.kind, to: line.to, body: line.body },
      { from: 'S0', session_id: SID.orch, writer: 'command', kind: 'MESSAGE', to: ['S2'], body: 'use the second branch' },
    );
    assert.match(`${r.out}${r.err}`, /PENDING:/);
  });

  it('does not say PENDING when the wait of the recipient is armed, and --json tells the line and the recipient', async (t) => {
    const ctx = cast(t);
    writePresence(ctx, 'S2', SID.s2);
    const r = runVerb(ctx, ['reply', '--name', 'TWO', '--file', textFile(ctx, 'a.txt', 'go'), '--json'], { env: asOrch });
    assert.equal(r.code, 0, r.err);
    assert.ok(!/PENDING:/.test(`${r.out}${r.err}`));
    const answer = JSON.parse(r.out);
    assert.equal(answer.id, readThreadLines(ctx)[0].id);
    assert.equal(answer.to, 'S2');
  });

  it('is reserved to the lineage of the orchestrator: a session, or a caller nobody knows, is refused and nothing is written', async (t) => {
    const ctx = cast(t);
    const before = snapshotOf(ctx);
    const file = textFile(ctx, 'a.txt', 'x');
    refused(runVerb(ctx, ['reply', '--name', 'TWO', '--file', file], { env: asS1 }), 'not-orchestrator');
    refused(runVerb(ctx, ['reply', '--name', 'TWO', '--file', file], { env: {} }), 'not-orchestrator');
    refused(runVerb(ctx, ['reply', '--name', 'TWO', '--file', file], { env: { CLAUDE_CODE_SESSION_ID: SID.stranger } }), 'not-orchestrator');
    assert.deepEqual(snapshotOf(ctx), before);
  });

  it('refuses a name that matches no open session (unknown, or closed): target-not-found', async (t) => {
    const ctx = cast(t);
    const before = snapshotOf(ctx);
    refused(runVerb(ctx, ['reply', '--name', 'NOBODY', '--file', textFile(ctx, 'a.txt', 'x')], { env: asOrch }), 'target-not-found');
    refused(runVerb(ctx, ['reply', '--name', 'FOUR', '--file', textFile(ctx, 'a.txt', 'x')], { env: asOrch }), 'target-not-found');
    assert.deepEqual(snapshotOf(ctx), before);
  });
});

describe('reply and write: to an OpenCode session', () => {
  it('starts one turn of the session with the adapter, records the working state, and carries the text', async (t) => {
    const ctx = cast(t);
    const r = runVerb(ctx, ['reply', '--name', 'THREE', '--file', textFile(ctx, 'a.txt', 'please rebase first')], { env: { ...asOrch, ...adapterEnv(ctx) } });
    assert.equal(r.code, 0, r.err);
    assert.ok(await until(() => existsSync(join(ctx.root, 'turns.jsonl'))), 'the turn was started');
    const [turn] = readFileSync(join(ctx.root, 'turns.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(turn.sessionId, THREE);
    assert.ok(turn.prompt.includes('please rebase first'));
    assert.deepEqual(stateEvents(ctx, 'THREE').map((e) => e.state), ['working']);
  });

  it('refuses harness-not-supported when the adapter has no turnArgv, and invalid-turn when the real adapter of OpenCode cannot build the turn (reply and write), and writes and starts nothing', async (t) => {
    const ctx = cast(t);
    const before = snapshotOf(ctx);
    const file = textFile(ctx, 'a.txt', 'x');
    refused(runVerb(ctx, ['reply', '--name', 'THREE', '--file', file], { env: { ...asOrch, ...adapterEnv(ctx, 'without-turn') } }), 'harness-not-supported');
    refused(runVerb(ctx, ['write', '--name', 'THREE', '--file', file], { env: { ...asOrch, ...adapterEnv(ctx, 'without-turn') } }), 'harness-not-supported');
    // The real adapter of OpenCode (R2) has a `turnArgv`, which needs a session id `ses_<slug>` and a `provider/model`: the verbs
    // pass neither a model nor such an id here, so the turn is refused before anything is written or started.
    refused(runVerb(ctx, ['reply', '--name', 'THREE', '--file', file], { env: asOrch }), 'invalid-turn');
    refused(runVerb(ctx, ['write', '--name', 'THREE', '--file', file], { env: asOrch }), 'invalid-turn');
    assert.deepEqual(snapshotOf(ctx), before);
    assert.equal(existsSync(join(ctx.root, 'turns.jsonl')), false, 'no turn was started');
  });

  it('refuses session-busy while a turn is still running, and starts the next turn once it is over', async (t) => {
    const ctx = cast(t);
    const hold = join(ctx.root, 'release');
    const env = { ...asOrch, ...adapterEnv(ctx, 'with-turn', { FAKE_TURN_HOLD: hold }) };
    const first = runVerb(ctx, ['write', '--name', 'THREE', '--file', textFile(ctx, 'a.txt', 'long job')], { env });
    assert.equal(first.code, 0, first.err);
    assert.ok(await until(() => existsSync(join(ctx.root, 'turns.jsonl'))), 'the first turn runs');
    const before = snapshotOf(ctx);
    refused(runVerb(ctx, ['reply', '--name', 'THREE', '--file', textFile(ctx, 'b.txt', 'and another')], { env }), 'session-busy');
    refused(runVerb(ctx, ['write', '--name', 'THREE', '--file', textFile(ctx, 'b.txt', 'and another')], { env }), 'session-busy');
    assert.deepEqual(snapshotOf(ctx), before, 'a refused turn writes nothing');
    writeFileSync(hold, '');
    let again = null;
    assert.ok(await until(() => { again = runVerb(ctx, ['write', '--name', 'THREE', '--file', textFile(ctx, 'c.txt', 'now')], { env }); return again.code === 0; }), `the next turn starts after the first one ends (${again?.err})`);
  });
});

describe('write', () => {
  it('hands the file to the session as one turn, records working, exits 0 at once; with --wait it exits with the result of the turn', async (t) => {
    const ctx = cast(t);
    const file = textFile(ctx, 'brief.txt', 'implement phase 2');
    const env = { ...asOrch, ...adapterEnv(ctx) };
    const r = runVerb(ctx, ['write', '--name', 'THREE', '--file', file], { env });
    assert.equal(r.code, 0, r.err);
    assert.ok(await until(() => existsSync(join(ctx.root, 'turns.jsonl'))));
    const [turn] = readFileSync(join(ctx.root, 'turns.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual([turn.sessionId, turn.prompt.startsWith('implement phase 2')], [THREE, true]);
    assert.equal(stateEvents(ctx, 'THREE').at(-1).state, 'working');
    await sleep(300);
    const failing = runVerb(ctx, ['write', '--name', 'THREE', '--file', file, '--wait'], { env: { ...env, FAKE_TURN_EXIT: '3' } });
    assert.equal(failing.code, 1, 'the turn failed: so does the command');
    const passing = runVerb(ctx, ['write', '--name', 'THREE', '--file', file, '--wait'], { env });
    assert.equal(passing.code, 0, passing.err);
  });

  it('refuses a target that is not an open OpenCode session of the tool: a Claude session, an unknown name, a closed one', async (t) => {
    const ctx = cast(t);
    const before = snapshotOf(ctx);
    const env = { ...asOrch, ...adapterEnv(ctx) };
    refused(runVerb(ctx, ['write', '--name', 'TWO', '--file', textFile(ctx, 'a.txt', 'x')], { env }), 'target-not-opencode');
    refused(runVerb(ctx, ['write', '--name', 'NOBODY', '--file', textFile(ctx, 'a.txt', 'x')], { env }), 'target-not-found');
    refused(runVerb(ctx, ['write', '--name', 'FOUR', '--file', textFile(ctx, 'a.txt', 'x')], { env }), 'target-not-found');
    assert.deepEqual(snapshotOf(ctx), before);
  });
});

describe('deliver', () => {
  const MESSAGE_ID = 'f-00000000000000d1';
  const toS3 = (extra = {}) => threadRecord({ id: MESSAGE_ID, from: 'S1', session_id: SID.s1, to: ['S3'], body: 'hello three', ...extra });
  const deliveredCase = (t, records = [toS3()]) => {
    const ctx = cast(t);
    writeThreadFile(ctx, records);
    return ctx;
  };
  const deliver = (ctx, id = MESSAGE_ID, options = {}) => runVerb(ctx, ['deliver', '--id', id, '--json'], { env: { ...adapterEnv(ctx), ...options.env } });

  it('starts a turn of each OpenCode recipient with the message text, and records attempted then sent', async (t) => {
    const ctx = deliveredCase(t);
    const r = deliver(ctx);
    assert.equal(r.code, 0, r.err);
    const answer = JSON.parse(r.out);
    assert.equal(answer.id, MESSAGE_ID);
    assert.deepEqual(answer.results.map((x) => [x.address, x.delivered]), [['S3', true]]);
    assert.ok(await until(() => existsSync(join(ctx.root, 'turns.jsonl'))));
    const [turn] = readFileSync(join(ctx.root, 'turns.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(turn.sessionId, THREE);
    assert.ok(turn.prompt.startsWith(`MESSAGE from S1 (ONE) \u2014 thread ${MESSAGE_ID}:\nhello three`), turn.prompt.slice(0, 80));
    assert.deepEqual(readDeliveries(ctx).map((l) => [l.id, l.to, l.session_id, l.state]), [[MESSAGE_ID, 'S3', THREE, 'attempted'], [MESSAGE_ID, 'S3', THREE, 'sent']]);
    assert.equal(existsSync(join(threadDir(ctx), 'thread.jsonl.1')), false, 'the thread itself is not rewritten');
  });

  it('is idempotent: a message that was sent is not delivered again (exit 0, already-delivered), and starts no second turn', async (t) => {
    const ctx = deliveredCase(t);
    assert.equal(deliver(ctx).code, 0);
    assert.ok(await until(() => existsSync(join(ctx.root, 'turns.jsonl'))));
    await sleep(200);
    const again = deliver(ctx);
    assert.equal(again.code, 0, again.err);
    assert.deepEqual(JSON.parse(again.out).results.map((x) => [x.address, x.delivered, x.reason]), [['S3', false, 'already-delivered']]);
    assert.equal(readFileSync(join(ctx.root, 'turns.jsonl'), 'utf8').trim().split('\n').length, 1);
    assert.equal(readDeliveries(ctx).length, 2);
  });

  it('delivers only to the OpenCode recipients (S0 and Claude sessions read the thread themselves), and refuses a message that has none', async (t) => {
    const ctx = deliveredCase(t, [toS3({ id: 'f-00000000000000d2', to: ['S2', 'S0', 'S3'] }), toS3({ id: 'f-00000000000000d3', to: ['S2'] })]);
    const mixed = deliver(ctx, 'f-00000000000000d2');
    assert.equal(mixed.code, 0, mixed.err);
    assert.deepEqual(JSON.parse(mixed.out).results.map((x) => x.address), ['S3']);
    const none = deliver(ctx, 'f-00000000000000d3');
    assert.equal(none.code, 1);
    assert.match(none.err, /target-not-opencode/);
  });

  it('refuses an id that is not in the thread, and a line that is not a MESSAGE; a badly formed id is a usage error', async (t) => {
    const ctx = deliveredCase(t, [toS3(), threadRecord({ id: 'f-00000000000000d4', kind: 'DONE', writer: 'command', to: null, body: null })]);
    const before = snapshotOf(ctx);
    const missing = deliver(ctx, 'f-00000000000000ff');
    assert.equal(missing.code, 1);
    assert.match(`${missing.out}${missing.err}`, /message-not-found/);
    const notMessage = deliver(ctx, 'f-00000000000000d4');
    assert.equal(notMessage.code, 1);
    assert.match(`${notMessage.out}${notMessage.err}`, /not-a-message/);
    assert.equal(runVerb(ctx, ['deliver', '--id', 'nope']).code, 2);
    assert.equal(runVerb(ctx, ['deliver']).code, 2);
    assert.deepEqual(snapshotOf(ctx), before);
  });

  it('records failed when the turn cannot start (envoi-opencode), retries a failed delivery, and never retries an attempted one that has no outcome', async (t) => {
    const ctx = deliveredCase(t);
    const broken = runVerb(ctx, ['deliver', '--id', MESSAGE_ID, '--json'], { env: adapterEnv(ctx, 'broken-turn') });
    assert.equal(broken.code, 1);
    assert.deepEqual(JSON.parse(broken.out).results.map((x) => [x.delivered, x.reason]), [[false, 'envoi-opencode']]);
    assert.deepEqual(readDeliveries(ctx).map((l) => l.state), ['attempted', 'failed']);
    const retried = deliver(ctx);
    assert.equal(retried.code, 0, retried.err);
    assert.deepEqual(readDeliveries(ctx).map((l) => l.state), ['attempted', 'failed', 'attempted', 'sent']);
    const uncertain = deliveredCase(t, [toS3({ id: 'f-00000000000000d5' })]);
    mkdirSync(threadDir(uncertain), { recursive: true });
    writeFileSync(join(threadDir(uncertain), 'deliveries.jsonl'), `${JSON.stringify({ schema: 1, ts: new Date().toISOString(), id: 'f-00000000000000d5', to: 'S3', session_id: THREE, state: 'attempted' })}\n`);
    const r = deliver(uncertain, 'f-00000000000000d5');
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.out).results.map((x) => x.reason), ['delivery-uncertain']);
    assert.equal(existsSync(join(uncertain.root, 'turns.jsonl')), false, 'no second turn for an uncertain delivery');
  });

  it('refuses harness-not-supported for an adapter without turnArgv, session-busy while a turn runs, and records no attempt for either', async (t) => {
    const ctx = deliveredCase(t);
    const before = snapshotOf(ctx);
    const without = runVerb(ctx, ['deliver', '--id', MESSAGE_ID, '--json'], { env: adapterEnv(ctx, 'without-turn') });
    assert.equal(without.code, 1);
    assert.deepEqual(JSON.parse(without.out).results.map((x) => x.reason), ['harness-not-supported']);
    const real = runVerb(ctx, ['deliver', '--id', MESSAGE_ID, '--json'], { env: {} });
    assert.equal(real.code, 1, 'the real adapter of OpenCode cannot build the turn of this session');
    assert.deepEqual(JSON.parse(real.out).results.map((x) => x.reason), ['invalid-turn']);
    assert.deepEqual(snapshotOf(ctx), before);
    const hold = join(ctx.root, 'release');
    const env = { ...asOrch, ...adapterEnv(ctx, 'with-turn', { FAKE_TURN_HOLD: hold }) };
    assert.equal(runVerb(ctx, ['write', '--name', 'THREE', '--file', textFile(ctx, 'a.txt', 'long')], { env }).code, 0);
    assert.ok(await until(() => existsSync(join(ctx.root, 'turns.jsonl'))));
    const busy = runVerb(ctx, ['deliver', '--id', MESSAGE_ID, '--json'], { env });
    assert.equal(busy.code, 1);
    assert.deepEqual(JSON.parse(busy.out).results.map((x) => x.reason), ['session-busy']);
    assert.deepEqual(readDeliveries(ctx), [], 'a busy session gets no attempt on record: the next pass can try again');
    writeFileSync(hold, '');
  });
});
