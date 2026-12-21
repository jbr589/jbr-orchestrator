// Judges of `sessions.mjs report --file F [--json]`: the report that a session sends when its work is done, blocked or in question.
//
// The file has fixed English labels, one per line:
//   Verdict: done | blocked | question          (required)
//   MR: <link of the change>                    SHA: <short sha>        Integration: <old>..<merge>
//   Open points: <text | none>                  Detail: <absolute path of a file>
// A label that is not in this list, a repeated label, a verdict outside the table, the French form `Verdict : fait`: refused with the
// code `report-format`.
//
// What `report` does, all or nothing:
//   the sender   found, never typed (--name, --from: usage error, exit 2): CLAUDE_CODE_SESSION_ID matched to a `launched` line, else the
//                git worktree of the current folder; none: `sender-unresolved`; several: `sender-ambiguous`. A session that the tool did not
//                launch (it is in no `journal.jsonl`, whatever else the registry folder holds): `not-registered`
//   the journal  one `report` event (name and sessionId of the sender, `to` = the name of the recipient)
//   the thread   one state line `writer: command` from the sender: done + change = WAITING_CI, done = DONE, blocked = BLOCKED,
//                question = QUESTION; `mr` and `sha` as reported; `body` = the open points (null for `none`)
//   the recipient the session that launched the sender, when it is still open and not part of the lineage of the orchestrator;
//                otherwise the orchestrator
//   the watcher  `done` + change, and only when host and project of the change are those of `origin` in the worktree of the sender:
//                the ORCHESTRATOR (its name) is subscribed to the merge of the change (<state>/forge-watch/subscriptions.jsonl). Any other
//                host or project: no subscription, a WARN on stderr, the report itself is still written
// A refusal writes nothing at all (journal, thread, subscriptions).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  SID, closedLine, launchedLine, makeWorktree, orchestratorLine, readJournal, readThreadLines, runVerb, scratch, snapshotOf, subscriptionsOf, textFile,
  writeJournal,
} from './fixtures/messaging/kit.mjs';

const GITHUB = ['github', 'com'].join('.');
const MR = 'https://git.example.com/team/tool/-/merge_requests/7';
const asS1 = { CLAUDE_CODE_SESSION_ID: SID.s1 };

/** The orchestrator, S1 (launched in a real worktree whose origin is `remote`), and `more` journal lines. */
function reportCase(t, { remote, s1Extra = {}, more = [] } = {}) {
  const ctx = scratch(t, 'report');
  const { wt } = makeWorktree(ctx, 'one', remote ? { remote } : {});
  writeJournal(ctx, [orchestratorLine(), launchedLine('ONE', SID.s1, 1, { worktree: wt, ...s1Extra }), ...more]);
  return { ctx, wt };
}
const report = (c, text, { env = asS1, cwd = c.wt, args = [] } = {}) => runVerb(c.ctx, ['report', '--file', textFile(c.ctx, 'report.txt', text), ...args], { env, cwd });
const file = (c, lines) => `${lines.join('\n')}\n`;
const refused = (r, code) => {
  assert.equal(r.code, 1, `exit code (stderr: ${r.err})`);
  assert.match(r.err, new RegExp(`^Refused \\(${code}\\): `, 'm'));
};

