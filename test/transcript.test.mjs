// Tests of the reader of the transcripts of the harness: scripts/lib/harness/claude-code-transcript.mjs
//
// The monitor (context line), the overview (context of the orchestrator and handover threshold) and the task cost
// (tokens and model of every call, sub-agents included) all read the transcript of a session through this one module.
// It is separate from the adapter of the harness (scripts/lib/harness/claude-code.mjs), which stays as it is.
//
// Where a transcript lives (fixed by the monitor judges as well):  <home>/.claude/projects/<folder>/<sessionId>.jsonl
// The sub-agents of a session write under                           <home>/.claude/projects/<folder>/<sessionId>/subagents/**/*.jsonl
//
// Exports judged here (every property of a value is read with brackets, as the neighbouring tests do):
//   usageContext(usage)                         number | null    input + cache read + cache written of ONE call
//   lastContext(text)                           number | null    the context of the LAST call of the main conversation
//   scanTranscript(text)                        { calls, firstMs, lastMs }
//        call = { key, ts, model, input, output, cacheRead, cacheWrite, cacheWrite1h }
//   findTranscript({ home, sessionId, warn })   absolute path | null
//   readContext({ home, sessionId, warn })      number | null
//   readSession({ home, sessionId, warn })      { files, calls, firstMs, lastMs } | null
// `warn` is optional: a function called with ONE string that starts with `warning: ` (nothing is printed here).
//
// Rules fixed here
//   context of a call   input_tokens + cache_read_input_tokens + cache_creation_input_tokens; the output tokens are not part of
//                       it, and the nested `cache_creation` object is not added a second time. A field that is absent counts 0.
//                       A field that is present and is not a finite number >= 0 makes the context unusable: null.
//   last call           the last assistant line of the main conversation that carries a usage object: a sidechain line
//                       (`isSidechain: true`), a `<synthetic>` message, a line that is not an assistant line and a line that
//                       does not parse (a truncated last line, for instance) are not calls and are skipped. Once the last call
//                       is found, its context is the answer: when it is unusable the answer is null (no earlier call is tried).
//                       No call at all (an empty file, a file cut inside its only line): null.
//   calls (cost)        one call per message: the key is the message id, else the request id, else the line uuid, and the FIRST
//                       line of a message gives the time and the tokens. A `<synthetic>` message, a compaction summary
//                       (`isCompactSummary`), a line without a valid `timestamp` and a line that does not parse are not calls.
//                       Sidechain lines ARE calls (the cost of a sub-agent is a cost). A token field that is not a finite
//                       number >= 0 counts 0. cacheWrite1h = min(cacheWrite, cache_creation.ephemeral_1h_input_tokens).
//   firstMs / lastMs    the earliest and the latest valid `timestamp` (epoch ms) of the `user` and `assistant` lines that are
//                       neither a `<synthetic>` message nor a compaction summary; null when there is none.
//   a session           the main file, then its sub-agent files (recursively; only `.jsonl` files under `<sessionId>/subagents/`).
//                       A message found in several files is ONE call: the copy with the earliest time. `files` is the main file
//                       first, then the sub-agent files sorted by path. null when the main file is absent, ambiguous (the same
//                       session id in two folders, one `warn`), not readable, or holds no timestamped message.
//
// Replay: MAGCC_JUDGE_LIB=<folder> points the file at another `scripts/lib` folder (a throw-away reference, for instance).

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const LIB = process.env['MAGCC_JUDGE_LIB']
  ? pathToFileURL(`${resolve(process.env['MAGCC_JUDGE_LIB'])}/`)
  : new URL('../scripts/lib/', import.meta.url);
const transcript = await import(new URL('harness/claude-code-transcript.mjs', LIB));
const { usageContext, lastContext, scanTranscript, findTranscript, readContext, readSession } = transcript;

