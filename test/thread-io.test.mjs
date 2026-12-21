// Judges of the files of the thread: scripts/lib/thread-io.mjs
//
// The thread lives under <state>/thread/ (the state root is MAGCC_STATE_DIR, else $XDG_STATE_HOME/jbr-orchestrator, else
// ~/.local/state/jbr-orchestrator). Contract fixed here:
//
//   threadPaths(env)  { directory, thread, previous, lock, cursors, presence, deliveries }
//                     thread.jsonl, thread.jsonl.1 (the previous generation), thread.lock, cursors/, presence/, deliveries.jsonl
//   appendLine(paths, record, { env })
//                     takes thread.lock (leaf lock: nothing else is taken while it is held), forces the folder to 0700 and the file
//                     to 0600 even when they exist with other modes, refuses a symbolic link, writes ONE line with one write;
//                     when `size + line` is over the threshold (2 MiB; MAGCC_THREAD_TEST_ROTATE_BYTES in the judges) the file is
//                     renamed thread.jsonl.1 (the older generation is replaced) and the line opens a new thread.jsonl
//   lock              { pid, ts }; a lock whose pid is dead, or older than 30 s, is taken over; a live lock makes the call wait
//                     (2 s; MAGCC_THREAD_TEST_LOCK_WAIT_MS in the judges) and then refuse with the code thread-busy
//   readThread        both generations, oldest first, bad lines dropped with a WARN, nothing cast
//   readSince(paths, cursor)  { records, warnings, cursor } ; a cursor is { identity: '<dev>:<ino>', offset }: it follows the file
//                     when it was rotated (finish the previous generation from the offset, then the new file from 0); a cursor that
//                     matches none of the two generations reads both from the start with `WARN thread: cursor older than the retained
//                     generations`; only complete lines count
//   loadCursor / saveCursor   cursors/<address>.json, mode 0600, replaced by a rename; an unreadable cursor is null with a WARN
//   writePresence / readPresence  presence/<address>.json { schema, address, session_id, pid, since }: a second live writer is
//                     refused with already-waiting, a presence whose pid is dead is nothing
//   appendDelivery / deliveryState  deliveries.jsonl, one line { schema, ts, id, to, session_id, state }, state: attempted|sent|failed
//
// The lines written here are literal records: the judges of this file do not depend on the validation of thread-core.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { deadPid, loadExports, scratch, threadRecord } from './fixtures/messaging/kit.mjs';

const IO = 'scripts/lib/thread-io.mjs';
const io = (names) => loadExports(IO, names);
const mode = (file) => statSync(file).mode & 0o777;
const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const envOf = (ctx, extra = {}) => ({ MAGCC_STATE_DIR: ctx.state, HOME: ctx.home, ...extra });
const withPaths = async (ctx, extra) => {
  const m = await io(['threadPaths', 'appendLine']);
  return { m, env: envOf(ctx, extra), paths: m.threadPaths(envOf(ctx, extra)) };
};
const record = (n, body = `line ${n}`) => threadRecord({ id: `f-${String(n).padStart(16, '0')}`, body });

describe('thread-io: where things are', () => {
  it('puts the thread under <state root>/thread, the root being MAGCC_STATE_DIR first, then XDG_STATE_HOME/jbr-orchestrator, then ~/.local/state/jbr-orchestrator', async (t) => {
    const ctx = scratch(t);
    const { threadPaths } = await io(['threadPaths']);
    const expected = (root) => ({
      directory: join(root, 'thread'), thread: join(root, 'thread', 'thread.jsonl'), previous: join(root, 'thread', 'thread.jsonl.1'),
      lock: join(root, 'thread', 'thread.lock'), cursors: join(root, 'thread', 'cursors'), presence: join(root, 'thread', 'presence'),
      deliveries: join(root, 'thread', 'deliveries.jsonl'),
    });
    assert.deepEqual(threadPaths({ MAGCC_STATE_DIR: ctx.state, XDG_STATE_HOME: '/elsewhere', HOME: ctx.home }), expected(ctx.state));
    assert.deepEqual(threadPaths({ XDG_STATE_HOME: join(ctx.root, 'xdg'), HOME: ctx.home }), expected(join(ctx.root, 'xdg', 'jbr-orchestrator')));
    assert.deepEqual(threadPaths({ HOME: ctx.home }), expected(join(ctx.home, '.local', 'state', 'jbr-orchestrator')));
  });
});

