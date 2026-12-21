// Judges of the monitor, R5: the `REPORT` line with its bounded `diff --stat`, `MERGED` once, and the closure on a `pushed` verdict.
//
// RED JUDGES: written before the code. Contract fixed here (phase 2 confirms it):
//
//   The registry `report` line (written by `sessions.mjs report`) carries { to, summary, detail?, verdict, change?: { project, number },
//   sha?, integration?: { old, merge } }; the monitor prints a report ONLY when `to` is the orchestrator (a report to a launcher is
//   not for S0), once per report (key: session id and time of the line), in this group order: WATCHER (and MERGED), REPORT, OPENED...
//     REPORT <name> verdict=<verdict>[ change=<project>!<number>][ sha=<8 first digits>][ integration=<old8>..<merge8>][ detail=<path>]
//       fields in this order, a missing field is left out; then, only when the report names a range of commits:
//     `  diff --stat:`   and one line per file indented by four spaces (the leading space of git is dropped), the totals line last;
//                         `  diff --stat: unavailable` when the range cannot be read
//   The range (pure, exported by monitor-core): reportRange({ change, sha, integration }):
//     integration { old, merge }  ->  { kind: 'integration', old, merge }       (it wins)
//     change and sha              ->  { kind: 'change', head: sha }              (merge-base of the base branch and the SHA, then the SHA)
//     nothing else                ->  null                                       (no `diff --stat` block at all)
//   The base branch is `baseBranch` of <repo>/.orchestrator/repository.json. The diff is read in the worktree of the `launched` line.
//   The bound (pure, exported by monitor-core): boundDiffStat(text, { maxFiles = 40 }) -> the lines to print: the first maxFiles file
//   lines (leading space dropped, control characters removed), then `... and <n> more file(s)` (with the real ellipsis character)
//   when some were left out, then the totals line of git.
//
//   Closure on verdict: a `verdict` line `pushed` of an open session that the orchestrator launched (its `launcherSessionId` is in the
//   lineage of the orchestrator) makes the monitor run
//     <program> close <name> --session-id <sessionId> --work-pushed --json
//   (program = `sessions.mjs`, or MAGCC_MONITOR_TEST_CLOSE when set). The attempt is RESERVED before it runs, so that two monitors never
//   run it twice for the same verdict: the reservation is a folder <state>/monitor/closures/<sha256 hex of "<sessionId>|<ts of the
//   verdict line>">, created with mkdir (atomic). A success prints nothing. A refusal (exit 1, { ok: false, reasons }) prints ONE line
//     CLOSE-REFUSED <name> \u2014 <reason>, <reason>
//   in the batch (group order: after REPORT), once. A newer verdict of the session (`remaining`) replaces the wait. Only `pushed` closes:
//   a report, even a clean `done` one, never does. A session that the orchestrator did not launch is never closed.
//
// The monitor is spawned with `--harness none`: no harness program is called. Nothing real is ever run.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  PLAN_REL, SID, at, git, jline, journalFile, launchedLine, loadExports, orchestratorLine, readJsonLines, readJournal, runScript, scratch, writeJournal, writeProgram,
  addSession, commitFile, installHarness, datedGit, BASE_DATE,
} from './fixtures/lifecycle/kit.mjs';

const MR = 'team/tool';
const old40 = 'a'.repeat(40);
const merge40 = 'b'.repeat(40);

/** A scratch space with the orchestrator in the registry, and the fake `close` program of the monitor. */
function setup(t) {
  const ctx = scratch(t, 'mon-close');
  writeJournal(ctx, [orchestratorLine()]);
  const bin = join(ctx.root, 'close-bin');
  mkdirSync(bin, { recursive: true });
  writeProgram(join(bin, 'close'), `
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => { try { return fs.readFileSync(path.join(__dirname, file), 'utf8'); } catch { return null; } };
fs.appendFileSync(path.join(__dirname, 'close-calls.jsonl'), JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(read('close-answer.json') ?? JSON.stringify({ ok: true, reasons: [] }));
process.exit(Number(read('close-exit') ?? 0));
`);
  const env = { MAGCC_MONITOR_TEST_CLOSE: join(bin, 'close') };
  const monitor = (args = []) => runScript(ctx, 'scripts/monitor.mjs', ['--once', '--harness', 'none', ...args], { env });
  const arm = () => {
    const r = monitor();
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, '', 'arming prints nothing');
  };
  const append = (...lines) => writeJournal(ctx, [...readJournal(ctx), ...lines]);
  const closeCalls = () => readJsonLines(join(bin, 'close-calls.jsonl'));
  const answer = (body, code) => {
    writeFileSync(join(bin, 'close-answer.json'), JSON.stringify(body));
    writeFileSync(join(bin, 'close-exit'), String(code));
  };
  return { ctx, bin, monitor, arm, append, closeCalls, answer };
}

