import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertPut, fixture, head, iso, jsonLines, mergePath, mergeSha, mr, mrPath, nextHead, pr, prPath, response,
  subscription, targets, writeArgs,
} from './fixtures/forge-watch/r3.mjs';

const approved = subscription({ action: 'arm', sha: head, approvedBy: null });
const alreadyArmed = mr('running', { merge_when_pipeline_succeeds: true });
const merged = mr('success', { state: 'merged', merge_commit_sha: mergeSha });
const detail = {
  'projects/team%2Ftool/pipelines/123/jobs*': [response([{ id: 8, name: 'verify', stage: 'test', status: 'failed' }])],
  'projects/team%2Ftool/pipelines/123/bridges*': [response([])],
};
const routes = (mrs, put = response(alreadyArmed)) => ({ [mrPath]: mrs.map((body) => response(body)), [mergePath]: [put], ...detail });

function daemonCase(t, table, sub = approved) {
  const f = fixture(t);
  f.config();
  f.seed([sub]);
  f.routes(table);
  return f;
}

function serve(f, rounds = 1) {
  const result = f.run(['serve', '--rounds', String(rounds)]);
  assert.equal(result.code, 0, result.err);
  return { ...result, writes: f.calls().filter(writeArgs) };
}

function verdict(f, expected, fields = {}, id = approved.id) {
  const lines = f.lines('journal.jsonl');
  assert.deepEqual(lines.map((line) => [line.id, line.verdict]), [[id, expected]]);
  for (const [key, value] of Object.entries(fields)) assert.deepEqual(lines[0][key], value, key);
}

function actionPairs(f) {
  const lines = f.lines('actions.jsonl');
  for (const line of lines) {
    const { http, ...required } = line;
    assert.deepEqual(Object.keys(required).sort(), ['gesture', 'id', 'result', 'sha', 'ts', 'v']);
    assert.ok(http == null || (Number.isInteger(http) && http >= 100 && http <= 599), `invalid HTTP status: ${http}`);
    assert.equal(line.v, 1);
    assert.equal(line.id, approved.id);
    assert.equal(line.sha, head);
    assert.equal(new Date(line.ts).toISOString(), line.ts);
  }
  return lines.map(({ gesture, result }) => [gesture, result]);
}

test('running head is armed by one SHA-bound PUT followed by a read-back, then watched until merged', (t) => {
  const f = daemonCase(t, routes([mr(), alreadyArmed, alreadyArmed, merged]));
  const { writes } = serve(f, 3);
  assert.equal(writes.length, 1);
  assertPut(writes[0]);
  const changeCalls = f.calls().filter((args) => args.includes(mrPath) || args.includes(mergePath));
  assert.deepEqual(changeCalls.map((args) => args.includes(mergePath) ? 'PUT' : 'GET'), ['GET', 'PUT', 'GET', 'GET', 'GET']);
  assert.deepEqual(actionPairs(f), [['arm', 'attempted'], ['arm', 'ok']]);
  verdict(f, 'merged', { action: 'arm', sha: mergeSha });
});

for (const [label, body] of [
  ['auto-merge already armed', alreadyArmed],
  ['auto_merge_enabled is true', mr('running', { auto_merge_enabled: true })],
  ['a locked merge request', mr('running', { state: 'locked' })],
]) {
  test(`approval waits without a write on ${label}`, (t) => {
    const f = daemonCase(t, routes([body, merged]));
    assert.deepEqual(serve(f).writes, []);
    assert.deepEqual(f.lines('journal.jsonl'), []);
    assert.deepEqual(f.lines('actions.jsonl'), []);
    assert.deepEqual(serve(f).writes, []);
    verdict(f, 'merged', { action: 'arm' });
  });
}