// ---------------------------------------------------------------------------------------------
// Synthetic lines (invented: no real transcript is copied here).

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const iso = (seconds) => new Date(T0 + seconds * 1000).toISOString();
const ms = (seconds) => T0 + seconds * 1000;
const toText = (lines) => lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n';

/** An assistant line. `usage` overrides the tokens; `extra` is merged at the top of the line. */
function assistant(id, seconds, { model = 'model-a', input = 0, output = 0, cacheRead = 0, cacheWrite = 0, oneHour, usage = {}, extra = {} } = {}) {
  const tokens = {
    input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
    ...(oneHour === undefined ? {} : { cache_creation: { ephemeral_5m_input_tokens: cacheWrite - oneHour, ephemeral_1h_input_tokens: oneHour } }),
    ...usage,
  };
  return { type: 'assistant', timestamp: iso(seconds), requestId: `req_${id}`, uuid: `uuid-${id}-${seconds}`, message: { id, model, content: [], usage: tokens }, ...extra };
}
const user = (seconds, extra = {}) => ({ type: 'user', timestamp: iso(seconds), uuid: `uuid-user-${seconds}`, message: { role: 'user', content: 'a question' }, ...extra });

// ---------------------------------------------------------------------------------------------
describe('usageContext: the context of one call', () => {
  it('is input + cache read + cache written, and leaves the output tokens out', () => {
    assert.equal(usageContext({ input_tokens: 5, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, output_tokens: 9_999 }), 345);
  });
  it('counts an absent field as 0', () => {
    assert.equal(usageContext({ input_tokens: 7 }), 7);
    assert.equal(usageContext({ cache_read_input_tokens: 11 }), 11);
    assert.equal(usageContext({}), 0);
  });
  it('does not add the nested cache_creation object a second time', () => {
    const usage = { input_tokens: 1, cache_creation_input_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 10 } };
    assert.equal(usageContext(usage), 51);
  });
  it('is null when a field is present and is not a finite number >= 0', () => {
    assert.equal(usageContext({ input_tokens: '12' }), null);
    assert.equal(usageContext({ input_tokens: 1, cache_read_input_tokens: -1 }), null);
    assert.equal(usageContext({ cache_creation_input_tokens: Number.POSITIVE_INFINITY }), null);
  });
  it('is null when the usage is not an object', () => {
    for (const value of [null, undefined, 'x', 12, ['a']]) assert.equal(usageContext(value), null, String(value));
  });
});