describe('report: what it writes', () => {
  it('writes a report event to the journal and a WAITING_CI line to the thread for a done report with a change, and subscribes the orchestrator to its merge', async (t) => {
    const c = reportCase(t);
    const r = report(c, file(c, ['Verdict: done', `MR: ${MR}`, 'SHA: a1b2c3d', 'Open points: none', `Detail: ${join(c.ctx.root, 'detail.md')}`]));
    assert.equal(r.code, 0, r.err);
    const event = readJournal(c.ctx).find((line) => line.event === 'report');
    assert.deepEqual([event.name, event.sessionId, event.to], ['ONE', SID.s1, 'ORCH-MAIN']);
    const [line, ...others] = readThreadLines(c.ctx);
    assert.equal(others.length, 0);
    assert.deepEqual(
      { from: line.from, session_id: line.session_id, harness: line.harness, writer: line.writer, kind: line.kind, to: line.to, mr: line.mr, sha: line.sha, body: line.body },
      { from: 'S1', session_id: SID.s1, harness: 'claude', writer: 'command', kind: 'WAITING_CI', to: null, mr: { project: 'team/tool', number: 7 }, sha: 'a1b2c3d', body: null },
    );
    const [subscription, ...more] = subscriptionsOf(c.ctx);
    assert.equal(more.length, 0);
    assert.deepEqual(
      { evt: subscription.evt, forge: subscription.forge, host: subscription['host'], project: subscription.project, change: subscription.change, until: subscription.until, subscriber: subscription.subscriber },
      { evt: 'subscribe', forge: 'glab', host: 'git.example.com', project: 'team/tool', change: 7, until: 'merged', subscriber: 'ORCH-MAIN' },
    );
  });

  it('maps the verdict to the state line (done DONE, blocked BLOCKED, question QUESTION), with the open points as body, and subscribes nobody without a done + change', async (t) => {
    const c = reportCase(t);
    assert.equal(report(c, file(c, ['Verdict: done', 'Open points: none'])).code, 0);
    assert.equal(report(c, file(c, ['Verdict: blocked', `MR: ${MR}`, 'Open points: the pipeline is red on lint'])).code, 0);
    assert.equal(report(c, file(c, ['Verdict: question', 'Open points: which branch should it target?'])).code, 0);
    const lines = readThreadLines(c.ctx);
    assert.deepEqual(lines.map((l) => [l.kind, l.body]), [['DONE', null], ['BLOCKED', 'the pipeline is red on lint'], ['QUESTION', 'which branch should it target?']]);
    assert.deepEqual(lines[1].mr, { project: 'team/tool', number: 7 });
    assert.deepEqual(subscriptionsOf(c.ctx), [], 'neither blocked nor question subscribes');
    assert.equal(readJournal(c.ctx).filter((l) => l.event === 'report').length, 3);
  });

  it('accepts a local integration range instead of a change (Integration: <old>..<merge>), and refuses a malformed one', async (t) => {
    const c = reportCase(t);
    assert.equal(report(c, file(c, ['Verdict: done', 'Integration: 1234567..89abcde', 'Open points: none'])).code, 0);
    assert.equal(readThreadLines(c.ctx).at(-1).kind, 'DONE');
    const before = snapshotOf(c.ctx);
    refused(report(c, file(c, ['Verdict: done', 'Integration: not-a-range'])), 'report-format');
    assert.deepEqual(snapshotOf(c.ctx), before);
  });
});

describe('report: the subscription is for the change of the repository of the sender only', () => {
  it('subscribes nobody and warns when the change is on another host or in another project than the origin of the worktree, but still writes the report', async (t) => {
    for (const foreign of ['https://other.example.net/team/tool/-/merge_requests/7', 'https://git.example.com/other/project/-/merge_requests/7']) {
      const c = reportCase(t);
      const r = report(c, file(c, ['Verdict: done', `MR: ${foreign}`, 'Open points: none']));
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(subscriptionsOf(c.ctx), [], foreign);
      assert.match(r.err, /warn/i, foreign);
      assert.equal(readThreadLines(c.ctx).at(-1).kind, 'WAITING_CI', 'the report is written all the same');
      assert.equal(readJournal(c.ctx).filter((l) => l.event === 'report').length, 1);
    }
  });

  it('reads a change URL with the parser of the forge of the origin: a GitHub pull request is subscribed with the gh forge, owner/repository as project', async (t) => {
    const c = reportCase(t, { remote: `https://${GITHUB}/acme/widgets.git` });
    const r = report(c, file(c, ['Verdict: done', `MR: https://${GITHUB}/acme/widgets/pull/12`, 'Open points: none']));
    assert.equal(r.code, 0, r.err);
    const [subscription] = subscriptionsOf(c.ctx);
    assert.deepEqual([subscription.forge, subscription.host, subscription.project, subscription.change, subscription.subscriber], ['gh', GITHUB, 'acme/widgets', 12, 'ORCH-MAIN']);
    assert.deepEqual(readThreadLines(c.ctx).at(-1).mr, { project: 'acme/widgets', number: 12 });
  });

  it('does not take a merge request URL for a GitHub origin (nor a pull request URL for another host): no subscription, a WARN', async (t) => {
    const c = reportCase(t, { remote: `https://${GITHUB}/acme/widgets.git` });
    const r = report(c, file(c, ['Verdict: done', `MR: ${MR}`, 'Open points: none']));
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(subscriptionsOf(c.ctx), []);
    assert.match(r.err, /warn/i);
  });
});

