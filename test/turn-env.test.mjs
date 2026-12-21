// Judges of the environment of the child of a turn: scripts/lib/turn-io.mjs, reached by `reply`, `write` and `deliver` of `sessions.mjs`
// (the monitor runs `deliver` as a child, so it goes through the same start).
//
// The caller of these verbs is the orchestrator: its environment holds CLAUDE_CODE_SESSION_ID. The turn of an OpenCode session must
// not inherit it, or the turn would be found as that Claude session (the orchestrator, `S0`) before its worktree is looked at.
// The fake turn (fixtures/messaging/fake-turn.mjs) records the CLAUDE_CODE_SESSION_ID it received in $FAKE_TURN_ENV_LOG.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import {
  SID, adapterEnv, castJournal, loadExports, readJsonLines, runVerb, scratch, textFile, threadRecord, until, writeThreadFile,
} from './fixtures/messaging/kit.mjs';

const asOrch = { CLAUDE_CODE_SESSION_ID: SID.orch };
const cast = (t) => {
  const ctx = scratch(t, 'turnenv');
  castJournal(ctx);
  return ctx;
};
const envLog = (ctx) => join(ctx.root, 'turn-env.jsonl');
const withEnvLog = (ctx) => ({ ...asOrch, ...adapterEnv(ctx, 'with-turn', { FAKE_TURN_ENV_LOG: envLog(ctx) }) });
const received = async (ctx) => {
  assert.ok(await until(() => readJsonLines(envLog(ctx)).length > 0), 'the turn was started and recorded its environment');
  return readJsonLines(envLog(ctx));
};

describe('the environment of a turn', () => {
  it('reply: the turn does not inherit the session id of the caller', async (t) => {
    const ctx = cast(t);
    const r = runVerb(ctx, ['reply', '--name', 'THREE', '--file', textFile(ctx, 'a.txt', 'rebase first')], { env: withEnvLog(ctx) });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(await received(ctx), [{ sessionId: SID.s3, claudeSessionId: null }]);
  });

  it('write: the turn does not inherit the session id of the caller', async (t) => {
    const ctx = cast(t);
    const r = runVerb(ctx, ['write', '--name', 'THREE', '--file', textFile(ctx, 'a.txt', 'long job')], { env: withEnvLog(ctx) });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(await received(ctx), [{ sessionId: SID.s3, claudeSessionId: null }]);
  });

  it('deliver (also the child of the monitor): the turn does not inherit the session id of the caller', async (t) => {
    const ctx = cast(t);
    const id = 'f-00000000000000e1';
    writeThreadFile(ctx, [threadRecord({ id, from: 'S1', session_id: SID.s1, to: ['S3'], body: 'hello three' })]);
    const r = runVerb(ctx, ['deliver', '--id', id, '--json'], { env: withEnvLog(ctx) });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(await received(ctx), [{ sessionId: SID.s3, claudeSessionId: null }]);
  });

  it('turnEnvironment drops every identity variable, keeps the others, and leaves its argument alone', async () => {
    const { turnEnvironment, SESSION_IDENTITY_VARIABLES } = await loadExports('scripts/lib/turn-io.mjs', ['turnEnvironment', 'SESSION_IDENTITY_VARIABLES']);
    const source = { PATH: '/bin', KEEP: 'yes', ...Object.fromEntries(SESSION_IDENTITY_VARIABLES.map((key) => [key, 'x'])) };
    const clean = turnEnvironment(source);
    for (const key of SESSION_IDENTITY_VARIABLES) assert.equal(key in clean, false, key);
    assert.equal(clean.KEEP, 'yes');
    assert.equal(clean.PATH, '/bin');
    assert.ok(SESSION_IDENTITY_VARIABLES.every((key) => key in source), 'the argument is not modified');
    assert.ok(SESSION_IDENTITY_VARIABLES.includes('CLAUDE_CODE_SESSION_ID'));
  });
});