// ---------------------------------------------------------------------------------------------
describe('lastContext: the context of the last call of the main conversation', () => {
  it('is the context of the LAST call, not the largest', () => {
    const text = toText([assistant('m1', 1, { input: 900_000 }), assistant('m2', 2, { input: 10, cacheRead: 200, cacheWrite: 30 })]);
    assert.equal(lastContext(text), 240);
  });
  it('skips a sidechain call written after it, and counts a call whose isSidechain is false or absent', () => {
    const text = toText([
      assistant('m1', 1, { input: 100 }),
      assistant('m2', 2, { input: 200, extra: { isSidechain: false } }),
      assistant('s1', 3, { input: 777_000, extra: { isSidechain: true } }),
    ]);
    assert.equal(lastContext(text), 200);
    assert.equal(lastContext(toText([assistant('m1', 1, { input: 100 }), assistant('m2', 2, { input: 50 })])), 50);
  });
  it('skips a <synthetic> message written after it', () => {
    const text = toText([assistant('m1', 1, { input: 100, cacheRead: 5 }), assistant('syn', 2, { model: '<synthetic>', input: 9_000 })]);
    assert.equal(lastContext(text), 105);
  });
  it('skips the lines that are not an assistant call (user lines, assistant lines without usage, other types)', () => {
    const noUsage = { type: 'assistant', timestamp: iso(3), message: { id: 'nu', model: 'model-a', content: [] } };
    const text = toText([assistant('m1', 1, { input: 100 }), user(2), noUsage, { type: 'system', subtype: 'note', usage: { input_tokens: 5_000 } }]);
    assert.equal(lastContext(text), 100);
  });
  it('is null, and not the context of an earlier call, when the last call is unusable', () => {
    const text = toText([assistant('m1', 1, { input: 100 }), assistant('m2', 2, { usage: { input_tokens: 'many' } })]);
    assert.equal(lastContext(text), null);
  });
  it('skips a truncated last line and answers with the call before it', () => {
    const whole = JSON.stringify(assistant('m2', 2, { input: 400 }));
    const text = `${toText([assistant('m1', 1, { input: 123 })])}${whole.slice(0, whole.length - 25)}`;
    assert.equal(lastContext(text), 123);
  });
  it('is null for a file that holds only a truncated line, an empty text and a text without any call', () => {
    const whole = JSON.stringify(assistant('m1', 1, { input: 400 }));
    assert.equal(lastContext(whole.slice(0, 60)), null);
    assert.equal(lastContext(''), null);
    assert.equal(lastContext('\n\n'), null);
    assert.equal(lastContext(toText([user(1), user(2)])), null);
    assert.equal(lastContext(toText([assistant('syn', 1, { model: '<synthetic>', input: 5 })])), null);
  });
  it('reads a last line that has no final line break and ignores lines that are not JSON', () => {
    const text = `not json at all\n${JSON.stringify(assistant('m1', 1, { input: 42 }))}`;
    assert.equal(lastContext(text), 42);
  });
  it('is 0 for a call that used no token', () => {
    assert.equal(lastContext(toText([assistant('m1', 1, { output: 5 })])), 0);
  });
});

