import assert from 'node:assert/strict';
import { appendFileSync, statSync } from 'node:fs';
import { test } from 'node:test';
import { fixture, head, iso, mergeSha, mr, mrPath, nextHead, pr, prPath, project, response, subscription, url, writeArgs } from './fixtures/forge-watch/r3.mjs';

const fields = ['schema', 'ts', 'project', 'change', 'sha', 'kind', 'pipeline', 'stage', 'done', 'total', 'job', 'url', 'cause'];
const pipelineUrl = `https://git.example.com/${project}/-/pipelines/123`;
const jobUrl = `https://git.example.com/${project}/-/jobs/2`;
const labRoutes = (body, jobs = [], bridges = []) => ({
  [mrPath]: [response(body)],
  'projects/team%2Ftool/pipelines/123/jobs*': [response(jobs)],
  'projects/team%2Ftool/pipelines/123/bridges*': [response(bridges)],
});
const check = (id, name, status, conclusion = null) => ({ id, name, status, conclusion, html_url: `https://git.example.com/${project}/runs/${id}?q=1#private` });
const ghRoutes = (body, runs = []) => ({
  [prPath]: [response(body)],
  'repos/team/tool/commits/*': [response({ check_runs: runs })],
});
const labSnapshot = (status, change, pipe) => mr(status, change, { web_url: pipelineUrl, ...pipe });
const job = (id, name, status, stage = 'verify') => ({ id, name, status, stage, web_url: jobUrl });
const event = (extra = {}) => ({
  schema: 1, ts: iso(), project, change: 7, sha: head, kind: 'ci.waiting',
  pipeline: null, stage: null, done: null, total: null, job: null, url, cause: null, ...extra,
});

function tracked(t, forge = 'glab') {
  const f = fixture(t);
  f.seed([subscription({ forge, subscriber: 'NO-SESSION-METADATA' })]);
  return f;
}

function lastEvent(f, kind) {
  const line = f.lines('events.jsonl').at(-1);
  assert.equal(line?.kind, kind, `expected a ${kind} observation in events.jsonl`);
  assert.deepEqual(Object.keys(line).sort(), [...fields].sort());
  assert.equal(line.schema, 1);
  assert.equal(line.project, project);
  assert.equal(line.change, 7);
  assert.equal(new Date(line.ts).toISOString(), line.ts);
  return line;
}

for (const [status, kind, cause] of [
  [null, 'ci.waiting', null], ['pending', 'ci.waiting', null], ['running', 'ci.running', null],
  ['failed', 'ci.failed', 'job-failed'], ['canceled', 'ci.canceled', 'canceled'], ['skipped', 'ci.canceled', 'skipped'],
  ['manual', 'ci.canceled', 'manual'], ['success', 'ci.success', null], ['outside-ci-table', 'ci.other', null],
]) {
  test(`GitLab projects ${status ?? 'absent CI'} as ${kind}`, async (t) => {
    const f = tracked(t);
    const jobs = [job(1, 'lint', 'success', 'build'), { ...job(3, 'ignored', 'failed'), allow_failure: true },
      job(2, 'verify', status === 'failed' ? 'failed' : 'running')];
    const result = await f.serve(labRoutes(labSnapshot(status), jobs));
    const line = lastEvent(f, kind);
    assert.equal(line.sha, head);
    assert.equal(line.pipeline, status === null ? null : 123);
    assert.equal(line.cause, cause);
    assert.equal(line.job, status === 'failed' ? 'verify' : null);
    if (kind === 'ci.running') assert.deepEqual([line.stage, line.done, line.total], ['verify', 2, 3]);
    if (kind === 'ci.other') {
      assert.match(result.err, /warn(?:ing)?.*outside-ci-table/i);
      assert.doesNotMatch(JSON.stringify(line), /outside-ci-table/);
      assert.deepEqual(f.lines('journal.jsonl'), []);
    }
    assert.deepEqual(result.writes, []);
  });
}

test('GitLab armed observations omit registry identifiers and strip credentials, queries and fragments', async (t) => {
  const f = tracked(t);
  const body = labSnapshot('running', { merge_when_pipeline_succeeds: true, title: 'PRIVATE TITLE' }, {
    web_url: pipelineUrl.replace('https://', 'https://redacted:secret@') + '?token=private#internal',
  });
  await f.serve(labRoutes(body, [job(2, 'verify', 'running')]));
  const line = lastEvent(f, 'change.armed');
  assert.equal(line.url, pipelineUrl);
  assert.deepEqual([line.stage, line.done, line.total], ['verify', 0, 1]);
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE TITLE|NO-SESSION-METADATA|w-1234abcd|redacted|secret|token=|#internal/);
});

