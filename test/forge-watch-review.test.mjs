// Judges added after an adversarial review of the approval work. Each one names the guard that it protects; it must
// turn red when that guard is removed.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  fixture, head, iso, jsonLines, mergePath, mergeSha, mr, mrPath, registryEvent, response, scripts, subscription, targets,
  writeArgs,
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

const journalOf = (f) => f.lines('journal.jsonl').map(({ id, verdict, action }) => [id, verdict, action]);

// --- A. The write budget counts a trailing attempt that never got a result (a crash between the PUT and its record).
for (const [status, gesture, terminal] of [
  ['running', 'arm', 'arming-failed'],
  ['success', 'merge', 'merge-failed'],
]) {
  test(`a refused ${gesture} followed by a crashed second attempt gives ${terminal} after restart, with no third PUT`, (t) => {
    const f = daemonCase(t, routes([mr(status)]));
    const entry = (result, http) => ({ v: 1, ts: iso(Date.now() - 1000), id: approved.id, gesture, result, sha: head, http });
    jsonLines(f.file('actions.jsonl'), [entry('attempted', null), entry('refused', 403), entry('attempted', null)]);
    const { writes } = serve(f, 3);
    assert.deepEqual(writes, [], 'two attempts are already spent');
    assert.deepEqual(journalOf(f), [[approved.id, terminal, 'arm']]);
    assert.equal(f.lines('actions.jsonl').length, 3, 'nothing is appended: no attempt is made');
    assert.equal(f.run(['wait', approved.id]).code, 1);
  });
}

// --- B. The arming permission is re-read at gesture time and fails closed.
for (const [label, damage] of [
  ['removed', (f) => rmSync(f.defaultConfig)],
  ['corrupted', (f) => writeFileSync(f.defaultConfig, '{ not json')],
  ['emptied', (f) => writeFileSync(f.defaultConfig, '')],
]) {
  test(`forge.json ${label} after the approval but before the gesture gives arming-disabled and no write`, async (t) => {
    const f = daemonCase(t, routes([mr('success')]));
    let damaged = false;
    const { writes } = await f.serve(routes([mr('success')]), {
      onExec() {
        if (!damaged) damage(f);
        damaged = true;
      },
    });
    assert.ok(damaged, 'the damage happened while the daemon was running');
    assert.deepEqual(writes, []);
    assert.deepEqual(f.lines('actions.jsonl'), []);
    assert.deepEqual(journalOf(f), [[approved.id, 'arming-disabled', 'arm']]);
  });
}

// --- D. `arm` refuses an obstructed change before any PUT; a PUT reply is provided so that a missing guard would succeed.
for (const [label, fields] of [
  ['a known conflict (has_conflicts)', { has_conflicts: true }],
  ['a known conflict (detailed_merge_status)', { detailed_merge_status: 'conflict' }],
  ['a rebase-required change', { detailed_merge_status: 'need_rebase' }],
  ['a draft change', { draft: true }],
  ['a draft change (detailed_merge_status)', { detailed_merge_status: 'draft_status' }],
]) {
  test(`arm refuses ${label} with precondition-not-met, no PUT and no subscription`, (t) => {
    const f = fixture(t);
    f.config();
    f.routes(routes([mr('running', fields), alreadyArmed]));
    const result = f.run(['arm', ...targets(), '--subscriber', 'ORCH']);
    assert.match(result.err, /precondition-not-met/);
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
    assert.deepEqual(f.calls().filter(writeArgs), []);
    assert.deepEqual(f.lines('subscriptions.jsonl'), []);
  });
}

// --- E. An approval replaces the plain subscription of the same change and subscriber: one terminal verdict only.
test('a plain subscription then an approval of the same change give one merged verdict and one MERGED line', (t) => {
  const f = fixture(t);
  f.config();
  f.routes(routes([mr('success'), mr('success'), merged], response(merged)));
  const monitor = (...extra) => spawnSync(process.execPath, [`${scripts}monitor.mjs`, '--once', '--harness', 'none', ...extra], {
    cwd: f.root, env: f.env, encoding: 'utf8', timeout: 30_000,
  });
  jsonLines(f.registry, [registryEvent('orchestrator', 'ORCH')]);
  const plain = f.run(['subscribe', ...targets(), '--subscriber', 'ORCH', '--until', 'merged']);
  assert.equal(plain.code, 0, plain.err);
  const plainId = plain.out.trim();
  const approval = f.run(['approve', ...targets(), '--sha', head, '--subscriber', 'ORCH']);
  assert.equal(approval.code, 0, approval.err);
  const approvalId = /watch=(w-[a-f0-9]{8})/.exec(approval.out)?.[1];
  assert.ok(approvalId && approvalId !== plainId, approval.out);
  const armed = monitor();
  assert.equal(armed.status, 0, armed.stderr);
  assert.equal(armed.stdout, '', 'the first pass arms the monitor and prints nothing');

  serve(f, 3);

  const verdicts = f.lines('journal.jsonl');
  assert.deepEqual(verdicts.map(({ verdict, action, id }) => [verdict, action, id]), [['merged', 'arm', approvalId]],
    'one terminal verdict, the approved one; never a second merged next to it');
  const printed = monitor();
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout, `MERGED team/tool !7 ${mergeSha.slice(0, 8)}\n`);
  assert.doesNotMatch(printed.stdout, /WATCHER/);
});