test('approval after green CI issues a direct merge PUT with the SHA and reads back merged', (t) => {
  const f = fixture(t);
  f.config();
  f.routes(routes([mr('success'), mr('success'), merged], response(merged)));
  const approval = f.run(['approve', ...targets(), '--sha', head, '--subscriber', 'ORCH']);
  assert.equal(approval.code, 0, approval.err);
  assert.match(approval.out, /^!7 approved sha=aaaaaaaa watch=w-[a-f0-9]{8}\n$/);
  assert.deepEqual(f.calls().filter(writeArgs), []);
  const { writes } = serve(f, 2);
  assert.equal(writes.length, 1);
  assertPut(writes[0], { arm: false });
  verdict(f, 'merged', { action: 'arm', sha: mergeSha }, f.lines('subscriptions.jsonl')[0].id);
  assert.equal(f.calls().filter((args) => args.includes(mrPath)).length, 3, 'approve, poll and read-back');
});

test('a failed direct merge can succeed on its one retry without a failure verdict', (t) => {
  const f = daemonCase(t, routes([mr('success'), mr('success'), mr('success'), merged], response({})));
  const { writes } = serve(f, 4);
  assert.equal(writes.length, 2);
  for (const args of writes) assertPut(args, { arm: false });
  assert.deepEqual(actionPairs(f), [['merge', 'attempted'], ['merge', 'unconfirmed'], ['merge', 'attempted'], ['merge', 'ok']]);
  verdict(f, 'merged', { action: 'arm' });
});

test('a different head wins over a red pipeline and never triggers a PUT', (t) => {
  const f = daemonCase(t, routes([mr('failed', { diff_refs: { head_sha: nextHead } })]));
  assert.deepEqual(serve(f).writes, []);
  verdict(f, 'head-changed', { action: 'arm' });
  const waited = f.run(['wait', approved.id, '--json']);
  assert.equal(waited.code, 1, waited.err);
  assert.equal(JSON.parse(waited.out).verdict, 'head-changed');
});

for (const [status, obstruction, cause] of [
  ['running', { has_conflicts: true }, 'conflict'],
  ['success', { detailed_merge_status: 'conflict' }, 'conflict'],
  [null, { detailed_merge_status: 'need_rebase' }, 'rebase-required'],
]) {
  test(`approval on a non-red head with ${cause} (${status}) never attempts a write`, (t) => {
    const f = daemonCase(t, routes([mr(status, obstruction)]));
    assert.deepEqual(serve(f).writes, []);
    verdict(f, 'conflict', { cause, sha: head, action: 'arm' });
    assert.deepEqual(f.lines('actions.jsonl'), []);
  });
}

test('queued pipelines at the approved SHA wait, then the running pipeline arms', (t) => {
  const waiting = ['created', 'waiting_for_resource', 'preparing', 'pending', 'scheduled'];
  const f = daemonCase(t, routes([...waiting.map((status) => mr(status)), mr(), alreadyArmed]));
  const result = serve(f, waiting.length);
  assert.deepEqual(result.writes, []);
  assert.doesNotMatch(result.err, /warn(?:ing)?.*pipeline status/i);
  assert.deepEqual(f.lines('journal.jsonl'), []);
  const next = serve(f);
  assert.equal(next.writes.length, 1);
  assertPut(next.writes[0]);
});

test('a red approved head keeps failed, with the first red job, even in conflict', (t) => {
  const f = daemonCase(t, routes([mr('failed', { has_conflicts: true })]));
  assert.deepEqual(serve(f).writes, []);
  verdict(f, 'failed', { action: 'arm', cause: 'job-failed', job: 'verify' });
});

test('canceled, skipped and manual approved pipelines stay failures with their own causes', (t) => {
  const f = fixture(t);
  f.config();
  for (const [index, status] of ['canceled', 'skipped', 'manual'].entries()) {
    f.seed([{ ...approved, id: `w-0000000${index}` }]);
    f.routes(routes([mr(status)]));
    assert.deepEqual(serve(f).writes, []);
    assert.deepEqual(f.lines('journal.jsonl').at(-1)?.verdict, 'failed');
    assert.equal(f.lines('journal.jsonl').at(-1)?.cause, status);
    assert.equal(f.lines('journal.jsonl').at(-1)?.action, 'arm');
  }
});