describe('thread-io: appending a line', () => {
  it('writes one line, creates the folder 0700 and the file 0600, and forces those modes on a folder and a file that exist with other modes', async (t) => {
    const ctx = scratch(t);
    const { m, env, paths } = await withPaths(ctx);
    m.appendLine(paths, record(1), { env });
    assert.deepEqual(lines(paths.thread).map((r) => r.id), [record(1).id]);
    assert.equal(mode(paths.directory), 0o700);
    assert.equal(mode(paths.thread), 0o600);
    chmodSync(paths.directory, 0o755);
    chmodSync(paths.thread, 0o644);
    m.appendLine(paths, record(2), { env });
    assert.equal(mode(paths.directory), 0o700, 'the folder is brought back to 0700');
    assert.equal(mode(paths.thread), 0o600, 'the file is brought back to 0600');
    assert.equal(lines(paths.thread).length, 2);
    assert.equal(existsSync(paths.lock), false, 'the lock is released');
  });

  it('refuses a thread file that is a symbolic link, and leaves the target of the link alone', async (t) => {
    const ctx = scratch(t);
    const { m, env, paths } = await withPaths(ctx);
    mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
    const target = join(ctx.root, 'elsewhere.jsonl');
    writeFileSync(target, 'untouched\n');
    symlinkSync(target, paths.thread);
    assert.throws(() => m.appendLine(paths, record(1), { env }));
    assert.equal(readFileSync(target, 'utf8'), 'untouched\n');
    assert.ok(lstatSync(paths.thread).isSymbolicLink());
  });

  it('takes over a lock whose owner is dead, and one that is older than 30 seconds, but never a live recent one', async (t) => {
    const ctx = scratch(t);
    const { m, env, paths } = await withPaths(ctx, { MAGCC_THREAD_TEST_LOCK_WAIT_MS: '150' });
    mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
    writeFileSync(paths.lock, JSON.stringify({ pid: deadPid(), ts: new Date().toISOString() }));
    m.appendLine(paths, record(1), { env });
    assert.equal(lines(paths.thread).length, 1, 'orphan lock: the line is written');
    assert.equal(existsSync(paths.lock), false);
    writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, ts: new Date(Date.now() - 31_000).toISOString() }));
    m.appendLine(paths, record(2), { env });
    assert.equal(lines(paths.thread).length, 2, 'a lock older than 30 s is taken over even if its pid answers');
    writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }));
    assert.throws(() => m.appendLine(paths, record(3), { env }), (error) => error?.code === 'thread-busy');
    assert.equal(lines(paths.thread).length, 2, 'nothing was written under a live lock');
    assert.ok(existsSync(paths.lock), 'the live lock of somebody else is not removed');
  });

  it('rotates when the line would take the file over the threshold: the file becomes thread.jsonl.1, the line opens a new one, no line is lost', async (t) => {
    const ctx = scratch(t);
    const { m, env, paths } = await withPaths(ctx, { MAGCC_THREAD_TEST_ROTATE_BYTES: '1500' });
    const size = Buffer.byteLength(JSON.stringify(record(1, 'x'.repeat(300))) + '\n');
    const perFile = Math.floor(1500 / size);
    for (let n = 1; n <= perFile; n += 1) m.appendLine(paths, record(n, 'x'.repeat(300)), { env });
    assert.equal(existsSync(paths.previous), false, 'not yet over the threshold');
    m.appendLine(paths, record(perFile + 1, 'x'.repeat(300)), { env });
    assert.equal(lines(paths.previous).length, perFile, 'the full file became the previous generation');
    assert.deepEqual(lines(paths.thread).map((r) => r.id), [record(perFile + 1).id]);
    assert.equal(mode(paths.previous), 0o600);
    const { readThread } = await io(['readThread']);
    assert.deepEqual(readThread(paths).records.map((r) => r.id), Array.from({ length: perFile + 1 }, (_, i) => record(i + 1).id), 'oldest first, nothing lost');
  });

  it('replaces the previous generation at the second rotation: only one generation of history is kept', async (t) => {
    const ctx = scratch(t);
    const { m, env, paths } = await withPaths(ctx, { MAGCC_THREAD_TEST_ROTATE_BYTES: '600' });
    for (let n = 1; n <= 12; n += 1) m.appendLine(paths, record(n, 'y'.repeat(150)), { env });
    const { readThread } = await io(['readThread']);
    const ids = readThread(paths).records.map((r) => r.id);
    assert.ok(ids.length < 12 && ids.length >= 2, `older generations are dropped (${ids.length} kept)`);
    assert.equal(ids.at(-1), record(12).id);
    assert.deepEqual(ids, ids.slice().sort(), 'still in order');
    assert.equal(existsSync(`${paths.previous}.1`), false, 'there is never a third file');
  });
});