// ---------------------------------------------------------------------------------------------
describe('scanTranscript: the calls, one per message', () => {
  it('gives the model and the tokens of a call, with the key and the time of its line', () => {
    const { calls, firstMs, lastMs } = scanTranscript(toText([
      user(0),
      assistant('m1', 4, { model: 'model-a', input: 100, output: 20, cacheRead: 200, cacheWrite: 50, oneHour: 10 }),
    ]));
    assert.deepEqual(calls, [{
      key: 'm1', ts: iso(4), model: 'model-a', input: 100, output: 20, cacheRead: 200, cacheWrite: 50, cacheWrite1h: 10,
    }]);
    assert.equal(firstMs, ms(0));
    assert.equal(lastMs, ms(4));
  });
  it('counts a message written on several lines once: the FIRST line gives the time and the tokens', () => {
    const { calls } = scanTranscript(toText([
      assistant('m1', 1, { input: 2, cacheWrite: 100, cacheRead: 900, output: 5 }),
      assistant('m1', 2, { input: 9, cacheWrite: 9, cacheRead: 9, output: 9 }),
      assistant('m1', 3, { input: 9, cacheWrite: 9, cacheRead: 9, output: 9 }),
    ]));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]['ts'], iso(1));
    assert.deepEqual([calls[0]['input'], calls[0]['cacheWrite'], calls[0]['cacheRead'], calls[0]['output']], [2, 100, 900, 5]);
  });
  it('falls back on the request id, then on the line uuid, when the message has no id', () => {
    const a = assistant('x', 1, { input: 1 });
    delete a['message']['id'];
    const b = { ...a, timestamp: iso(2) };
    assert.equal(scanTranscript(toText([a, b])).calls.length, 1);
    delete a['requestId'];
    delete b['requestId'];
    assert.equal(scanTranscript(toText([a, b])).calls.length, 1, 'same uuid');
    const c = { ...b, uuid: 'another-uuid' };
    assert.equal(scanTranscript(toText([a, c])).calls.length, 2, 'two uuids are two calls');
  });
  it('counts a line that has no id of any kind as a call of its own: two such lines are two calls, in one file or in two', () => {
    const bare = (id, seconds, input) => {
      const line = assistant(id, seconds, { input });
      delete line['message']['id'];
      delete line['requestId'];
      delete line['uuid'];
      return line;
    };
    const { calls } = scanTranscript(toText([bare('x', 1, 3), bare('y', 2, 5), bare('z', 3, 7)]));
    assert.deepEqual(calls.map((item) => item['input']), [3, 5, 7]);
    assert.equal(new Set(calls.map((item) => item['key'])).size, 3, 'three keys');
    newHome();
    put(`${SID}.jsonl`, [bare('x', 1, 3)]);
    put(`${SID}/subagents/agent-1.jsonl`, [bare('y', 2, 5)]);
    const session = readSession({ home, sessionId: SID });
    assert.deepEqual(session['calls'].map((item) => item['input']).sort(), [3, 5]);
  });
  it('never takes a <synthetic> message, a compaction summary, a line without a time or a line that does not parse for a call', () => {
    const noTime = assistant('nt', 1, { input: 5 });
    delete noTime['timestamp'];
    const badTime = { ...assistant('bt', 1, { input: 5 }), timestamp: 'yesterday' };
    const summary = { ...assistant('cs', 1, { input: 5 }), isCompactSummary: true };
    const { calls } = scanTranscript(toText([
      assistant('syn', 1, { model: '<synthetic>', input: 5 }), summary, noTime, badTime, '{"type":"assistant","timestamp"', 'garbage',
      assistant('ok', 2, { input: 1 }),
    ]));
    assert.deepEqual(calls.map((call) => call['key']), ['ok']);
  });
  it('counts a sidechain call (the cost of a sub-agent is a cost)', () => {
    const { calls } = scanTranscript(toText([assistant('s1', 1, { input: 10, extra: { isSidechain: true } })]));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]['input'], 10);
  });
  it('caps cacheWrite1h at cacheWrite and gives 0 when the split is absent', () => {
    const { calls } = scanTranscript(toText([
      assistant('a', 1, { cacheWrite: 30, usage: { cache_creation: { ephemeral_1h_input_tokens: 500 } } }),
      assistant('b', 2, { cacheWrite: 30 }),
      assistant('c', 3, { cacheWrite: 30, oneHour: 30 }),
    ]));
    assert.deepEqual(calls.map((call) => call['cacheWrite1h']), [30, 0, 30]);
  });
  it('counts a token field that is not a finite number >= 0 as 0, and keeps the others', () => {
    const { calls } = scanTranscript(toText([assistant('a', 1, { input: 7, usage: { output_tokens: 'lots', cache_read_input_tokens: -4 } })]));
    assert.deepEqual([calls[0]['input'], calls[0]['output'], calls[0]['cacheRead']], [7, 0, 0]);
  });
  it('gives a null model when the message has none', () => {
    const line = assistant('a', 1, { input: 1 });
    delete line['message']['model'];
    assert.equal(scanTranscript(toText([line])).calls[0]['model'], null);
  });
  it('takes firstMs and lastMs on the user and assistant lines only, without synthetic messages and compaction summaries', () => {
    const { firstMs, lastMs } = scanTranscript(toText([
      { type: 'system', subtype: 'note', timestamp: iso(-500) },
      assistant('syn', -300, { model: '<synthetic>' }),
      { ...user(-200), isCompactSummary: true },
      user(10),
      assistant('m1', 25, { input: 1 }),
      { type: 'system', subtype: 'note', timestamp: iso(900) },
    ]));
    assert.equal(firstMs, ms(10));
    assert.equal(lastMs, ms(25));
  });
  it('gives no call and null times for an empty text or a text without a timestamped message', () => {
    for (const text of ['', '\n', toText([{ type: 'user', message: { content: 'x' } }])]) {
      assert.deepEqual(scanTranscript(text), { calls: [], firstMs: null, lastMs: null });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// On disk: a home folder that is a throw-away folder.

let tmp;
let caseCount = 0;
let home;
before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'magcc-transcript-')));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