for (const [label, body] of [
  ['missing pipeline', mr(null)],
  ['pipeline on an older SHA', mr('failed', {}, { sha: nextHead })],
]) {
  test(`${label} gives no-pipeline on the third round, including after a restart`, (t) => {
    const f = daemonCase(t, routes([body]));
    assert.deepEqual(serve(f, 2).writes, []);
    assert.deepEqual(f.lines('journal.jsonl'), []);
    assert.deepEqual(actionPairs(f), [['no-pipeline', 'absent'], ['no-pipeline', 'absent']]);
    assert.deepEqual(serve(f, 2).writes, []);
    verdict(f, 'no-pipeline', { action: 'arm' });
    assert.equal(f.run(['wait', approved.id]).code, 1);
  });
}

test('a pipeline in between resets the consecutive absence counter', (t) => {
  const f = daemonCase(t, routes([mr(null), mr(null), mr('pending'), mr(null), mr(null), mr(null)]));
  assert.deepEqual(serve(f, 5).writes, []);
  assert.deepEqual(f.lines('journal.jsonl'), []);
  assert.ok(actionPairs(f).some(([gesture, result]) => gesture === 'pipeline-seen' && result === 'seen'));
  serve(f);
  verdict(f, 'no-pipeline');
});

test('unknown CI status warns and waits without spending an attempt', (t) => {
  const f = daemonCase(t, routes([mr('unknown-ci-status'), merged]));
  const first = serve(f);
  assert.match(first.err, /warn(?:ing)?.*unknown-ci-status/i);
  assert.deepEqual(first.writes, []);
  assert.deepEqual(f.lines('journal.jsonl'), []);
  assert.deepEqual(f.lines('actions.jsonl'), []);
  serve(f);
  verdict(f, 'merged', { action: 'arm' });
});

for (const [status, gesture, terminal] of [
  ['running', 'arm', 'arming-failed'],
  ['success', 'merge', 'merge-failed'],
]) {
  test(`unconfirmed ${gesture} has exactly one retry and no third PUT`, (t) => {
    const f = daemonCase(t, routes([mr(status)]));
    const result = serve(f, 5);
    assert.equal(result.writes.length, 2, result.err);
    for (const args of result.writes) assertPut(args, { arm: gesture === 'arm' });
    assert.deepEqual(actionPairs(f), [
      [gesture, 'attempted'], [gesture, 'unconfirmed'], [gesture, 'attempted'], [gesture, 'unconfirmed'],
    ]);
    verdict(f, terminal, { action: 'arm' });
    assert.equal(f.run(['wait', approved.id]).code, 1);
  });
}

test('HTTP refusal counts as a failure with its status and never permits a third PUT', (t) => {
  const f = daemonCase(t, routes([mr()], response({ message: 'denied' }, 403)));
  assert.equal(serve(f, 5).writes.length, 2);
  assert.deepEqual(actionPairs(f), [['arm', 'attempted'], ['arm', 'refused'], ['arm', 'attempted'], ['arm', 'refused']]);
  assert.deepEqual(f.lines('actions.jsonl').filter((line) => line.result === 'refused').map((line) => line.http), [403, 403]);
  verdict(f, 'arming-failed');
});

test('a PUT with no HTTP response still spends an attempt', (t) => {
  const f = daemonCase(t, routes([mr()], { code: 1, stdout: '', stderr: 'simulated failure' }));
  assert.equal(serve(f, 4).writes.length, 2);
  assert.deepEqual(actionPairs(f), [['arm', 'attempted'], ['arm', 'refused'], ['arm', 'attempted'], ['arm', 'refused']]);
  assert.ok(f.lines('actions.jsonl').every((line) => line.http == null));
  verdict(f, 'arming-failed');
});

for (const [kind, reply] of [['closed', response(mr('running', { state: 'closed', has_conflicts: true }))], ['not-found', response({}, 404)]]) {
  test(`closed or absent approvals retain the ${kind} verdict and action`, (t) => {
    const f = daemonCase(t, { [mrPath]: [reply] });
    assert.deepEqual(serve(f).writes, []);
    verdict(f, kind, { action: 'arm' });
  });
}