describe('report: refusals write nothing', () => {
  it('refuses a label outside the list, a repeated label, an unknown verdict, the French form, and a missing verdict', async (t) => {
    const c = reportCase(t);
    const before = snapshotOf(c.ctx);
    for (const text of [
      ['Verdict: done', 'Status: fine'],
      ['Verdict: done', 'Verdict: blocked'],
      ['Verdict: finished'],
      ['Verdict : fait'],
      ['Open points: none'],
      ['Verdict: done', `MR: ${MR}`, 'SHA: not-hex'],
      ['Verdict: done', 'Detail: relative/path.md'],
    ]) refused(report(c, file(c, text)), 'report-format');
    assert.deepEqual(snapshotOf(c.ctx), before, 'journal, thread and subscriptions are as they were');
    assert.deepEqual(subscriptionsOf(c.ctx), []);
  });

  it('never takes the sender from an option: --name and --from are a usage error (exit 2)', async (t) => {
    const c = reportCase(t);
    const before = snapshotOf(c.ctx);
    for (const flag of [['--name', 'THREE'], ['--from', 'S3']]) assert.equal(report(c, 'Verdict: done\n', { args: flag }).code, 2, flag.join(' '));
    assert.deepEqual(snapshotOf(c.ctx), before);
  });

  it('refuses a sender that cannot be resolved, and one that is ambiguous', async (t) => {
    const c = reportCase(t);
    const before = snapshotOf(c.ctx);
    refused(report(c, 'Verdict: done\n', { env: {}, cwd: c.ctx.root }), 'sender-unresolved');
    refused(report(c, 'Verdict: done\n', { env: { CLAUDE_CODE_SESSION_ID: SID.stranger }, cwd: c.ctx.root }), 'not-registered');
    assert.deepEqual(snapshotOf(c.ctx), before);
    // Two open OpenCode sessions in one worktree: the folder does not say which one is writing.
    writeJournal(c.ctx, [orchestratorLine(), launchedLine('TWIN-A', SID.s3, 3, { harness: 'opencode', worktree: c.wt }), launchedLine('TWIN-B', SID.s5, 5, { harness: 'opencode', worktree: c.wt })]);
    const twins = snapshotOf(c.ctx);
    refused(report(c, 'Verdict: done\n', { env: {} }), 'sender-ambiguous');
    assert.deepEqual(snapshotOf(c.ctx), twins);
  });

  it('refuses a session that the tool did not launch (known only to a registry file of another tool in the same folder): not-registered', async (t) => {
    const c = reportCase(t);
    writeFileSync(join(c.ctx.registry, 'registre.jsonl'), `${JSON.stringify({ evt: 'lancee', nom: 'LEGACY', session_id: SID.s4, ts: new Date().toISOString() })}\n`);
    const before = snapshotOf(c.ctx);
    refused(report(c, 'Verdict: done\n', { env: { CLAUDE_CODE_SESSION_ID: SID.s4 }, cwd: c.ctx.root }), 'not-registered');
    assert.deepEqual(snapshotOf(c.ctx), before);
  });
});

describe('report: who receives it', () => {
  const recipientOf = (c) => readJournal(c.ctx).findLast((line) => line.event === 'report').to;

  it('addresses the report to the open session that launched the sender, and to the orchestrator when that launcher is closed or is the orchestrator', async (t) => {
    const open = reportCase(t, { s1Extra: { launcherSessionId: SID.s2 }, more: [launchedLine('TWO', SID.s2, 2)] });
    assert.equal(report(open, 'Verdict: done\n').code, 0);
    assert.equal(recipientOf(open), 'TWO');
    const gone = reportCase(t, { s1Extra: { launcherSessionId: SID.s2 }, more: [launchedLine('TWO', SID.s2, 2), closedLine('TWO', SID.s2)] });
    assert.equal(report(gone, 'Verdict: done\n').code, 0);
    assert.equal(recipientOf(gone), 'ORCH-MAIN');
    const byOrchestrator = reportCase(t, { s1Extra: { launcherSessionId: SID.orch } });
    assert.equal(report(byOrchestrator, 'Verdict: done\n').code, 0);
    assert.equal(recipientOf(byOrchestrator), 'ORCH-MAIN');
  });
});