const reservation = (ctx, sessionId, ts) => join(ctx.state, 'monitor', 'closures', createHash('sha256').update(`${sessionId}|${ts}`).digest('hex'));
const verdictLine = (name, sid, verdict, ts = at(0)) => jline('verdict', { ts, name, ref: sid.slice(0, 8), sessionId: sid, verdict });
const launchedBy = (name, sid, launcher, extra = {}) => launchedLine(name, sid, null, { launcherSessionId: launcher, ...extra });
const watcherLine = (extra = {}) => ({
  v: 1, ts: at(0), id: 'w-1a2b3c4d', forge: 'glab', host: 'git.example.com', project: MR, change: 7, until: 'merged', subscriber: 'ORCH-MAIN',
  verdict: 'merged', action: 'arm', cause: null, sha: merge40, job: null, url: `https://git.example.com/${MR}/-/merge_requests/7`, ...extra,
});
const watcherJournal = (ctx) => join(ctx.state, 'forge-watch', 'journal.jsonl');
const appendWatcher = (ctx, ...lines) => {
  mkdirSync(join(ctx.state, 'forge-watch'), { recursive: true });
  const file = watcherJournal(ctx);
  writeFileSync(file, `${existsSync(file) ? readFileSync(file, 'utf8') : ''}${lines.map((line) => `${JSON.stringify(line)}\n`).join('')}`);
};
const CLOSE_ARGV = (name, sid) => ['close', name, '--session-id', sid, '--work-pushed', '--json'];

// ---------------------------------------------------------------------------------------------
describe('monitor-core: the range of a report and the bound of its diff --stat', () => {
  it('takes the integration range first, else the change at its SHA, else nothing', async () => {
    const core = await loadExports('scripts/lib/monitor-core.mjs', ['reportRange']);
    const change = { project: MR, number: 7 };
    assert.deepEqual(core.reportRange({ integration: { old: old40, merge: merge40 }, change, sha: 'c'.repeat(40) }), { kind: 'integration', old: old40, merge: merge40 });
    assert.deepEqual(core.reportRange({ integration: { old: old40, merge: merge40 } }), { kind: 'integration', old: old40, merge: merge40 });
    assert.deepEqual(core.reportRange({ change, sha: 'c'.repeat(40) }), { kind: 'change', head: 'c'.repeat(40) });
    assert.equal(core.reportRange({ change }), null, 'a change without a SHA has no range');
    assert.equal(core.reportRange({ sha: 'c'.repeat(40) }), null, 'a SHA without a change has no range');
    assert.equal(core.reportRange({}), null);
    assert.equal(core.reportRange({ integration: { old: 'not a sha', merge: merge40 } }), null, 'a range that is not made of two SHAs is nothing, never a throw');
    assert.equal(core.reportRange(null), null);
  });

  const statText = (files) => [
    ...Array.from({ length: files }, (_, i) => ` file-${String(i).padStart(2, '0')}.txt | 1 +`),
    ` ${files} files changed, ${files} insertions(+)`,
  ].join('\n');

  it('keeps the first 40 file lines, says how many were left out, and keeps the totals line', async () => {
    const core = await loadExports('scripts/lib/monitor-core.mjs', ['boundDiffStat']);
    const lines = core.boundDiffStat(statText(60));
    assert.equal(lines.length, 42);
    assert.deepEqual(lines.slice(0, 2), ['file-00.txt | 1 +', 'file-01.txt | 1 +']);
    assert.equal(lines[39], 'file-39.txt | 1 +');
    assert.equal(lines[40], '\u2026 and 20 more file(s)');
    assert.equal(lines[41], '60 files changed, 60 insertions(+)');
    assert.deepEqual(core.boundDiffStat(statText(3), { maxFiles: 2 }), ['file-00.txt | 1 +', 'file-01.txt | 1 +', '\u2026 and 1 more file(s)', '3 files changed, 3 insertions(+)']);
  });

  it('prints a short stat whole, with no marker, and prints nothing for nothing', async () => {
    const core = await loadExports('scripts/lib/monitor-core.mjs', ['boundDiffStat']);
    assert.deepEqual(core.boundDiffStat(statText(2)), ['file-00.txt | 1 +', 'file-01.txt | 1 +', '2 files changed, 2 insertions(+)']);
    assert.deepEqual(core.boundDiffStat(''), []);
    assert.deepEqual(core.boundDiffStat(' \n\n'), []);
  });

  it('removes the control characters of a file name: a line of the batch is one line of text', async () => {
    const core = await loadExports('scripts/lib/monitor-core.mjs', ['boundDiffStat']);
    const lines = core.boundDiffStat(` evil\u001b[31m\u0007.txt | 1 +\n 1 file changed, 1 insertion(+)`);
    for (const line of lines) assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(line), false, JSON.stringify(line));
    assert.equal(lines.length, 2);
  });
});