for (const [status, gesture, terminal] of [['running', 'arm', 'arming-failed'], ['success', 'merge', 'merge-failed']]) {
  test(`draft ${gesture} never writes to the forge but records two failed rounds`, (t) => {
    const f = daemonCase(t, routes([mr(status, { draft: true })]));
    assert.deepEqual(serve(f, 4).writes, []);
    assert.deepEqual(actionPairs(f), [[gesture, 'draft'], [gesture, 'draft']]);
    verdict(f, terminal);
  });
}

for (const [label, body, expected] of [['unarmed', mr(), 'arming-failed'], ['already armed', alreadyArmed, 'merged']]) {
  test(`restart counts an unfinished PUT, with the change ${label}`, (t) => {
    const f = daemonCase(t, routes(label === 'unarmed' ? [body] : [body, merged]));
    const unfinished = { v: 1, ts: iso(Date.now() - 1000), id: approved.id, gesture: 'arm', result: 'attempted', sha: head, http: null };
    jsonLines(f.file('actions.jsonl'), [unfinished]);
    const { writes } = serve(f, 4);
    assert.equal(writes.length, label === 'unarmed' ? 1 : 0);
    assert.deepEqual(f.lines('actions.jsonl')[0], unfinished);
    verdict(f, expected, { action: 'arm' });
    serve(f);
    assert.equal(f.calls().filter(writeArgs).length, writes.length);
    verdict(f, expected, { action: 'arm' });
  });
}

test('the write-ahead attempt is on disk at the instant a PUT leaves', async (t) => {
  const f = daemonCase(t, routes([mr(), alreadyArmed]));
  let atPut;
  const { writes } = await f.serve(routes([mr(), alreadyArmed]), {
    onExec(args) {
      if (writeArgs(args)) atPut = f.lines('actions.jsonl');
    },
  });
  assert.equal(writes.length, 1);
  assert.deepEqual(atPut?.map(({ id, gesture, result, sha }) => [id, gesture, result, sha]), [[approved.id, 'arm', 'attempted', head]]);
});

test('retry history for a different subscription or gesture does not spend the arming budget', (t) => {
  const f = daemonCase(t, routes([mr(), alreadyArmed]));
  const attempt = { v: 1, ts: iso(Date.now() - 1000), id: approved.id, gesture: 'arm', result: 'attempted', sha: head };
  const foreign = { ...attempt, id: 'w-0123abcd' };
  const otherGesture = { ...attempt, gesture: 'merge' };
  jsonLines(f.file('actions.jsonl'), [foreign, foreign, otherGesture, otherGesture]);
  const { writes } = serve(f);
  assert.equal(writes.length, 1);
  assertPut(writes[0]);
  assert.deepEqual(f.lines('journal.jsonl'), []);
});

test('two approvals for one change can cause only one PUT in a daemon round', (t) => {
  const f = daemonCase(t, routes([mr(), mr()]));
  f.seed([approved, { ...approved, id: 'w-0123abcd', subscriber: 'OTHER' }]);
  const { writes } = serve(f);
  assert.equal(writes.length, 1);
  assertPut(writes[0]);
  assert.equal(f.calls().filter((args) => args.includes(mrPath)).length, 2, 'one poll and one read-back');
});

test('removing the host from the allow-list before serving prevents any PUT', (t) => {
  const f = daemonCase(t, routes([mr('success')]));
  f.config(['other.example.test']);
  assert.deepEqual(serve(f, 3).writes, []);
  verdict(f, 'arming-disabled', { action: 'arm' });
  assert.deepEqual(f.lines('actions.jsonl'), []);
  assert.equal(f.run(['wait', approved.id]).code, 1);
});

