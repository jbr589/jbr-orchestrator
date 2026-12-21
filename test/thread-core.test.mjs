// Judges of the pure core of the thread: scripts/lib/thread-core.mjs
//
// The thread is one append-only JSON Lines file that every session of the tool writes to and reads from. This file judges
// the pure part: the closed vocabulary, the validation of one line before it is written, the tolerant reading of one line,
// and the functions that decide (who owns a change, which CI line is new, what a session looks like once folded).
//
// Contract fixed here
//   a line     schema 1, EVERY key always present (`null` when it does not apply):
//              schema, id, ts, from, session_id, harness, writer, kind, to, mr, sha, ci, child, proposal, relation, body
//   kinds      21, in three families (state, comm, ci); writers: command, watcher, hook, model; harnesses: claude, opencode
//   limits     a serialized line is STRICTLY below 4096 bytes (newline included); a body is at most 2000 bytes (UTF-8, after cleaning)
//   body       cleaned before it is stored: known secret tokens removed, control characters removed (the newline stays)
//   refusals   a ThreadRefusal whose `code` is one of: kind-unknown, writer-unknown, harness-unknown, kind-not-allowed,
//              recipient-invalid, too-many-recipients, recipient-self, message-format, message-too-long
//   reading    `readLine` never throws and never casts: a line outside the tables is `{ value: null, warnings: ['WARN thread: ...'] }`
//
// The modules are loaded inside each test: a missing module or export fails that test alone, with a message that starts with ABSENT.
// The expected values below are written here, from the rules, never computed with the code under test.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { MAIL, SECRET, loadExports, nextId, threadRecord } from './fixtures/messaging/kit.mjs';

const CORE = 'scripts/lib/thread-core.mjs';
const core = (names) => loadExports(CORE, names);

const STATE_KINDS = ['RUNNING', 'IDLE', 'QUESTION', 'SHELL', 'TEST', 'WAITING_CI', 'DONE', 'CLOSABLE', 'BLOCKED', 'ERROR'];
const COMM_KINDS = ['MESSAGE', 'POP_SUBAGENT', 'POP_SUBSESSION', 'POPED_SUBSESSION'];
const CI_KINDS = ['CI_STARTED', 'CI_GREEN', 'CI_RED', 'CI_CANCELED', 'MR_ARMED', 'MERGED', 'MR_CLOSED'];
const KEYS = ['schema', 'id', 'ts', 'from', 'session_id', 'harness', 'writer', 'kind', 'to', 'mr', 'sha', 'ci', 'child', 'proposal', 'relation', 'body'];
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const fields = (extra = {}) => ({
  id: nextId(), ts: '2026-12-19T10:00:00.000Z', from: 'S1', session_id: 'a1a1a1a1-0000-4000-8000-0000000000a1', harness: 'claude', writer: 'model',
  kind: 'MESSAGE', to: ['S2'], body: 'hello', ...extra,
});
const refuses = (fn, code) => assert.throws(fn, (error) => error?.code === code, `expected a refusal with the code ${code}`);

