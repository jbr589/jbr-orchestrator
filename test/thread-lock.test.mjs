// Judge of the append lock of the thread, across processes: scripts/lib/thread-io.mjs `appendLine`.
//
// N child processes (fixtures/messaging/append-child.mjs) start together and each appends many lines, with a rotation threshold set
// so that the file rotates exactly once on the way (the older generation is replaced at a SECOND rotation, so the threshold leaves room:
// every line must still be there, in one of the two generations). Under the lock the rotation is decided by one writer at a time. Without
// it, two writers can both see the file over the threshold and both rename it (the second one hides the older generation, or fails on a
// file that is gone), and lines are lost.
//
// Scheduling note: the damage needs two writers inside the few microseconds between the size check and the rename, so WITHOUT the lock
// this judge is a statistical one (several rounds, see ROUNDS, to make a miss unlikely). WITH the lock it never fails.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadExports, scratch } from './fixtures/messaging/kit.mjs';

const CHILD = fileURLToPath(new URL('./fixtures/messaging/append-child.mjs', import.meta.url));
const WRITERS = 8;
const LINES = 60;
const ROUNDS = 8;

function runWriter(env, number) {
  const startAt = env.START_AT;
  const child = spawn(process.execPath, [CHILD, String(number), String(LINES), startAt], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, err })));
}

describe('thread-io: the append lock across processes', () => {
  it('loses no line when several processes append while the file rotates', async (t) => {
    const { threadPaths, readThread } = await loadExports('scripts/lib/thread-io.mjs', ['threadPaths', 'readThread']);
    const lost = [];
    const failures = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const ctx = scratch(t, 'lock');
      const lineBytes = Buffer.byteLength(JSON.stringify({
        schema: 1, id: 'f-0000000000000000', ts: new Date().toISOString(), from: 'S1', session_id: 'a1a1a1a1-0000-4000-8000-0000000000a1',
        harness: 'claude', writer: 'model', kind: 'MESSAGE', to: ['S2'], mr: null, sha: null, ci: null, child: null, proposal: null,
        relation: null, body: '0-00',
      })) + 1;
      const total = WRITERS * LINES * lineBytes;
      const env = {
        ...process.env, HOME: ctx.home, MAGCC_STATE_DIR: ctx.state, MAGCC_THREAD_TEST_ROTATE_BYTES: String(Math.floor(total * 0.6)),
        MAGCC_THREAD_TEST_LOCK_WAIT_MS: '20000', START_AT: String(Date.now() + 600),
      };
      const results = await Promise.all(Array.from({ length: WRITERS }, (_, number) => runWriter(env, number)));
      for (const result of results) if (result.code !== 0) failures.push(result.err.trim().split('\n')[0] || `exit ${result.code}`);
      const paths = threadPaths({ MAGCC_STATE_DIR: ctx.state, HOME: ctx.home });
      const { records } = readThread(paths);
      const found = new Set(records.map((record) => record.body));
      for (let number = 0; number < WRITERS; number += 1) {
        for (let n = 0; n < LINES; n += 1) if (!found.has(`${number}-${n}`)) lost.push(`${round}:${number}-${n}`);
      }
      assert.ok(existsSync(paths.previous), 'the file rotated once');
    }
    assert.deepEqual(failures, [], 'every writer ended without an error');
    assert.deepEqual(lost, [], `lines lost to the rotation: ${lost.length}`);
  });
});