test('arm immediately PUTs the running head, reads it back and subscribes without a daemon', (t) => {
  const f = daemonCase(t, routes([mr(), alreadyArmed]), subscription());
  const result = f.run(['arm', ...targets(), '--subscriber', 'ARM-CLIENT']);
  assert.equal(result.code, 0, result.err);
  const output = /^!7 armed sha=aaaaaaaa watch=(w-[a-f0-9]{8})\n$/.exec(result.out);
  assert.ok(output, result.out);
  const calls = f.calls();
  assert.equal(calls.length, 3);
  assert.ok(calls[0].includes(mrPath) && calls[2].includes(mrPath));
  assertPut(calls[1]);
  const row = f.lines('subscriptions.jsonl').find((line) => line.id === output[1]);
  assert.equal(row?.subscriber, 'ARM-CLIENT');
  assert.equal(row?.until, 'merged');
});

test('arm does not subscribe if the read-back is still open and unarmed', (t) => {
  const f = fixture(t);
  f.config();
  f.routes(routes([mr(), mr()]));
  const result = f.run(['arm', ...targets(), '--subscriber', 'ORCH']);
  assert.equal(result.code, 1, result.err);
  assert.equal(result.out, '');
  const calls = f.calls();
  assert.equal(calls.length, 3);
  assertPut(calls[1]);
  assert.ok(calls[2].includes(mrPath));
  assert.deepEqual(f.lines('subscriptions.jsonl'), []);
});

for (const [label, forge, table, reason] of [
  ['a green head', 'glab', routes([mr('success')]), 'precondition-not-met'],
  ['a running pipeline on an older head', 'glab', routes([mr('running', {}, { sha: nextHead })]), 'precondition-not-met'],
  ['a missing pipeline', 'glab', routes([mr(null)]), 'precondition-not-met'],
  ...['created', 'waiting_for_resource', 'preparing', 'pending', 'failed', 'canceled', 'skipped', 'manual', 'scheduled', 'outside-table']
    .map((status) => [`pipeline ${status}`, 'glab', routes([mr(status)]), 'precondition-not-met']),
  ['a GitHub change', 'gh', { [prPath]: [response(pr())] }, 'arming-not-supported'],
]) {
  test(`arm refuses ${label} without a subscription or a PUT`, (t) => {
    const f = fixture(t);
    f.config();
    f.routes(table);
    const result = f.run(['arm', ...targets(forge), '--subscriber', 'ORCH']);
    assert.match(result.err, new RegExp(reason));
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
    assert.deepEqual(f.calls().filter(writeArgs), []);
    assert.deepEqual(f.lines('subscriptions.jsonl'), []);
  });
}

test('arm resolves its default subscriber before sending a PUT and refuses when none is set', (t) => {
  const f = fixture(t);
  f.config();
  f.routes(routes([mr(), alreadyArmed]));
  const args = ['arm', ...targets()];
  const refused = f.run(args);
  assert.match(refused.err, /subscriber-missing/);
  assert.equal(refused.code, 1);
  assert.deepEqual(f.calls().filter(writeArgs), []);
  assert.deepEqual(f.lines('subscriptions.jsonl'), []);
});

test('a plain subscription to the same change never silently inherits approval', (t) => {
  const f = daemonCase(t, routes([mr(), alreadyArmed, merged]));
  const result = f.run(['subscribe', ...targets(), '--subscriber', approved.subscriber, '--until', 'merged']);
  assert.equal(result.code, 0, result.err);
  const plainId = result.out.trim();
  assert.match(plainId, /^w-[a-f0-9]{8}$/);
  assert.notEqual(plainId, approved.id);
  const { writes } = serve(f, 2);
  assert.equal(writes.length, 1);
  const plain = f.lines('journal.jsonl').find((line) => line.id === plainId);
  assert.equal(plain?.verdict, 'merged');
  assert.equal(Object.hasOwn(plain, 'action'), false);
  assert.equal(f.lines('journal.jsonl').find((line) => line.id === approved.id)?.action, 'arm');
});