// ---------------------------------------------------------------------------------------------
describe('REPORT', () => {
  /** A session whose worktree is a repository with two commits, and the `report` line that says so. */
  function reported(t, fields = {}) {
    const m = setup(t);
    const repo = join(m.ctx.root, 'work');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'main']);
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git(repo, ['add', '-A']);
    datedGit(repo, ['commit', '-q', '-m', 'base'], BASE_DATE);
    const base = git(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'a.txt'), '1\n2\n3\n');
    writeFileSync(join(repo, 'b.txt'), '1\n');
    git(repo, ['add', '-A']);
    datedGit(repo, ['commit', '-q', '-m', 'work'], BASE_DATE);
    const head = git(repo, ['rev-parse', 'HEAD']);
    m.append(launchedBy('PLAN-A', SID.s1, SID.orch, { worktree: repo, repo }));
    const line = (extra = {}) => jline('report', {
      ts: at(0), name: 'PLAN-A', ref: SID.s1.slice(0, 8), sessionId: SID.s1, to: 'ORCH-MAIN', summary: 'Verdict: done',
      verdict: 'done', detail: join(m.ctx.root, 'detail.md'), ...fields, ...extra,
    });
    return { ...m, repo, base, head, line };
  }

  it('prints the report as one line of facts, then the diff --stat of its integration range', (t) => {
    const r = reported(t);
    r.arm();
    r.append(r.line({ sha: r.head, integration: { old: r.base, merge: r.head } }));
    const run = r.monitor();
    assert.equal(run.code, 0, run.err);
    const lines = run.out.split('\n');
    assert.equal(lines[0], `REPORT PLAN-A verdict=done sha=${r.head.slice(0, 8)} integration=${r.base.slice(0, 8)}..${r.head.slice(0, 8)} detail=${join(r.ctx.root, 'detail.md')}`);
    assert.equal(lines[1], '  diff --stat:');
    assert.match(lines[2], /^ {4}a\.txt +\| +3 \+{3}$/);
    assert.match(lines[3], /^ {4}b\.txt +\| +1 \+$/);
    assert.match(lines[4], /^ {4}2 files changed, 4 insertions\(\+\)$/);
    assert.equal(lines.length, 6, 'five lines and the end of the last');
  });

  it('prints a report once: the pass that follows prints nothing, and the batch remembers it', (t) => {
    const r = reported(t);
    r.arm();
    r.append(r.line({ sha: r.head, integration: { old: r.base, merge: r.head } }));
    assert.match(r.monitor().out, /^REPORT PLAN-A /);
    assert.equal(r.monitor().out, '');
    assert.equal(readJsonLines(join(r.ctx.state, 'monitor', 'batches.jsonl')).length, 1, 'one batch was printed');
  });

  it('takes the range of a change at its SHA from the base branch of the repository: merge-base, then the SHA', (t) => {
    const m = setup(t);
    const harness = installHarness(m.ctx);
    harness.setAgents([]);
    const c = addSession(m.ctx, harness, { name: 'PLAN-A', sid: SID.s1, launcher: SID.orch });
    mkdirSync(join(c.repo, '.orchestrator'), { recursive: true });
    writeFileSync(join(c.repo, '.orchestrator', 'repository.json'), JSON.stringify({ schemaVersion: 1, baseBranch: 'main' }));
    commitFile(c.wt, 'feature.txt', 'one\ntwo\n');
    git(c.wt, ['push', '-q', 'origin', c.branch]);
    const head = git(c.wt, ['rev-parse', 'HEAD']);
    m.arm();
    m.append(jline('report', {
      ts: at(0), name: 'PLAN-A', ref: SID.s1.slice(0, 8), sessionId: SID.s1, to: 'ORCH-MAIN', summary: 'Verdict: done', verdict: 'done',
      change: { project: MR, number: 7 }, sha: head,
    }));
    const lines = m.monitor().out.split('\n');
    assert.equal(lines[0], `REPORT PLAN-A verdict=done change=${MR}!7 sha=${head.slice(0, 8)}`);
    assert.equal(lines[1], '  diff --stat:');
    assert.match(lines[2], /^ {4}feature\.txt +\| +2 \+\+$/);
    assert.equal(lines.some((line) => line.includes(PLAN_REL)), false);
  });

  it('says `unavailable` when the range cannot be read, and still prints the report', (t) => {
    const r = reported(t);
    r.arm();
    r.append(r.line({ integration: { old: 'e'.repeat(40), merge: 'f'.repeat(40) } }));
    const lines = r.monitor().out.split('\n');
    assert.equal(lines[0], `REPORT PLAN-A verdict=done integration=${'e'.repeat(8)}..${'f'.repeat(8)} detail=${join(r.ctx.root, 'detail.md')}`);
    assert.equal(lines[1], '  diff --stat: unavailable');
    assert.equal(lines.length, 3);
  });

  it('prints no diff --stat block for a report that names no range of commits', (t) => {
    const r = reported(t, { verdict: 'blocked', summary: 'Verdict: blocked', detail: undefined });
    r.arm();
    r.append(r.line());
    assert.equal(r.monitor().out, 'REPORT PLAN-A verdict=blocked\n');
  });

  it('prints nothing for a report that is not addressed to the orchestrator (a report to a launcher is not for S0)', (t) => {
    const r = reported(t);
    r.arm();
    r.append(r.line({ to: 'SOME-LAUNCHER', sha: r.head, integration: { old: r.base, merge: r.head } }), r.line({ name: 'PLAN-A', summary: 'Verdict: blocked', verdict: 'blocked', detail: undefined, sessionId: SID.s2, ts: at(0) }));
    assert.equal(r.monitor().out, 'REPORT PLAN-A verdict=blocked\n', 'only the report to the orchestrator is printed');
  });

  it('puts REPORT after the watcher lines of the same batch', (t) => {
    const r = reported(t);
    r.arm();
    appendWatcher(r.ctx, watcherLine());
    r.append(r.line());
    const lines = r.monitor().out.split('\n');
    assert.equal(lines[0], `MERGED ${MR} !7 ${merge40.slice(0, 8)}`);
    assert.match(lines[1], /^REPORT PLAN-A /);
  });
});

