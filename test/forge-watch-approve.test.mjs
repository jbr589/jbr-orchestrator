import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  caller, fixture, head, jsonLines, mr, mrPath, nextHead, pr, prPath, registryEvent, response, scripts, targets, writeArgs,
} from './fixtures/forge-watch/r3.mjs';

const identity = { CLAUDE_CODE_SESSION_ID: caller };
const launched = registryEvent('launched', 'AGENT', { sessionId: caller, ref: caller.slice(0, 8) });
const args = (subscriber = ['--subscriber', 'ORCH'], forge = 'glab', sha = head) => (
  ['approve', ...targets(forge), '--sha', sha, ...subscriber]
);
const approvalOutput = /^!7 approved sha=aaaaaaaa watch=(w-[a-f0-9]{8})\n$/;

for (const [reason, setup] of [
  ['stale-head', (f) => f.routes({ [mrPath]: [response(mr('running', { diff_refs: { head_sha: nextHead } }))] })],
  ['approval-by-session', (f) => jsonLines(f.registry, [launched])],
  ['registry-unreadable', (f) => mkdirSync(f.registry, { recursive: true })],
  ['change-not-open', (f) => f.routes({ [mrPath]: [response(mr('running', { state: 'closed' }))] })],
  ['change-unreadable', (f) => f.routes({ [mrPath]: [response('not a change object')] })],
  ['arming-disabled', (f) => f.config(['other.example.test'])],
  ['arming-not-supported', (f) => f.routes({ [prPath]: [response(pr())] })],
  ['subscriber-missing', () => {}],
]) {
  test(`approve refuses ${reason} without writing`, (t) => {
    const f = fixture(t);
    f.config();
    f.routes({ [mrPath]: [response(mr())] });
    setup(f);
    const result = f.run(args(reason === 'subscriber-missing' ? [] : undefined, reason === 'arming-not-supported' ? 'gh' : 'glab'), { env: identity });
    assert.match(result.err, new RegExp(`\\b${reason}\\b`));
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
    assert.equal(existsSync(f.state), false, 'a refusal must not create watcher state');
    assert.deepEqual(f.calls().filter(writeArgs), []);
    if (['approval-by-session', 'registry-unreadable'].includes(reason)) assert.deepEqual(f.calls(), []);
  });
}

for (const [label, history, env, approvedBy] of [
  ['an absent journal does not veto an identified caller', null, identity, caller],
  ['an unrelated launch does not veto an unknown caller', [registryEvent('launched', 'OTHER', { sessionId: 'other-id' })], identity, caller],
  ['an unidentified caller is recorded as null', null, {}, null],
  ['the current orchestrator may approve even if launched', [launched, registryEvent('orchestrator', 'ORCH', { sessionId: caller })], identity, caller],
  ['a former orchestrator in the lineage may approve', [launched, registryEvent('orchestrator', 'OLD', { sessionId: caller }), registryEvent('orchestrator', 'ORCH')], identity, caller],
]) {
  test(`approve: ${label}; the forge receives only a read`, (t) => {
    const f = fixture(t);
    f.config();
    f.routes({ [mrPath]: [response(mr('success'))] });
    if (history) jsonLines(f.registry, history);
    const result = f.run(args(), { env });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, approvalOutput);
    const [, id] = approvalOutput.exec(result.out);
    const [{ ts, ...line }, ...rest] = f.lines('subscriptions.jsonl');
    assert.equal(new Date(ts).toISOString(), ts);
    assert.deepEqual(line, {
      v: 1, evt: 'subscribe', id, forge: 'glab', host: 'git.example.com', project: 'team/tool', change: 7,
      until: 'merged', subscriber: 'ORCH', action: 'arm', sha: head, approvedBy,
    });
    assert.deepEqual(rest, []);
    assert.equal(f.calls().filter((argv) => argv.includes(mrPath)).length, 1);
    assert.deepEqual(f.calls().filter(writeArgs), []);
    assert.deepEqual(f.lines('actions.jsonl'), []);
  });
}

test('approve checks the latest launch of the caller rather than an older launch with an orchestrator name', (t) => {
  const f = fixture(t);
  f.config();
  f.routes({ [mrPath]: [response(mr())] });
  jsonLines(f.registry, [
    { ...launched, name: 'OLD' }, registryEvent('orchestrator', 'OLD', { sessionId: 'other-id' }), launched,
  ]);
  const result = f.run(args(), { env: identity });
  assert.match(result.err, /approval-by-session/);
  assert.equal(result.code, 1);
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(f.lines('subscriptions.jsonl'), []);
});