test('plain subscriptions report conflict once per head without writing to the forge', (t) => {
  const f = daemonCase(t, routes([mr('running', { detailed_merge_status: 'conflict' })]), subscription());
  assert.deepEqual(serve(f, 3).writes, []);
  verdict(f, 'conflict', { cause: 'conflict', sha: head, action: undefined });
  const another = subscription({ id: 'w-01111111' });
  f.seed([subscription(), another]);
  f.routes(routes([mr('success', { diff_refs: { head_sha: nextHead }, detailed_merge_status: 'need_rebase' })]));
  assert.deepEqual(serve(f, 3).writes, []);
  assert.deepEqual(f.lines('journal.jsonl').map(({ id, verdict, cause, sha }) => [id, verdict, cause, sha]), [
    [approved.id, 'conflict', 'conflict', head], [another.id, 'conflict', 'rebase-required', nextHead],
  ]);
});

test('GitHub CONFLICTING produces conflict on a plain subscription without a write', (t) => {
  const f = daemonCase(t, {
    [prPath]: [response(pr({ mergeable: 'CONFLICTING' }))],
    [`repos/team/tool/commits/${head}/check-runs*`]: [response({ check_runs: [] })],
  }, subscription({ forge: 'gh' }));
  assert.deepEqual(serve(f, 2).writes, []);
  verdict(f, 'conflict', { cause: 'conflict', sha: head, action: undefined });
});

test('a detailed_merge_status outside the table warns once per daemon and is never cast to conflict', (t) => {
  const f = daemonCase(t, routes([mr('pending', { detailed_merge_status: 'unrecognized-detail' })]), subscription());
  const first = serve(f, 3);
  assert.equal(first.err.split('\n').filter((line) => /warn(?:ing)?.*unrecognized-detail/i.test(line)).length, 1, first.err);
  assert.deepEqual(f.lines('journal.jsonl'), []);
  assert.deepEqual(first.writes, []);
  assert.equal(serve(f, 2).err.split('\n').filter((line) => /warn(?:ing)?.*unrecognized-detail/i.test(line)).length, 1);
});

test('forged approval records are dropped rather than downgraded to plain subscriptions', async () => {
  const { readSubscriptionLine } = await import('../scripts/lib/forge-watch-core.mjs');
  for (const row of [{ ...approved, action: 'unknown-action' }, { ...approved, sha: 'not-a-sha' }]) {
    const result = readSubscriptionLine(JSON.stringify(row));
    assert.equal(result.value, null);
    assert.match(result.warnings.join('\n'), /warn(?:ing)?/i);
  }
});

test('an approval subscription round-trips and a plain subscription has no approval fields', async () => {
  const { readSubscriptionLine } = await import('../scripts/lib/forge-watch-core.mjs');
  const plain = subscription();
  assert.deepEqual(readSubscriptionLine(JSON.stringify(plain)), { value: plain, warnings: [] });
  assert.deepEqual(readSubscriptionLine(JSON.stringify(approved)), { value: approved, warnings: [] });
});

test('the journal preserves action arm and rejects a different action with a warning', async () => {
  const { readJournalLine } = await import('../scripts/lib/forge-watch-core.mjs');
  const { evt: _evt, approvedBy: _approvedBy, ...fields } = approved;
  const line = { ...fields, verdict: 'merged', sha: mergeSha, cause: null, url: null, job: null };
  assert.deepEqual(readJournalLine(JSON.stringify(line)), { value: line, warnings: [] });
  const unknown = readJournalLine(JSON.stringify({ ...line, action: 'future-action' }));
  assert.equal(unknown.value, null);
  assert.match(unknown.warnings.join('\n'), /warn(?:ing)?.*action/i);
});

test('the closed verdict and cause tables contain the public R3 values', async () => {
  const { VERDICTS, CAUSES } = await import('../scripts/lib/forge-watch-core.mjs');
  assert.deepEqual([...VERDICTS].sort(), [
    'merged', 'failed', 'closed', 'not-found', 'expired', 'head-changed', 'arming-failed', 'merge-failed', 'no-pipeline', 'arming-disabled', 'conflict',
  ].sort());
  // Pinned exactly, like the verdicts: a silent addition or removal must fail here.
  assert.deepEqual([...CAUSES].sort(), [
    'job-failed', 'canceled', 'skipped', 'manual', 'head-changed', 'arming-failed', 'merge-failed', 'no-pipeline', 'arming-disabled',
    'conflict', 'rebase-required',
  ].sort());
});