function newHome() {
  caseCount += 1;
  home = join(tmp, `home-${caseCount}`);
  mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
  return home;
}
/** Writes <home>/.claude/projects/<folder>/<relative file> and returns its path. */
function put(relative, content, folder = '-work-a') {
  const file = join(home, '.claude', 'projects', folder, relative);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : toText(content));
  return file;
}
const SID = '0f0f0f0f-0000-4000-8000-0000000000b2';
const collector = () => {
  const seen = [];
  const warn = (message) => seen.push(message);
  return { seen, warn };
};

describe('findTranscript and readContext', () => {
  it('finds the transcript in whatever folder of the projects it sits, and reads its last context', () => {
    newHome();
    put('other-session.jsonl', [assistant('o1', 1, { input: 9_999 })], '-work-b');
    const file = put(`${SID}.jsonl`, [assistant('m1', 1, { input: 1 }), assistant('m2', 2, { input: 10, cacheRead: 20, cacheWrite: 30 })], '-work-c');
    assert.equal(findTranscript({ home, sessionId: SID }), file);
    assert.equal(readContext({ home, sessionId: SID }), 60);
  });
  it('is null for a transcript that is not there, a home without projects and an empty file', () => {
    newHome();
    assert.equal(findTranscript({ home, sessionId: SID }), null);
    assert.equal(readContext({ home, sessionId: SID }), null);
    rmSync(join(home, '.claude'), { recursive: true, force: true });
    assert.equal(readContext({ home, sessionId: SID }), null);
    newHome();
    put(`${SID}.jsonl`, '');
    assert.equal(readContext({ home, sessionId: SID }), null);
  });
  it('refuses a session id that is not [\\w-]+ and never reads outside the projects folder', () => {
    newHome();
    writeFileSync(join(home, '.claude', 'projects', 'secret.jsonl'), toText([assistant('s', 1, { input: 5 })]));
    mkdirSync(join(home, '.claude', 'projects', '-work-a'), { recursive: true });
    for (const bad of ['../secret', '..', 'a/b', '', 'x y', undefined, 12]) {
      assert.equal(findTranscript({ home, sessionId: bad }), null, String(bad));
      assert.equal(readContext({ home, sessionId: bad }), null, String(bad));
    }
  });
  it('is null, with ONE warning, when the same session id sits in two folders', () => {
    newHome();
    put(`${SID}.jsonl`, [assistant('m1', 1, { input: 5 })], '-work-a');
    put(`${SID}.jsonl`, [assistant('m1', 1, { input: 6 })], '-work-b');
    const { seen, warn } = collector();
    assert.equal(findTranscript({ home, sessionId: SID, warn }), null);
    assert.equal(seen.length, 1);
    assert.match(seen[0], /^warning: /);
    assert.equal(readContext({ home, sessionId: SID }), null, 'no warn function: nothing thrown');
  });
  it('follows a folder that is a symbolic link to a folder', () => {
    newHome();
    const real = join(tmp, `real-folder-${caseCount}`);
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, `${SID}.jsonl`), toText([assistant('m1', 1, { input: 77 })]));
    symlinkSync(real, join(home, '.claude', 'projects', '-linked'));
    assert.equal(readContext({ home, sessionId: SID }), 77);
  });
  it('reads the last call back through a very long last line of another kind (several blocks of a reader)', () => {
    newHome();
    const filler = { type: 'user', timestamp: iso(5), message: { role: 'user', content: [{ type: 'tool_result', content: 'é'.repeat(300 * 1024) }] } };
    put(`${SID}.jsonl`, [assistant('m1', 1, { input: 4, cacheRead: 38 }), filler]);
    assert.equal(readContext({ home, sessionId: SID }), 42);
  });
  it('reads a last call whose line is longer than a block and holds multi-byte characters', () => {
    newHome();
    const big = assistant('m2', 2, { input: 3, cacheRead: 6 });
    big['message']['content'] = [{ type: 'text', text: '日本語é'.repeat(30_000) }];
    // No line break after the last line: its first block holds no line break at all.
    put(`${SID}.jsonl`, toText([assistant('m1', 1, { input: 1 }), big]).trimEnd());
    assert.equal(readContext({ home, sessionId: SID }), 9);
  });
  it('finds a call that sits at the very start of a file of several megabytes', () => {
    newHome();
    const padding = [];
    for (let i = 0; i < 20_000; i++) padding.push(JSON.stringify(user(10 + i, { message: { role: 'user', content: 'x'.repeat(150) } })));
    put(`${SID}.jsonl`, [assistant('m1', 1, { input: 31 }), ...padding]);
    assert.equal(readContext({ home, sessionId: SID }), 31);
  });
  it('never reads the tail of a line, cut by the edge of a block, as a line of its own', () => {
    newHome();
    const BLOCK = 64 * 1024;
    // The last line has no line break and is not JSON as a whole (a stray character before an object). The object is exactly
    // one block long: the first block that is read holds nothing else, and parses by itself.
    const last = assistant('m2', 2, { input: 900 });
    last['message']['content'] = [{ type: 'text', text: '' }];
    const bare = JSON.stringify(last).length;
    last['message']['content'][0]['text'] = 'p'.repeat(BLOCK - bare);
    const tail = JSON.stringify(last);
    assert.equal(Buffer.byteLength(tail), BLOCK, 'the fixture is what it says');
    assert.equal(lastContext(tail), 900, 'alone it is a call');
    put(`${SID}.jsonl`, `${toText([assistant('m1', 1, { input: 8 })])}x${tail}`);
    assert.equal(readContext({ home, sessionId: SID }), 8);
  });
  it('answers with the call before a last line that is being written (cut in the middle)', () => {
    newHome();
    const whole = JSON.stringify(assistant('m2', 2, { input: 500 }));
    put(`${SID}.jsonl`, `${toText([assistant('m1', 1, { input: 8 })])}${whole.slice(0, 80)}`);
    assert.equal(readContext({ home, sessionId: SID }), 8);
  });
  it('is null when the only line of the file is cut', () => {
    newHome();
    put(`${SID}.jsonl`, JSON.stringify(assistant('m1', 1, { input: 500 })).slice(0, 70));
    assert.equal(readContext({ home, sessionId: SID }), null);
  });
});