// ---------------------------------------------------------------------------------------------
describe('MERGED', () => {
  it('prints MERGED once for a change, even when the journal of the watcher says it twice', (t) => {
    const m = setup(t);
    m.arm();
    appendWatcher(m.ctx, watcherLine(), watcherLine({ id: 'w-5e6f7a8b' }));
    assert.equal(m.monitor().out, `MERGED ${MR} !7 ${merge40.slice(0, 8)}\n`);
  });

  it('prints MERGED once across batches too: the line that comes again in a later pass is not printed again', (t) => {
    const m = setup(t);
    m.arm();
    appendWatcher(m.ctx, watcherLine());
    assert.equal(m.monitor().out, `MERGED ${MR} !7 ${merge40.slice(0, 8)}\n`);
    appendWatcher(m.ctx, watcherLine({ id: 'w-5e6f7a8b' }));
    assert.equal(m.monitor().out, '');
  });

  it('still prints MERGED for another change, and keeps the order of the first appearance', (t) => {
    const m = setup(t);
    m.arm();
    appendWatcher(m.ctx, watcherLine(), watcherLine({ change: 8, sha: old40 }), watcherLine());
    assert.equal(m.monitor().out, `MERGED ${MR} !7 ${merge40.slice(0, 8)}\nMERGED ${MR} !8 ${old40.slice(0, 8)}\n`);
  });
});