describe('thread-core: the closed vocabulary', () => {
  it('has 21 kinds in the order state, comm, ci, and the closed tables of writers, harnesses, relations and model kinds', async () => {
    const m = await core(['KINDS', 'STATE_KINDS', 'COMM_KINDS', 'CI_KINDS', 'WRITERS', 'HARNESSES', 'RELATIONS', 'MODEL_KINDS', 'LINE_LIMIT', 'BODY_LIMIT', 'MAX_RECIPIENTS']);
    assert.deepEqual([...m.STATE_KINDS], STATE_KINDS);
    assert.deepEqual([...m.COMM_KINDS], COMM_KINDS);
    assert.deepEqual([...m.CI_KINDS], CI_KINDS);
    assert.deepEqual([...m.KINDS], [...STATE_KINDS, ...COMM_KINDS, ...CI_KINDS]);
    assert.equal(m.KINDS.length, 21);
    assert.deepEqual([...m.WRITERS], ['command', 'watcher', 'hook', 'model']);
    assert.deepEqual([...m.HARNESSES], ['claude', 'opencode']);
    assert.deepEqual([...m.RELATIONS], ['launch', 'relay']);
    assert.deepEqual([...m.MODEL_KINDS], ['MESSAGE', 'BLOCKED', 'ERROR']);
    assert.deepEqual([m.LINE_LIMIT, m.BODY_LIMIT, m.MAX_RECIPIENTS], [4096, 2000, 8]);
  });

  it('reads and writes an address: S0 is the orchestrator role, S<n> a numbered session, anything else is not an address', async () => {
    const { parseAddress, formatAddress } = await core(['parseAddress', 'formatAddress']);
    assert.deepEqual(parseAddress('S0'), { address: 'S0', number: 0 });
    assert.deepEqual(parseAddress('S12'), { address: 'S12', number: 12 });
    for (const bad of ['S', 's1', 'S01', 'S-1', 'S1x', '1', '', 'S1234567890', ' S1']) assert.equal(parseAddress(bad), null, JSON.stringify(bad));
    assert.equal(formatAddress(0), 'S0');
    assert.equal(formatAddress(7), 'S7');
    assert.throws(() => formatAddress(-1), TypeError);
    assert.throws(() => formatAddress(1.5), TypeError);
  });

  it('lets the model write MESSAGE, BLOCKED and ERROR only: any other kind is refused, a kind outside the table is another refusal', async () => {
    const { modelKind } = await core(['modelKind']);
    for (const kind of ['MESSAGE', 'BLOCKED', 'ERROR']) assert.equal(modelKind(kind), kind);
    for (const kind of ['DONE', 'CLOSABLE', 'WAITING_CI', 'CI_RED', 'POP_SUBSESSION']) refuses(() => modelKind(kind), 'kind-not-allowed');
    for (const kind of ['NOPE', 'message', '', undefined]) refuses(() => modelKind(kind), 'kind-unknown');
  });
});