for (const [label, body, runs, kind, shape] of [
  ['waiting', pr(), [check(1, 'lint', 'queued')], 'ci.waiting', [0, 1, null, null]],
  ['progress', pr(), [check(1, 'lint', 'completed', 'success'), check(2, 'verify', 'in_progress')], 'ci.running', [1, 2, null, null]],
  ['first red check', pr(), [check(3, 'later', 'completed', 'failure'), check(2, 'first red', 'completed', 'failure')], 'ci.failed', [2, 2, 'first red', 'job-failed']],
  ['canceled check', pr(), [check(1, 'lint', 'completed', 'cancelled')], 'ci.canceled', [1, 1, null, 'canceled']],
  ['green', pr(), [check(1, 'lint', 'completed', 'success')], 'ci.success', [1, 1, null, null]],
  ['armed', pr({ autoMergeRequest: { enabledAt: iso() } }), [check(1, 'lint', 'in_progress')], 'change.armed', [0, 1, null, null]],
  ['unrecognized check state', pr(), [check(1, 'lint', 'unexpected-check-state')], 'ci.other', null],
]) {
  test(`GitHub projects ${label} as ${kind} with no pipeline or stage`, async (t) => {
    const f = tracked(t, 'gh');
    const result = await f.serve(ghRoutes(body, runs));
    const line = lastEvent(f, kind);
    assert.equal(line.sha, head);
    assert.deepEqual([line.pipeline, line.stage], [null, null]);
    if (shape) assert.deepEqual([line.done, line.total, line.job, line.cause], shape);
    else assert.match(result.err, /warn(?:ing)?.*unexpected-check-state/i);
    if (line.url) assert.doesNotMatch(line.url, /[?#]/);
    assert.deepEqual(result.writes, []);
  });
}

test('GitLab snapshots deduplicate across rounds and restarts, including changes only to pipeline id or URL', async (t) => {
  const f = tracked(t);
  const initial = labSnapshot('running');
  const jobs = [job(1, 'lint', 'running', 'build'), job(2, 'verify', 'pending')];
  await f.serve(labRoutes(initial, jobs), { rounds: 2 });
  lastEvent(f, 'ci.running');
  await f.serve({
    ...labRoutes(labSnapshot('running', {}, { id: 124, web_url: `${pipelineUrl}4` }), jobs),
    'projects/team%2Ftool/pipelines/124/jobs*': [response(jobs)],
  }, { clock: () => Date.now() + 1000 });
  assert.equal(f.lines('events.jsonl').length, 1);

  await f.serve(labRoutes(initial, [job(1, 'lint', 'running'), ...jobs.slice(1)]));
  assert.equal(f.lines('events.jsonl').length, 2, 'stage changed');
  await f.serve(labRoutes(initial, [job(1, 'lint', 'success'), job(2, 'verify', 'running')]));
  assert.equal(f.lines('events.jsonl').length, 3, 'done changed');
  await f.serve(labRoutes(initial, [job(1, 'lint', 'success'), job(2, 'verify', 'running'), job(3, 'package', 'pending')]));
  assert.equal(f.lines('events.jsonl').length, 4, 'total changed');
  await f.serve(labRoutes(labSnapshot('running', { diff_refs: { head_sha: nextHead } }),
    [job(1, 'lint', 'success'), job(2, 'verify', 'running'), job(3, 'package', 'pending')]));
  assert.equal(f.lines('events.jsonl').length, 5, 'sha changed');
  assert.equal(lastEvent(f, 'ci.running').sha, nextHead);
});

test('a changed red job emits an event even after the initial failure verdict', async (t) => {
  const f = tracked(t);
  await f.serve(labRoutes(labSnapshot('failed'), [job(2, 'first red', 'failed')]));
  assert.equal(lastEvent(f, 'ci.failed').job, 'first red');
  await f.serve(labRoutes(labSnapshot('failed'), [job(2, 'different red', 'failed')]));
  assert.equal(lastEvent(f, 'ci.failed').job, 'different red');
  assert.equal(f.lines('events.jsonl').length, 2);
  assert.deepEqual(f.lines('journal.jsonl').map((line) => [line.verdict, line.job]), [['failed', 'first red']]);
});

test('unavailable job details can delay a verdict without suppressing a failed CI observation', async (t) => {
  const f = tracked(t);
  const body = labSnapshot('failed');
  await f.serve({
    ...labRoutes(body),
    'projects/team%2Ftool/pipelines/123/jobs*': [response({}, 503)],
  });
  assert.equal(lastEvent(f, 'ci.failed').job, null);
  assert.deepEqual(f.lines('journal.jsonl'), []);
  await f.serve(labRoutes(body, [job(2, 'verify', 'failed')]));
  assert.equal(lastEvent(f, 'ci.failed').job, 'verify');
  assert.deepEqual(f.lines('journal.jsonl').map((line) => [line.verdict, line.job]), [['failed', 'verify']]);
});

for (const [terminal, state] of [['change.merged', 'merged'], ['change.closed', 'closed']]) {
  test(`tracking continues after a negative verdict on a new head and ends at ${terminal}`, async (t) => {
    const f = tracked(t);
    await f.serve(labRoutes(labSnapshot('failed'), [job(2, 'verify', 'failed')]));
    await f.serve(labRoutes(labSnapshot('running', { diff_refs: { head_sha: nextHead } })));
    await f.serve(labRoutes(labSnapshot('success', { state, diff_refs: { head_sha: nextHead }, merge_commit_sha: mergeSha })));
    const line = lastEvent(f, terminal);
    assert.equal(line.sha, nextHead, 'events carry the source head, not the merge commit');
    assert.deepEqual([line.pipeline, line.stage, line.done, line.total, line.job], [null, null, null, null, null]);
    const after = await f.serve(labRoutes(labSnapshot('running')));
    assert.ok(!after.argv.some((args) => args.includes(mrPath)), 'terminal changes are no longer polled');
    assert.deepEqual(f.lines('events.jsonl').map((row) => row.kind), ['ci.failed', 'ci.running', terminal]);
    assert.deepEqual(f.lines('journal.jsonl').map((row) => row.verdict), ['failed']);
  });
}

test('an unchanged observation does not renew the 24-hour tracking window', async (t) => {
  const f = tracked(t);
  const hour = 3600_000;
  const start = Date.now();
  const failed = labRoutes(labSnapshot('failed'), [job(2, 'verify', 'failed')]);
  await f.serve(failed, { clock: () => start });
  lastEvent(f, 'ci.failed');
  const before = await f.serve(failed, { clock: () => start + 24 * hour - 1 });
  assert.ok(before.argv.some((args) => args.includes(mrPath)));
  const expired = await f.serve(failed, { clock: () => start + 24 * hour });
  assert.ok(!expired.argv.some((args) => args.includes(mrPath)));
  assert.equal(f.lines('events.jsonl').length, 1);
});

test('event rotation keeps complete recent records and tracks a change after its previous event falls out of the tail', async (t) => {
  const f = tracked(t);
  const canceled = labRoutes(labSnapshot('canceled'));
  await f.serve(canceled);
  const prior = lastEvent(f, 'ci.canceled');
  const sample = JSON.stringify({ ...prior, change: 8, kind: 'change.closed', cause: null, pipeline: null, url: `${url}/${'a'.repeat(3500)}` }) + '\n';
  const eventsFile = f.file('events.jsonl');
  appendFileSync(eventsFile, sample.repeat(320));
  assert.ok(statSync(eventsFile).size > 1024 * 1024);
  await f.serve(canceled);
  const retained = f.lines('events.jsonl');
  assert.ok(retained.length > 0 && retained.length <= 80);
  assert.equal(statSync(eventsFile).mode & 0o777, 0o600);
  assert.ok(retained.every((line) => line.change === 8));
  assert.ok(f.lines('tracking.jsonl').length > 0, 'rotation persists tracking outside the public stream');
  const repeated = await f.serve(canceled);
  assert.ok(repeated.argv.some((args) => args.includes(mrPath)), 'the change remains tracked');
  assert.deepEqual(f.lines('events.jsonl'), retained);
  await f.serve(labRoutes(labSnapshot('success', { state: 'closed' })));
  lastEvent(f, 'change.closed');
});

for (const [label, overrides] of [
  ['schema', { schema: 2 }], ['kind', { kind: 'ci.future' }], ['cause', { cause: 'future-cause' }],
  ['cause', { cause: 'canceled' }],
]) {
  test(`readEventLine drops an invalid ${label} (${Object.values(overrides)[0]}) with a warning`, async () => {
    const { readEventLine } = await import('../scripts/lib/forge-watch-core.mjs');
    assert.equal(typeof readEventLine, 'function');
    const parsed = readEventLine(JSON.stringify(event(overrides)));
    assert.equal(parsed.value, null);
    assert.match(parsed.warnings.join('\n'), new RegExp(`warn(?:ing)?.*${label}`, 'i'));
  });
}

test('readEventLine round-trips a v1 event and silently skips a blank line', async () => {
  const { readEventLine } = await import('../scripts/lib/forge-watch-core.mjs');
  assert.equal(typeof readEventLine, 'function');
  const line = event({ kind: 'ci.running', pipeline: 123, stage: 'test', done: 1, total: 3 });
  assert.deepEqual(readEventLine(JSON.stringify(line)), { value: line, warnings: [] });
  assert.deepEqual(readEventLine(' \n'), { value: null, warnings: [] });
});