for (const [label, flags, hint] of [
  ['missing SHA', [...targets(), '--subscriber', 'ORCH'], /--sha/],
  ['short SHA', args(undefined, 'glab', 'short').slice(1), /sha/i],
  ['extra positional', [...args().slice(1), 'extra'], /argument|positional/i],
  ['invalid change', args().slice(1).map((value) => value === '7' ? '0' : value), /change/i],
  ['invalid project', args().slice(1).map((value) => value === 'team/tool' ? 'bad' : value), /project/i],
  ['invalid subscriber', args(['--subscriber', 'a\nb']).slice(1), /subscriber/i],
  ['missing host', args().slice(1).filter((value) => !['--host', 'git.example.com'].includes(value)), /host/i],
]) {
  test(`approve usage: ${label} is rejected before any forge call`, (t) => {
    const f = fixture(t);
    f.config();
    const result = f.run(['approve', ...flags]);
    assert.doesNotMatch(result.err, /unknown command/);
    assert.equal(result.code, 4, result.err);
    assert.match(result.err, hint);
    assert.equal(result.out, '');
    assert.deepEqual(f.calls(), []);
    assert.deepEqual(f.lines('subscriptions.jsonl'), []);
  });
}

test('approve defaults to the last orchestrator address', (t) => {
  const f = fixture(t);
  f.config();
  f.routes({ [mrPath]: [response(mr())] });
  jsonLines(f.registry, [registryEvent('orchestrator', 'OLD'), registryEvent('orchestrator', 'CURRENT')]);
  const result = f.run(args([]));
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, approvalOutput);
  assert.equal(f.lines('subscriptions.jsonl')[0]?.subscriber, 'CURRENT');
});

test('approve is idempotent on a SHA but assigns a new id on a newly reviewed head', (t) => {
  const f = fixture(t);
  f.config();
  f.routes({ [mrPath]: [response(mr())] });
  const first = f.run(args());
  const repeat = f.run(args());
  assert.equal(first.code, 0, first.err);
  assert.equal(repeat.code, 0, repeat.err);
  assert.match(first.out, approvalOutput);
  assert.equal(repeat.out, first.out);
  assert.equal(f.lines('subscriptions.jsonl').length, 1);

  f.routes({ [mrPath]: [response(mr('running', { diff_refs: { head_sha: nextHead } }))] });
  const next = f.run(args(undefined, 'glab', nextHead));
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /^!7 approved sha=bbbbbbbb watch=w-[a-f0-9]{8}\n$/);
  assert.notEqual(f.lines('subscriptions.jsonl')[0]?.id, f.lines('subscriptions.jsonl').at(-1)?.id);
  assert.equal(f.lines('subscriptions.jsonl').at(-1)?.sha, nextHead);
  assert.deepEqual(f.calls().filter(writeArgs), []);
});

test('approve warns but succeeds when watcher code is newer than the running code in the heartbeat', (t) => {
  const f = fixture(t);
  const copy = join(f.root, 'scripts');
  cpSync(scripts, copy, { recursive: true, preserveTimestamps: true });
  const script = join(copy, 'forge-watch.mjs');
  f.config();
  f.routes({ [mrPath]: [response(mr())] });
  const started = f.run(['serve', '--rounds', '1'], { script });
  assert.equal(started.code, 0, started.err);
  const newer = new Date(Date.now() + 60_000);
  for (const path of [script, join(copy, 'lib', 'forge-watch-io.mjs'), join(copy, 'lib', 'forge-watch-core.mjs')]) {
    utimesSync(path, newer, newer);
  }
  const result = f.run(args(), { script });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, approvalOutput);
  assert.match(result.err, /(?:warn|warning).*?(?:stale|restart|modified)/i);
  assert.deepEqual(f.calls().filter(writeArgs), []);
});

test('approve works without a stale-code warning when the heartbeat has no code identity', (t) => {
  const f = fixture(t);
  f.config();
  f.routes({ [mrPath]: [response(mr())] });
  const now = new Date();
  jsonLines(f.file('heartbeat.json'), [{ v: 1, ts: now.toISOString(), next: new Date(+now + 30_000).toISOString(), state: 'ok', pid: 123 }]);
  const result = f.run(args());
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, approvalOutput);
  assert.doesNotMatch(result.err, /stale|restart|modified/i);
});

test('the harness adapter returns a caller id or null without throwing', async () => {
  const { adapterFor } = await import('../scripts/lib/harness/index.mjs');
  const adapter = adapterFor('claude-code');
  assert.equal(typeof adapter?.callerSessionId, 'function');
  assert.equal(adapter.callerSessionId(identity), caller);
  for (const input of [{}, null, undefined, { CLAUDE_CODE_SESSION_ID: '' }]) {
    assert.equal(adapter.callerSessionId(input), null);
  }
});