describe('thread-core: validating a line before it is written', () => {
  it('completes every missing key with null and keeps the 16 keys of the schema, nothing else', async () => {
    const { buildLine } = await core(['buildLine']);
    const record = buildLine(fields({ to: undefined, kind: 'BLOCKED', body: undefined }));
    assert.deepEqual(Object.keys(record).sort(), [...KEYS].sort());
    assert.equal(record.schema, 1);
    for (const key of ['to', 'mr', 'sha', 'ci', 'child', 'proposal', 'relation', 'body']) assert.equal(record[key], null, key);
    assert.deepEqual([record.from, record.harness, record.writer, record.kind], ['S1', 'claude', 'model', 'BLOCKED']);
  });

  it('accepts a body of exactly 2000 bytes and refuses 2001, counting bytes and not characters', async () => {
    const { buildLine } = await core(['buildLine']);
    assert.equal(buildLine(fields({ body: 'a'.repeat(2000) })).body.length, 2000);
    refuses(() => buildLine(fields({ body: 'a'.repeat(2001) })), 'message-too-long');
    assert.equal(buildLine(fields({ body: '\u00e9'.repeat(1000) })).body.length, 1000, '1000 two-byte characters are 2000 bytes');
    refuses(() => buildLine(fields({ body: '\u00e9'.repeat(1001) })), 'message-too-long');
  });

  it('refuses, before anything is written, a body that is within its limit but whose serialized line reaches 4096 bytes', async () => {
    const { buildLine, serializeLine } = await core(['buildLine', 'serializeLine']);
    // 2000 double quotes: 2000 bytes of body, 4000 bytes once escaped, so the whole line is over 4096.
    refuses(() => buildLine(fields({ body: '"'.repeat(2000) })), 'message-too-long');
    const fine = buildLine(fields({ body: '"'.repeat(1000) }));
    assert.ok(Buffer.byteLength(serializeLine(fine)) < 4096);
    assert.ok(serializeLine(fine).endsWith('\n'));
  });

  it('removes the control characters (the newline stays) and the known secret tokens from the body, and keeps the words around them', async () => {
    const { buildLine } = await core(['buildLine']);
    const record = buildLine(fields({ body: `first\u0007 line\u001b[0m\nsecond ${SECRET} done, mail ${MAIL}\u0000` }));
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(record.body), 'no control character but the newline');
    assert.ok(record.body.includes('\n'));
    assert.ok(!record.body.includes(SECRET), 'the token is gone');
    assert.ok(record.body.includes('first') && record.body.includes('second') && record.body.includes('done'));
  });

  it('refuses a MESSAGE without a body, without a recipient, with a bad recipient, with more than 8 recipients or addressed to its sender', async () => {
    const { buildLine } = await core(['buildLine']);
    refuses(() => buildLine(fields({ body: '' })), 'message-format');
    refuses(() => buildLine(fields({ body: null })), 'message-format');
    refuses(() => buildLine(fields({ to: ['X1'] })), 'recipient-invalid');
    refuses(() => buildLine(fields({ to: ['S1'] })), 'recipient-self');
    refuses(() => buildLine(fields({ to: Array.from({ length: 9 }, (_, i) => `S${i + 2}`) })), 'too-many-recipients');
    assert.equal(buildLine(fields({ to: Array.from({ length: 8 }, (_, i) => `S${i + 2}`) })).to.length, 8);
  });

  it('refuses a vocabulary outside its table and a writer that may not write the kind, and never casts one into another', async () => {
    const { buildLine } = await core(['buildLine']);
    refuses(() => buildLine(fields({ kind: 'SHOUT' })), 'kind-unknown');
    refuses(() => buildLine(fields({ writer: 'robot' })), 'writer-unknown');
    refuses(() => buildLine(fields({ harness: 'codex' })), 'harness-unknown');
    refuses(() => buildLine(fields({ kind: 'DONE', writer: 'model', to: undefined })), 'kind-not-allowed');
    refuses(() => buildLine(fields({ kind: 'CI_RED', writer: 'model', to: undefined })), 'kind-not-allowed');
    refuses(() => buildLine(fields({ kind: 'MESSAGE', writer: 'hook' })), 'kind-not-allowed');
  });
});

describe('thread-core: reading one line', () => {
  it('gives back, unchanged, the line that `serializeLine` wrote, with no warning; an empty line is nothing and no warning', async () => {
    const { buildLine, serializeLine, readLine } = await core(['buildLine', 'serializeLine', 'readLine']);
    const record = buildLine(fields({ body: 'caf\u00e9 \u2014 ok' }));
    const read = readLine(serializeLine(record).trimEnd());
    assert.deepEqual(read.value, record);
    assert.deepEqual(read.warnings, []);
    assert.deepEqual(readLine(''), { value: null, warnings: [] });
  });

  it('drops with a WARN, and never casts, a line whose kind, writer or harness is outside its table or whose writer may not write that kind', async () => {
    const { readLine } = await core(['readLine']);
    const cases = {
      'unknown kind': { kind: 'SHOUT' },
      'unknown writer': { writer: 'robot' },
      'unknown harness': { harness: 'codex' },
      'writer not allowed for the kind': { kind: 'CI_RED', writer: 'model', to: null },
      'schema 2': { schema: 2 },
    };
    for (const [label, over] of Object.entries(cases)) {
      const read = readLine(JSON.stringify(threadRecord(over)));
      assert.equal(read.value, null, label);
      assert.equal(read.warnings.length, 1, label);
      assert.match(read.warnings[0], /^WARN thread: .+; discarded line$/, label);
    }
  });

  it('drops with a WARN a line that is not JSON, not an object, or reaches 4096 bytes, without throwing', async () => {
    const { readLine } = await core(['readLine']);
    for (const text of ['{broken', '[1,2]', '42', JSON.stringify(threadRecord({ body: '"'.repeat(2100) }))]) {
      const read = readLine(text);
      assert.equal(read.value, null, text.slice(0, 20));
      assert.match(read.warnings[0] ?? '', /^WARN thread: /, text.slice(0, 20));
    }
  });
});