describe('thread-io: reading', () => {
  it('drops with a WARN the lines outside the closed vocabulary and keeps the others in order, without casting', async (t) => {
    const ctx = scratch(t);
    const { m, env, paths } = await withPaths(ctx);
    m.appendLine(paths, record(1), { env });
    writeFileSync(paths.thread, readFileSync(paths.thread, 'utf8')
      + `${JSON.stringify(threadRecord({ id: 'f-00000000000000aa', kind: 'SHOUT' }))}\n`
      + `${JSON.stringify(threadRecord({ id: 'f-00000000000000ab', harness: 'codex' }))}\n`
      + '{not json\n');
    m.appendLine(paths, record(2), { env });
    const { readThread } = await io(['readThread']);
    const { records, warnings } = readThread(paths);
    assert.deepEqual(records.map((r) => r.id), [record(1).id, record(2).id]);
    assert.equal(warnings.length, 3);
    for (const warning of warnings) assert.match(warning, /^WARN thread: /);
  });

  it('reads from a cursor only what is new, and does not take a line that is still being written', async (t) => {
    const ctx = scratch(t);
    const { m, env, paths } = await withPaths(ctx);
    const { readSince } = await io(['readSince']);
    m.appendLine(paths, record(1), { env });
    m.appendLine(paths, record(2), { env });
    const first = readSince(paths, null);
    assert.deepEqual(first.records.map((r) => r.id), [record(1).id, record(2).id]);
    m.appendLine(paths, record(3), { env });
    writeFileSync(paths.thread, `${readFileSync(paths.thread, 'utf8')}{"schema":1,"id":"f-0000000000`);
    const second = readSince(paths, first.cursor);
    assert.deepEqual(second.records.map((r) => r.id), [record(3).id], 'only the complete new line');
    assert.deepEqual(readSince(paths, second.cursor).records, [], 'and nothing is read twice');
  });

  it('follows a cursor across a rotation: the end of the previous generation first, then the new file, nothing missed and nothing twice', async (t) => {
    const ctx = scratch(t);
    const size = Buffer.byteLength(`${JSON.stringify(record(1, 'z'.repeat(250)))}\n`);
    // Three lines fit in a file: the fourth one rotates.
    const { m, env, paths } = await withPaths(ctx, { MAGCC_THREAD_TEST_ROTATE_BYTES: String(size * 3 + 10) });
    const { readSince } = await io(['readSince']);
    m.appendLine(paths, record(1, 'z'.repeat(250)), { env });
    m.appendLine(paths, record(2, 'z'.repeat(250)), { env });
    const seen = readSince(paths, null);
    assert.equal(seen.records.length, 2);
    for (let n = 3; n <= 5; n += 1) m.appendLine(paths, record(n, 'z'.repeat(250)), { env });
    assert.ok(existsSync(paths.previous), 'a rotation happened');
    const next = readSince(paths, seen.cursor);
    assert.deepEqual(next.records.map((r) => r.id), [3, 4, 5].map((n) => record(n).id));
    assert.deepEqual(next.warnings, []);
  });

  it('warns when the cursor is older than the retained generations, and then reads both generations from their start', async (t) => {
    const ctx = scratch(t);
    const size = Buffer.byteLength(`${JSON.stringify(record(1, 'w'.repeat(250)))}\n`);
    // Two lines fit in a file: the third and the fifth rotate, so the file of the first line is no longer one of the two generations.
    const { m, env, paths } = await withPaths(ctx, { MAGCC_THREAD_TEST_ROTATE_BYTES: String(size * 2 + 10) });
    const { readSince } = await io(['readSince']);
    m.appendLine(paths, record(1, 'w'.repeat(250)), { env });
    const old = readSince(paths, null).cursor;
    // A hard link keeps the first file alive, so that the file system cannot give its inode number to a later generation.
    linkSync(paths.thread, join(ctx.root, 'first-generation'));
    for (let n = 2; n <= 5; n += 1) m.appendLine(paths, record(n, 'w'.repeat(250)), { env });
    const behind = readSince(paths, old);
    assert.ok(behind.warnings.includes('WARN thread: cursor older than the retained generations'), behind.warnings.join('|'));
    const ids = behind.records.map((r) => r.id);
    assert.deepEqual(ids, [3, 4, 5].map((n) => record(n).id), 'both retained generations, oldest first');
    assert.ok(!ids.includes(record(1).id), 'the line that was rotated out is lost, and the warning says so');
  });
});