// ---------------------------------------------------------------------------------------------
describe('closure on a pushed verdict', () => {
  /**
   * PLAN-A and PLAN-B were launched by the orchestrator; PLAN-X by a session that is not in its lineage. PLAN-B is the control of the
   * judges that say "nothing is closed": its own `pushed` verdict must be the one and only closure, which proves the monitor was
   * working and chose not to close the session under test.
   */
  function launchedTrio(t) {
    const m = setup(t);
    m.append(launchedBy('PLAN-A', SID.s1, SID.orch), launchedBy('PLAN-B', SID.s3, SID.orch), launchedBy('PLAN-X', SID.s2, SID.stranger));
    m.arm();
    m.control = () => {
      m.append(verdictLine('PLAN-B', SID.s3, 'pushed', at(0)));
      assert.equal(m.monitor().out, '');
      assert.deepEqual(m.closeCalls(), [CLOSE_ARGV('PLAN-B', SID.s3)], 'the control was closed, and nothing else');
    };
    return m;
  }

  it('runs the closure of the work once, silently, and reserves the attempt before it runs', (t) => {
    const m = launchedTrio(t);
    const ts = at(0);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', ts));
    const r = m.monitor();
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, '', 'a success is not a line');
    assert.deepEqual(m.closeCalls(), [CLOSE_ARGV('PLAN-A', SID.s1)]);
    assert.equal(existsSync(reservation(m.ctx, SID.s1, ts)), true, 'the reservation folder is there');
    assert.deepEqual([m.monitor().out, m.closeCalls().length], ['', 1], 'a later pass does not run it again');
  });

  it('does not run an attempt that another monitor reserved: two monitors never close twice for the same verdict', (t) => {
    const m = launchedTrio(t);
    const ts = at(0);
    mkdirSync(reservation(m.ctx, SID.s1, ts), { recursive: true });
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', ts));
    m.control();
  });

  it('prints one explicit line when a guard refuses, with the reasons, and prints it once', (t) => {
    const m = launchedTrio(t);
    m.answer({ ok: false, reasons: ['unpushed-commits', 'worktree-dirty'] }, 1);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed'));
    assert.equal(m.monitor().out, 'CLOSE-REFUSED PLAN-A \u2014 unpushed-commits, worktree-dirty\n');
    assert.equal(m.monitor().out, '');
    assert.deepEqual(m.closeCalls(), [CLOSE_ARGV('PLAN-A', SID.s1)], 'one attempt, no retry of a refusal that will not change');
  });

  it('puts the refusal of a closure after the REPORT of the same batch', (t) => {
    const m = launchedTrio(t);
    m.answer({ ok: false, reasons: ['unpushed-commits'] }, 1);
    m.append(jline('report', { ts: at(0), name: 'PLAN-A', ref: SID.s1.slice(0, 8), sessionId: SID.s1, to: 'ORCH-MAIN', summary: 'Verdict: done', verdict: 'done' }), verdictLine('PLAN-A', SID.s1, 'pushed'));
    assert.deepEqual(m.monitor().out.split('\n').filter(Boolean), ['REPORT PLAN-A verdict=done', 'CLOSE-REFUSED PLAN-A \u2014 unpushed-commits']);
  });

  it('never closes a session that the orchestrator did not launch', (t) => {
    const m = launchedTrio(t);
    m.append(verdictLine('PLAN-X', SID.s2, 'pushed'));
    m.control();
  });

  it('does not close on a report, even a clean `done` one: only the verdict `pushed` closes', (t) => {
    const m = launchedTrio(t);
    m.append(jline('report', { ts: at(0), name: 'PLAN-A', ref: SID.s1.slice(0, 8), sessionId: SID.s1, to: 'ORCH-MAIN', summary: 'Verdict: done', verdict: 'done' }));
    assert.equal(m.monitor().out, 'REPORT PLAN-A verdict=done\n');
    assert.deepEqual(m.closeCalls(), []);
    m.control();
  });

  it('does not close when a newer verdict says something remains', (t) => {
    const m = launchedTrio(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', at(2)), verdictLine('PLAN-A', SID.s1, 'remaining', at(0)));
    m.control();
  });

  it('does not close a session that was already closed', (t) => {
    const m = launchedTrio(t);
    m.append(jline('closed', { ts: at(1), name: 'PLAN-A', ref: SID.s1.slice(0, 8), sessionId: SID.s1, state: 'closed' }), verdictLine('PLAN-A', SID.s1, 'pushed', at(2)));
    m.control();
  });
});