describe('thread-core: the rules that decide', () => {
  it('maps a report to a state line: done with a change waits for its CI, done alone is done, blocked and question keep their name', async () => {
    const { reportKind } = await core(['reportKind']);
    const mr = { project: 'team/tool', number: 7 };
    assert.equal(reportKind({ verdict: 'done', mr }), 'WAITING_CI');
    assert.equal(reportKind({ verdict: 'done', mr: null }), 'DONE');
    assert.equal(reportKind({ verdict: 'blocked', mr }), 'BLOCKED');
    assert.equal(reportKind({ verdict: 'blocked', mr: null }), 'BLOCKED');
    assert.equal(reportKind({ verdict: 'question', mr: null }), 'QUESTION');
    assert.throws(() => reportKind({ verdict: 'maybe', mr: null }), TypeError);
  });

  it('writes a CI line only on a transition: the same kind at the same head is nothing, a new head or a new kind is a line, an unknown status is nothing', async () => {
    const { ciTransition } = await core(['ciTransition']);
    const ev = (kind, sha = SHA) => ({ kind, sha });
    assert.equal(ciTransition(null, ev('ci.running')), 'CI_STARTED');
    assert.equal(ciTransition(null, ev('ci.waiting')), 'CI_STARTED');
    assert.equal(ciTransition({ kind: 'CI_STARTED', sha: SHA }, ev('ci.running')), null, 'progress steps of the same head give one line');
    assert.equal(ciTransition({ kind: 'CI_RED', sha: SHA }, ev('ci.running', 'f'.repeat(40))), 'CI_STARTED', 'a new push after a red pipeline');
    assert.equal(ciTransition({ kind: 'CI_STARTED', sha: SHA }, ev('ci.success')), 'CI_GREEN');
    assert.equal(ciTransition({ kind: 'CI_GREEN', sha: SHA }, ev('ci.success')), null);
    assert.equal(ciTransition({ kind: 'CI_GREEN', sha: SHA }, ev('change.merged')), 'MERGED');
    assert.equal(ciTransition(null, ev('ci.other')), null);
  });

  it('keys the CI lines on the kinds that the watcher really emits: every key is an emitted kind, and only ci.other has no line', async () => {
    const { WATCHER_TO_THREAD } = await core(['WATCHER_TO_THREAD']);
    const { EVENT_KINDS } = await loadExports('scripts/lib/forge-watch-core.mjs', ['EVENT_KINDS']);
    const emitted = [...EVENT_KINDS];
    assert.ok(emitted.length > 0, 'the list of emitted kinds is imported, not copied');
    for (const key of Object.keys(WATCHER_TO_THREAD)) assert.ok(EVENT_KINDS.has(key), `${key} is not a kind that the watcher emits`);
    assert.deepEqual(emitted.filter((kind) => !Object.hasOwn(WATCHER_TO_THREAD, kind)), ['ci.other']);
    assert.deepEqual({ ...WATCHER_TO_THREAD }, {
      'ci.waiting': 'CI_STARTED', 'ci.running': 'CI_STARTED', 'ci.success': 'CI_GREEN', 'ci.failed': 'CI_RED',
      'ci.canceled': 'CI_CANCELED', 'change.armed': 'MR_ARMED', 'change.merged': 'MERGED', 'change.closed': 'MR_CLOSED',
    });
    for (const kind of Object.values(WATCHER_TO_THREAD)) assert.ok(CI_KINDS.includes(kind), `${kind} is not a CI kind`);
  });

  it('gives a change to the sender of its LAST WAITING_CI line, and to nobody when none was ever reported', async () => {
    const { mrOwner } = await core(['mrOwner']);
    const mr = { project: 'team/tool', number: 7 };
    const waiting = (from, session, extra = {}) => threadRecord({ from, session_id: session, kind: 'WAITING_CI', writer: 'command', to: null, mr, body: null, ...extra });
    const records = [
      waiting('S1', 'sid-1'),
      waiting('S2', 'sid-2', { mr: { project: 'team/tool', number: 8 } }),
      waiting('S3', 'sid-3'),
      threadRecord({ from: 'S1', session_id: 'sid-1', kind: 'CI_RED', writer: 'watcher', to: null, mr, sha: SHA }),
    ];
    assert.deepEqual(mrOwner(records, mr), { from: 'S3', session_id: 'sid-3', harness: 'claude' });
    assert.equal(mrOwner(records, { project: 'team/tool', number: 9 }), null);
    assert.equal(mrOwner([], mr), null);
  });

  it('selects by channel (me: MESSAGEs addressed to me, owned: the lines of the watcher under my name), then by the other criteria', async () => {
    const { matches } = await core(['matches']);
    const toMe = threadRecord({ to: ['S1'], from: 'S2' });
    const toOther = threadRecord({ to: ['S3'], from: 'S2' });
    const watcherMine = threadRecord({ kind: 'CI_GREEN', writer: 'watcher', from: 'S1', to: null });
    const watcherOther = threadRecord({ kind: 'CI_GREEN', writer: 'watcher', from: 'S2', to: null });
    assert.equal(matches(toMe, { me: 'S1', channels: { me: true } }), true);
    assert.equal(matches(toOther, { me: 'S1', channels: { me: true } }), false);
    assert.equal(matches(watcherMine, { me: 'S1', channels: { me: true } }), false, 'the me channel is for messages');
    assert.equal(matches(watcherMine, { me: 'S1', channels: { owned: true } }), true);
    assert.equal(matches(watcherOther, { me: 'S1', channels: { owned: true } }), false);
    assert.equal(matches(toOther, { me: 'S1', channels: { me: true, owned: true } }), false);
    assert.equal(matches(watcherMine, { me: 'S1', channels: { me: true, owned: true } }), true, 'channels are alternatives');
    assert.equal(matches(toMe, { me: 'S1', channels: { me: true }, kinds: ['BLOCKED'] }), false, 'the other criteria all apply');
    assert.equal(matches(toMe, {}), true, 'no criterion: everything');
  });

  it('folds a session on two dimensions: its own state, and the state of each change it reported; a CI line never touches the session, CLOSABLE never touches a change', async () => {
    const { foldSessions } = await core(['foldSessions']);
    const mr = { project: 'team/tool', number: 7 };
    const records = [
      threadRecord({ id: nextId(), ts: '2026-12-19T10:00:00.000Z', from: 'S1', kind: 'WAITING_CI', writer: 'command', to: null, mr, sha: SHA, body: null }),
      threadRecord({ id: nextId(), ts: '2026-12-19T10:05:00.000Z', from: 'S1', kind: 'CLOSABLE', writer: 'command', to: null, body: null }),
      threadRecord({ id: nextId(), ts: '2026-12-19T10:09:00.000Z', from: 'S1', kind: 'CI_RED', writer: 'watcher', to: null, mr, sha: SHA, ci: { stage: null, done: null, total: null, job: 'lint', cause: 'failed', url: null }, body: null }),
      threadRecord({ id: nextId(), ts: '2026-12-19T10:10:00.000Z', from: 'S0', kind: 'MESSAGE', writer: 'command', to: ['S1'], body: 'hi' }),
    ];
    const folded = foldSessions(records);
    assert.deepEqual(Object.keys(folded), ['S1'], 'S0 lines are not folded');
    assert.equal(folded.S1.session.kind, 'CLOSABLE');
    assert.equal(folded.S1.session.id, records[1].id);
    assert.equal(folded.S1.mrs.length, 1);
    assert.deepEqual([folded.S1.mrs[0].project, folded.S1.mrs[0].number, folded.S1.mrs[0].kind, folded.S1.mrs[0].sha], ['team/tool', 7, 'CI_RED', SHA]);
  });
});