describe('readSession: the main transcript and its sub-agents', () => {
  const SUB = `${SID}/subagents`;

  it('gathers the calls of the main file and of the sub-agent files, nested folders included', () => {
    newHome();
    const main = put(`${SID}.jsonl`, [user(0), assistant('m1', 1, { input: 10, model: 'model-a' })]);
    const a1 = put(`${SUB}/agent-a1.jsonl`, [assistant('a1x', 2, { input: 20, model: 'model-b', extra: { isSidechain: true } })]);
    const a2 = put(`${SUB}/workflows/agent-a2.jsonl`, [assistant('a2x', 9, { input: 30, model: 'model-b', extra: { isSidechain: true } })]);
    const session = readSession({ home, sessionId: SID });
    assert.deepEqual(session['files'], [main, a1, a2]);
    assert.deepEqual(session['calls'].map((call) => call['key']).sort(), ['a1x', 'a2x', 'm1']);
    assert.equal(session['firstMs'], ms(0));
    assert.equal(session['lastMs'], ms(9));
  });
  it('ignores what is not a .jsonl file under the sub-agents folder, and the .jsonl files outside it', () => {
    newHome();
    put(`${SID}.jsonl`, [assistant('m1', 1, { input: 1 })]);
    put(`${SUB}/agent-a1.meta.json`, JSON.stringify({ agentType: 'x' }));
    put(`${SUB}/notes.txt`, 'text');
    put(`${SID}/other/stray.jsonl`, [assistant('stray', 5, { input: 99 })]);
    put('another-session.jsonl', [assistant('foreign', 5, { input: 99 })]);
    put(`another-session/subagents/agent-z.jsonl`, [assistant('foreign2', 5, { input: 99 })]);
    const session = readSession({ home, sessionId: SID });
    assert.deepEqual(session['calls'].map((call) => call['key']), ['m1']);
    assert.equal(session['files'].length, 1);
  });
  it('counts a message that sits in several files once, with the tokens and the time of its earliest copy', () => {
    newHome();
    put(`${SID}.jsonl`, [assistant('shared', 30, { input: 111 }), assistant('only-main', 31, { input: 1 })]);
    put(`${SUB}/agent-a1.jsonl`, [assistant('shared', 20, { input: 222, extra: { isSidechain: true } })]);
    put(`${SUB}/agent-a2.jsonl`, [assistant('shared', 40, { input: 333, extra: { isSidechain: true } })]);
    const session = readSession({ home, sessionId: SID });
    const shared = session['calls'].filter((call) => call['key'] === 'shared');
    assert.equal(shared.length, 1);
    assert.equal(shared[0]['input'], 222);
    assert.equal(shared[0]['ts'], iso(20));
    assert.equal(session['calls'].length, 2);
  });
  it('takes the first and last time over every file', () => {
    newHome();
    put(`${SID}.jsonl`, [user(100), assistant('m1', 110, { input: 1 })]);
    put(`${SUB}/agent-a1.jsonl`, [user(50, { isSidechain: true }), assistant('a1', 200, { input: 1, extra: { isSidechain: true } })]);
    const session = readSession({ home, sessionId: SID });
    assert.equal(session['firstMs'], ms(50));
    assert.equal(session['lastMs'], ms(200));
  });
  it('is null for a session that has no main transcript, even when a sub-agent folder is there', () => {
    newHome();
    put(`${SUB}/agent-a1.jsonl`, [assistant('a1', 1, { input: 1 })]);
    assert.equal(readSession({ home, sessionId: SID }), null);
  });
  it('is null when the main transcript holds no timestamped message', () => {
    newHome();
    put(`${SID}.jsonl`, [{ type: 'user', message: { content: 'no time' } }, 'garbage']);
    assert.equal(readSession({ home, sessionId: SID }), null);
    put(`${SID}.jsonl`, '');
    assert.equal(readSession({ home, sessionId: SID }), null);
  });
  it('is null, with ONE warning, when the session id sits in two folders', () => {
    newHome();
    put(`${SID}.jsonl`, [assistant('m1', 1, { input: 1 })], '-work-a');
    put(`${SID}.jsonl`, [assistant('m1', 1, { input: 1 })], '-work-b');
    const { seen, warn } = collector();
    assert.equal(readSession({ home, sessionId: SID, warn }), null);
    assert.equal(seen.length, 1);
    assert.match(seen[0], /^warning: /);
  });
  it('refuses a session id that is not [\\w-]+', () => {
    newHome();
    put(`${SID}.jsonl`, [assistant('m1', 1, { input: 1 })]);
    for (const bad of ['../x', 'a/b', '', undefined]) assert.equal(readSession({ home, sessionId: bad }), null, String(bad));
  });
  it('is null, and does not throw, for a main transcript that cannot be read', { skip: process.getuid?.() === 0 ? 'root reads everything' : false }, () => {
    newHome();
    const file = put(`${SID}.jsonl`, [assistant('m1', 1, { input: 1 })]);
    chmodSync(file, 0o000);
    try {
      assert.equal(readSession({ home, sessionId: SID }), null);
    } finally {
      chmodSync(file, 0o600);
    }
  });
  it('is null for a main transcript that is a folder', () => {
    newHome();
    mkdirSync(join(home, '.claude', 'projects', '-work-a', `${SID}.jsonl`), { recursive: true });
    assert.equal(readSession({ home, sessionId: SID }), null);
  });
});