// ---------------------------------------------------------------------------------------------
describe('closure on a pushed verdict: the transient refusals are retried', () => {
  /** The trio of the judges above, and a monitor whose clock (the one of the closure) is `minutes` after the real instant. */
  function retried(t) {
    const m = setup(t);
    m.append(launchedBy('PLAN-A', SID.s1, SID.orch), launchedBy('PLAN-B', SID.s3, SID.orch));
    m.arm();
    const env = { MAGCC_MONITOR_TEST_CLOSE: join(m.bin, 'close') };
    m.later = (minutes) => runScript(m.ctx, 'scripts/monitor.mjs', ['--once', '--harness', 'none'], {
      env: { ...env, MAGCC_MONITOR_TEST_NOW: new Date(Date.now() + minutes * 60_000).toISOString() },
    });
    return m;
  }
  const transient = (m, reasons = ['session-active']) => m.answer({ ok: false, reasons }, 1);
  const success = (m) => m.answer({ ok: true, reasons: [] }, 0);

  it('tries again after a transient refusal and closes once, with no refusal line at all', (t) => {
    const m = retried(t);
    const ts = at(0);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', ts));
    transient(m);
    assert.equal(m.later(0).out, '', 'a transient refusal says nothing');
    assert.equal(m.closeCalls().length, 1);
    assert.equal(existsSync(reservation(m.ctx, SID.s1, ts)), false, 'a transient refusal does not consume the closure: the reservation is released');
    success(m);
    const second = m.later(1);
    assert.equal(second.code, 0, second.err);
    assert.equal(second.out, '');
    assert.deepEqual(m.closeCalls(), [CLOSE_ARGV('PLAN-A', SID.s1), CLOSE_ARGV('PLAN-A', SID.s1)], 'the second try closed it');
    assert.equal(existsSync(reservation(m.ctx, SID.s1, ts)), true, 'a success consumes the closure');
    assert.equal(m.later(2).out, '');
    assert.equal(m.closeCalls().length, 2, 'and it is never run a third time');
  });

  it('waits 30 seconds between two tries', (t) => {
    const m = retried(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed'));
    transient(m);
    m.later(0);
    m.later(0.25);
    assert.equal(m.closeCalls().length, 1, 'after 15 seconds: not yet');
    m.later(0.6);
    assert.equal(m.closeCalls().length, 2, 'after 36 seconds: again');
  });

  it('says one line when the transient refusals last the 10 minutes, and not before', (t) => {
    const m = retried(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed'));
    transient(m);
    assert.equal(m.later(0).out, '');
    assert.equal(m.later(5).out, '');
    assert.equal(m.later(9).out, '', 'under the 10 minutes after the first try');
    assert.equal(m.closeCalls().length, 3);
    assert.equal(m.later(10.5).out, 'CLOSE-REFUSED PLAN-A \u2014 session-active\n');
    assert.equal(m.closeCalls().length, 4);
    assert.equal(m.later(12).out, '', 'the line is said once');
    assert.equal(m.later(20).out, '');
    assert.equal(m.closeCalls().length, 4, 'and the closure is consumed: no more tries');
  });

  it('retries state-unreadable and facts-unreadable too, but not a refusal that holds for another reason', (t) => {
    const m = retried(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed'));
    transient(m, ['state-unreadable', 'facts-unreadable']);
    assert.equal(m.later(0).out, '');
    assert.equal(m.later(1).out, '');
    assert.equal(m.closeCalls().length, 2, 'both are transient');
    transient(m, ['session-active', 'worktree-dirty']);
    assert.equal(m.later(2).out, 'CLOSE-REFUSED PLAN-A \u2014 session-active, worktree-dirty\n', 'a durable reason among them makes the refusal durable');
    assert.equal(m.later(3).out, '');
    assert.equal(m.closeCalls().length, 3);
  });

  it('does not retry an answer that is not a refusal with reasons (a crash is durable)', (t) => {
    const m = retried(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed'));
    m.answer('not a refusal', 2);
    assert.equal(m.later(0).out, 'CLOSE-REFUSED PLAN-A \u2014 close-failed\n');
    assert.equal(m.later(1).out, '');
    assert.equal(m.closeCalls().length, 1);
  });

  it('does not run a retry that another monitor holds: two monitors never close twice', (t) => {
    const m = retried(t);
    const ts = at(0);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', ts));
    transient(m);
    m.later(0);
    mkdirSync(reservation(m.ctx, SID.s1, ts), { recursive: true });
    success(m);
    assert.equal(m.later(1).out, '');
    assert.equal(m.closeCalls().length, 1, 'the folder of the other monitor is respected on a retry too');
  });

  it('forgets the retry of a session that was closed meanwhile', (t) => {
    const m = retried(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', at(2)));
    transient(m);
    m.later(0);
    m.append(jline('closed', { ts: at(0), name: 'PLAN-A', ref: SID.s1.slice(0, 8), sessionId: SID.s1, state: 'closed' }));
    assert.equal(m.later(1).out, '');
    assert.equal(m.closeCalls().length, 1, 'a closed session is not tried again');
    const folder = join(m.ctx.state, 'monitor', 'closures');
    assert.deepEqual(existsSync(folder) ? readdirSync(folder) : [], [], 'nothing is left to wait for');
  });
});

// ---------------------------------------------------------------------------------------------
describe('closure on a pushed verdict: what is never closed', () => {
  function trio(t, launchedAt = at(120)) {
    const m = setup(t);
    m.append(launchedBy('PLAN-A', SID.s1, SID.orch, { ts: launchedAt }), launchedBy('PLAN-B', SID.s3, SID.orch));
    m.arm();
    m.control = () => {
      m.append(verdictLine('PLAN-B', SID.s3, 'pushed', at(0)));
      assert.equal(m.monitor().out, '');
      assert.deepEqual(m.closeCalls(), [CLOSE_ARGV('PLAN-B', SID.s3)], 'the control was closed, and nothing else');
    };
    return m;
  }
  const stateLine = (state, ts) => jline('state', { ts, name: 'PLAN-A', ref: SID.s1.slice(0, 8), sessionId: SID.s1, state });

  it('does not close on a verdict that is 25 hours old', (t) => {
    const m = trio(t, at(30 * 60));
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', at(25 * 60)));
    m.control();
  });

  it('does not close on a verdict that is older than the launch of the session', (t) => {
    const m = trio(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', at(130)));
    m.control();
  });

  it('does not close on a verdict that another name wrote for the session id', (t) => {
    const m = trio(t);
    m.append(verdictLine('PLAN-OTHER', SID.s1, 'pushed', at(0)));
    m.control();
  });

  it('does not close a session that went back to work after its verdict (a working or blocked state line)', (t) => {
    const m = trio(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', at(5)), stateLine('working', at(1)));
    m.control();
  });

  it('does not close a session that reported after its verdict', (t) => {
    const m = trio(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', at(5)),
      jline('report', { ts: at(1), name: 'PLAN-A', ref: SID.s1.slice(0, 8), sessionId: SID.s1, to: 'SOMEONE', summary: 'Verdict: done', verdict: 'done' }));
    m.control();
  });

  it('still closes when the working state line is older than the verdict, or the newer one is not an active state', (t) => {
    const m = trio(t);
    m.append(stateLine('working', at(9)), verdictLine('PLAN-A', SID.s1, 'pushed', at(5)), stateLine('idle', at(1)), stateLine('working', at(5.5)));
    assert.equal(m.monitor().out, '');
    assert.deepEqual(m.closeCalls(), [CLOSE_ARGV('PLAN-A', SID.s1)], 'an idle line, and a working line before the verdict, do not stop it');
  });

  it('closes nothing while a line of the registry cannot be read, and closes once it is repaired', (t) => {
    const m = trio(t);
    m.append(verdictLine('PLAN-A', SID.s1, 'pushed', at(0)));
    const good = readJournal(m.ctx);
    appendFileSync(journalFile(m.ctx), 'this is not json\n');
    const broken = m.monitor();
    assert.equal(broken.code, 0, broken.err);
    assert.deepEqual(m.closeCalls(), [], 'a broken line: no closure at all');
    writeJournal(m.ctx, good);
    assert.equal(m.monitor().out, '');
    assert.deepEqual(m.closeCalls(), [CLOSE_ARGV('PLAN-A', SID.s1)], 'the same verdict closes once the line is gone: it was the line that blocked it');
  });
});