describe('thread-io: cursors, presence, deliveries', () => {
  it('saves a cursor 0600 by rename and loads it back; an unreadable cursor is null with a WARN', async (t) => {
    const ctx = scratch(t);
    const { m, paths } = await withPaths(ctx);
    const { saveCursor, loadCursor } = await io(['saveCursor', 'loadCursor']);
    assert.equal(loadCursor(paths, 'S2'), null, 'no cursor yet');
    saveCursor(paths, 'S2', { identity: '12:34', offset: 99 });
    const file = join(paths.cursors, 'S2.json');
    assert.equal(mode(file), 0o600);
    assert.equal(mode(paths.cursors), 0o700);
    const loaded = loadCursor(paths, 'S2');
    assert.deepEqual([loaded.subscriber, loaded.identity, loaded.offset], ['S2', '12:34', 99]);
    assert.equal(m !== undefined, true);
    writeFileSync(file, 'garbage');
    assert.equal(loadCursor(paths, 'S2'), null);
  });

  it('refuses a second live waiter for the same address, takes over a presence whose pid is dead, and reads only a live one', async (t) => {
    const ctx = scratch(t);
    const { paths } = await withPaths(ctx);
    const { writePresence, readPresence } = await io(['writePresence', 'readPresence']);
    const release = writePresence(paths, { address: 'S2', session_id: 'sid-2', pid: process['pid'] });
    assert.equal(readPresence(paths, 'S2').session_id, 'sid-2');
    assert.equal(mode(join(paths.presence, 'S2.json')), 0o600);
    assert.throws(() => writePresence(paths, { address: 'S2', session_id: 'sid-2', pid: process.ppid }), (error) => error?.code === 'already-waiting');
    release();
    release();
    assert.equal(readPresence(paths, 'S2'), null, 'released');
    writeFileSync(join(paths.presence, 'S2.json'), JSON.stringify({ schema: 1, address: 'S2', session_id: 'sid-2', pid: deadPid(), since: new Date().toISOString() }));
    assert.equal(readPresence(paths, 'S2'), null, 'a dead waiter is nobody');
    const again = writePresence(paths, { address: 'S2', session_id: 'sid-2b', pid: process['pid'] });
    assert.equal(readPresence(paths, 'S2').session_id, 'sid-2b');
    again();
  });

  it('records the delivery of a message by recipient and gives the last state: none, attempted, sent or failed', async (t) => {
    const ctx = scratch(t);
    const { paths } = await withPaths(ctx);
    const { appendDelivery, deliveryState } = await io(['appendDelivery', 'deliveryState']);
    const id = 'f-00000000000000c1';
    assert.equal(deliveryState(paths, id, 'S3'), 'none');
    appendDelivery(paths, { id, to: 'S3', session_id: 'sid-3', state: 'attempted' });
    assert.equal(deliveryState(paths, id, 'S3'), 'attempted');
    appendDelivery(paths, { id, to: 'S3', session_id: 'sid-3', state: 'sent' });
    appendDelivery(paths, { id, to: 'S5', session_id: 'sid-5', state: 'failed' });
    assert.equal(deliveryState(paths, id, 'S3'), 'sent');
    assert.equal(deliveryState(paths, id, 'S5'), 'failed');
    const stored = lines(paths.deliveries);
    assert.equal(stored.length, 3);
    assert.deepEqual(Object.keys(stored[0]).sort(), ['id', 'schema', 'session_id', 'state', 'to', 'ts']);
    assert.equal(mode(paths.deliveries), 0o600);
  });
});
