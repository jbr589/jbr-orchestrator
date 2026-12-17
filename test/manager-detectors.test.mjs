// Tests of the 14 generic detectors of the manager (deriveReport of scripts/lib/manager-core.mjs), each with at
// least one positive and one negative case on fixtures.
//
//   hygiene    worktree-removable  worktree-to-check  worktree-protected  branch-never-pushed  branch-ahead  uncommitted
//              change-open  pipeline-failed  forge-unavailable  protections-unreadable  session-stale
//   conflicts  same-plan  same-branch  checkout-off-default
//
// Rules written here (never read back from the code under test):
//   - a worktree is IDLE when its last activity is strictly more than 14 days old (14 days exactly is not idle);
//     a null date is not idle, an unreadable date warns and is not idle;
//   - a worktree is proposed for removal only when it is idle, no protection covers it, the protections could be read,
//     the forge was asked and answered, its branch is proved merged and no open change has it as a source branch;
//     whatever is missing, nothing is ever proposed (fail-closed): at most "to check";
//   - protections, in this order: referenced (a referenced path is the worktree or under it), configured (the worktree
//     is a configured path or under it), live-session (an open session whose process is alive has its cwd in the
//     worktree or a resolved worktree equal to it), uncommitted (a status that is not empty, or unreadable);
//     the two first have opposite directions of inclusion, and a sibling that only shares a prefix is never covered;
//   - a session is alive when its display is `alive`; it protects when it is open and its process is alive.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DAY, DEAD, NOW, WT_DONE, assertMatch, base, derive, forgeScenario, iso, kindsOf, ofKind, registryUnreadable, session } from './fixtures/manager/builders.mjs';

const W = '/srv/u1/wt/alpha-done';
const WORKTREE_KINDS = ['worktree-removable', 'worktree-to-check', 'worktree-protected'];
const worktreeKindsOf = (report) => kindsOf(report).filter((kind) => WORKTREE_KINDS.includes(kind));
const idle = (days, over = {}) => ({ ...WT_DONE, lastActivityAt: iso(NOW - days * DAY), ...over });

// ---------------------------------------------------------------------------------------------
describe('detector worktree-removable', () => {
  it('proposes the two commands for an idle worktree whose branch is merged, without protection', async () => {
    const report = await derive(forgeScenario());
    assert.deepEqual(worktreeKindsOf(report), ['worktree-removable']);
    const [finding] = ofKind(report, 'worktree-removable');
    assertMatch(finding, {
      role: 'hygiene',
      severity: 'attention',
      repo: 'alpha',
      source: { path: '~/wt/alpha-done', origin: 'repo' },
      params: { ageDays: 47, branch: 'feat/done', mainPath: '~/src/alpha', worktreePath: '~/wt/alpha-done' },
    });
    assert.ok(finding.summary.includes('47') && finding.summary.includes('feat/done'), finding.summary);
    assert.ok(finding.proposal.includes('worktree remove ~/wt/alpha-done'), finding.proposal);
    assert.ok(finding.proposal.includes('branch -d feat/done'), finding.proposal);
  });

  it('keeps the 14 day bound strict: 13 days and 14 days exactly are active, 14 days + 1 ms and 15 days are idle', async () => {
    for (const age of [13 * DAY, 14 * DAY]) assert.deepEqual(worktreeKindsOf(await derive(forgeScenario(idle(0, { lastActivityAt: iso(NOW - age) })))), [], `age ${age}`);
    for (const age of [14 * DAY + 1, 15 * DAY]) assert.deepEqual(worktreeKindsOf(await derive(forgeScenario(idle(0, { lastActivityAt: iso(NOW - age) })))), ['worktree-removable'], `age ${age}`);
  });

  it('does not treat a null activity as idle, and warns about an unreadable one', async () => {
    const unknown = await derive(forgeScenario(idle(0, { lastActivityAt: null })));
    assert.deepEqual(worktreeKindsOf(unknown), []);
    assert.deepEqual(unknown.warnings, []);
    const unreadable = await derive(forgeScenario(idle(0, { lastActivityAt: 'not-a-date' })));
    assert.deepEqual(worktreeKindsOf(unreadable), []);
    assert.equal(unreadable.warnings.length, 1);
  });

  it('compares instants, not text: an offset on the date changes nothing about the age', async () => {
    const collect = forgeScenario(idle(0, { lastActivityAt: '2026-10-31T14:00:00+02:00' }));
    assert.equal(ofKind(await derive(collect), 'worktree-removable')[0].params.ageDays, 47);
  });

  it('proposes nothing without the proof of the merge', async () => {
    const notMerged = await derive(forgeScenario(WT_DONE, { mergedBranches: [] }));
    assert.deepEqual(worktreeKindsOf(notMerged), [], 'a branch that is not merged is the business of the branch and change detectors');
    const change = { number: 9, title: 'T', sourceBranch: 'feat/done', url: 'https://example.com/org/alpha/-/merge_requests/9', pipeline: null };
    const withChange = await derive(forgeScenario(WT_DONE, { openChanges: [change] }));
    assert.deepEqual(worktreeKindsOf(withChange), [], 'an open change on the same branch blocks the removal');
  });

  it('never proposes the main checkout, even off its default branch', async () => {
    const collect = base();
    collect.repos[0].main.branch = 'feat/x';
    assert.deepEqual(worktreeKindsOf(await derive(collect)), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('detector worktree-to-check', () => {
  const only = async (collect, reason) => {
    const report = await derive(collect);
    assert.deepEqual(ofKind(report, 'worktree-removable'), [], reason);
    const found = ofKind(report, 'worktree-to-check');
    assert.equal(found.length, 1, reason);
    assertMatch(found[0], { role: 'hygiene', severity: 'info', repo: 'alpha', source: { path: '~/wt/alpha-done', origin: 'repo' }, params: { reason } });
    assert.ok(typeof found[0].proposal === 'string' && found[0].proposal !== '', 'a thing to do is proposed');
    return report;
  };

  it('asks to check, never to remove, without --forge', async () => {
    const collect = forgeScenario();
    collect.forge = false;
    delete collect.repos[0].forgeFacts;
    await only(collect, 'no-forge');
  });

  it('ignores a forge fact that the collection did not ask for', async () => {
    const collect = forgeScenario();
    collect.forge = false;
    await only(collect, 'no-forge');
  });

  it('asks to check, and reports the forge as unavailable, when the forge does not answer', async () => {
    const collect = forgeScenario(WT_DONE, { ok: false, error: 'HTTP 500', mergedBranches: ['feat/done'] });
    const report = await only(collect, 'forge-unavailable');
    assert.equal(ofKind(report, 'forge-unavailable').length, 1);
  });

  it('asks to check a detached HEAD', async () => {
    await only(forgeScenario(idle(47, { branch: null })), 'detached-head');
  });

  it('asks to check a worktree whose directory is gone, even a recently active one', async () => {
    await only(forgeScenario(idle(1, { prunable: true })), 'missing-directory');
  });

  it('asks to check, and proposes nothing, when the protections cannot be read', async () => {
    const report = await only(registryUnreadable(forgeScenario()), 'protections-unreadable');
    assert.equal(ofKind(report, 'protections-unreadable').length, 1);
  });

  it('says nothing about an active worktree', async () => {
    assert.deepEqual(worktreeKindsOf(await derive(forgeScenario(idle(3)))), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('detector worktree-protected', () => {
  async function protectedBy(mutate, reasons) {
    const collect = forgeScenario();
    mutate(collect);
    const report = await derive(collect);
    assert.deepEqual(ofKind(report, 'worktree-removable'), [], `${reasons}: a protected worktree is never proposed`);
    const found = ofKind(report, 'worktree-protected');
    assert.equal(found.length, 1, `${reasons}`);
    assertMatch(found[0], { role: 'hygiene', severity: 'info', repo: 'alpha', source: { path: '~/wt/alpha-done', origin: 'repo' }, proposal: null, params: { reasons } });
    return report;
  }

  async function unprotected(mutate) {
    const collect = forgeScenario();
    mutate(collect);
    const report = await derive(collect);
    assert.deepEqual(ofKind(report, 'worktree-protected'), []);
    assert.equal(ofKind(report, 'worktree-removable').length, 1);
  }

  it('is protected by a live session whose cwd is the worktree, a folder under it, or whose resolved worktree is it', async () => {
    await protectedBy((c) => { c.sessions.entries = [session('s1', { cwd: W })]; }, ['live-session']);
    await protectedBy((c) => { c.sessions.entries = [session('s1', { cwd: `${W}/packages/core` })]; }, ['live-session']);
    await protectedBy((c) => { c.sessions.entries = [session('s1', { resolvedWorktrees: [{ path: W, commonDir: '/srv/u1/src/alpha/.git', branch: 'feat/done' }] })]; }, ['live-session']);
  });

  it('is protected by a session that is open with a live process even when its display is no longer alive', async () => {
    await protectedBy((c) => { c.sessions.entries = [session('s1', { cwd: W, display: 'unknown' })]; }, ['live-session']);
  });

  it('is not protected by a session that has ended, whose process is dead, or whose cwd only shares a prefix', async () => {
    await unprotected((c) => { c.sessions.entries = [session('s1', { cwd: W, ...DEAD, alive: true })]; });
    await unprotected((c) => { c.sessions.entries = [session('s2', { cwd: W, alive: false, display: 'unknown' })]; });
    await unprotected((c) => { c.sessions.entries = [session('s3', { cwd: `${W}2/sub` })]; });
  });

  it('is protected by what is not committed, whatever the status says, even unreadable', async () => {
    await protectedBy((c) => { c.repos[0].worktrees[0].status = [' M a.txt']; }, ['uncommitted']);
    await protectedBy((c) => { c.repos[0].worktrees[0].status = null; }, ['uncommitted']);
  });

  it('is protected by a referenced path that is the worktree or under it, and by nothing else', async () => {
    await protectedBy((c) => { c.protections.referencedPaths = [W]; }, ['referenced']);
    await protectedBy((c) => { c.protections.referencedPaths = [`${W}/run/unit.sh`]; }, ['referenced']);
    await unprotected((c) => { c.protections.referencedPaths = [`${W}2/run`]; });
    await unprotected((c) => { c.protections.referencedPaths = ['/srv/u1/wt']; });
  });

  it('is protected by a configured path that is the worktree or above it, and by nothing else', async () => {
    await protectedBy((c) => { c.protections.withinPaths = [W]; }, ['configured']);
    await protectedBy((c) => { c.protections.withinPaths = ['/srv/u1/wt']; }, ['configured']);
    await unprotected((c) => { c.protections.withinPaths = [`${W}2`]; });
    await unprotected((c) => { c.protections.withinPaths = [`${W}/sub`]; });
  });

  it('lists every reason, in the order referenced, configured, live-session, uncommitted', async () => {
    await protectedBy((c) => {
      c.repos[0].worktrees[0].status = [' M a.txt'];
      c.sessions.entries = [session('s1', { cwd: W })];
      c.protections.withinPaths = [W];
      c.protections.referencedPaths = [W];
    }, ['referenced', 'configured', 'live-session', 'uncommitted']);
  });

  it('protects an idle worktree whose merge is not proved, and says nothing about an active one', async () => {
    const notMerged = forgeScenario(WT_DONE, { mergedBranches: [] });
    notMerged.repos[0].worktrees[0].status = [' M a.txt'];
    assert.equal(ofKind(await derive(notMerged), 'worktree-protected').length, 1);
    const active = forgeScenario(idle(5, { status: [' M a.txt'] }));
    assert.deepEqual(worktreeKindsOf(await derive(active)), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('detectors branch-never-pushed and branch-ahead', () => {
  const withBranch = (branch) => {
    const collect = base();
    collect.repos[0].branches.push({ name: 'feat/x', upstream: null, upstreamGone: false, originRef: false, ahead: null, unpushed: 0, ...branch });
    return collect;
  };

  it('reports a branch with commits that no remote branch holds', async () => {
    const report = await derive(withBranch({ unpushed: 2 }));
    const [finding] = ofKind(report, 'branch-never-pushed');
    assertMatch(finding, { role: 'hygiene', severity: 'attention', repo: 'alpha', source: { path: '~/src/alpha', origin: 'repo' }, params: { branch: 'feat/x', unpushed: 2 } });
    assert.equal(ofKind(report, 'branch-never-pushed').length, 1);
  });

  it('counts a branch whose upstream is gone and that has no remote copy', async () => {
    const report = await derive(withBranch({ upstream: 'origin/feat/x', upstreamGone: true, unpushed: 1 }));
    assert.equal(ofKind(report, 'branch-never-pushed').length, 1);
  });

  it('reports nothing for 0 commits, for a remote copy, or for a valid upstream', async () => {
    assert.deepEqual(ofKind(await derive(withBranch({ unpushed: 0 })), 'branch-never-pushed'), []);
    assert.deepEqual(ofKind(await derive(withBranch({ originRef: true, unpushed: 3 })), 'branch-never-pushed'), []);
    assert.deepEqual(ofKind(await derive(withBranch({ upstream: 'origin/feat/x', unpushed: 3 })), 'branch-never-pushed'), []);
  });

  it('reports a branch that is ahead of its upstream, or of origin/<branch> when it has no upstream', async () => {
    const withUpstream = await derive(withBranch({ upstream: 'origin/feat/x', originRef: true, ahead: 3 }));
    assertMatch(ofKind(withUpstream, 'branch-ahead')[0], {
      role: 'hygiene', severity: 'attention', repo: 'alpha', source: { path: '~/src/alpha', origin: 'repo' },
      params: { branch: 'feat/x', ahead: 3, upstream: 'origin/feat/x', mainPath: '~/src/alpha' },
    });
    const withoutUpstream = await derive(withBranch({ originRef: true, ahead: 2 }));
    assertMatch(ofKind(withoutUpstream, 'branch-ahead')[0], { params: { branch: 'feat/x', ahead: 2, upstream: 'origin/feat/x' } });
    assert.deepEqual(ofKind(withoutUpstream, 'branch-never-pushed'), []);
  });

  it('reports nothing when ahead is 0 or unknown, or when the upstream is gone and there is no remote copy', async () => {
    assert.deepEqual(ofKind(await derive(withBranch({ upstream: 'origin/feat/x', ahead: 0 })), 'branch-ahead'), []);
    assert.deepEqual(ofKind(await derive(withBranch({ upstream: 'origin/feat/x', ahead: null })), 'branch-ahead'), []);
    assert.deepEqual(ofKind(await derive(withBranch({ upstream: 'origin/feat/x', upstreamGone: true, ahead: 4 })), 'branch-ahead'), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('detector uncommitted', () => {
  it('reports the main checkout with changes, counts them and names at most five', async () => {
    const collect = base();
    collect.repos[0].main.status = [' M a.txt', '?? b.txt'];
    const report = await derive(collect);
    const [finding] = ofKind(report, 'uncommitted');
    assertMatch(finding, { role: 'hygiene', severity: 'info', repo: 'alpha', source: { path: '~/src/alpha', origin: 'repo' }, params: { modified: 1, untracked: 1 } });
    assert.ok(finding.params.names.includes('a.txt') && finding.params.names.includes('b.txt'), JSON.stringify(finding.params));
    const many = base();
    many.repos[0].main.status = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => ` M ${name}.txt`);
    assert.equal(ofKind(await derive(many), 'uncommitted')[0].params.names.length, 5);
  });

  it('reports nothing for a clean checkout, and only a warning for an unreadable status', async () => {
    assert.deepEqual(ofKind(await derive(base()), 'uncommitted'), []);
    const unreadable = base();
    unreadable.repos[0].main.status = null;
    const report = await derive(unreadable);
    assert.deepEqual(ofKind(report, 'uncommitted'), []);
    assert.equal(report.warnings.length, 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('detector checkout-off-default', () => {
  it('reports a main checkout that is not on the default branch, a detached HEAD included', async () => {
    const off = base();
    off.repos[0].main.branch = 'feat/x';
    const [finding] = ofKind(await derive(off), 'checkout-off-default');
    assertMatch(finding, { role: 'conflicts', severity: 'attention', repo: 'alpha', source: { path: '~/src/alpha', origin: 'repo' } });
    assert.ok(finding.summary.includes('feat/x'), finding.summary);
    const detached = base();
    detached.repos[0].main.branch = null;
    assert.equal(ofKind(await derive(detached), 'checkout-off-default').length, 1);
  });

  it('reports nothing on the default branch', async () => {
    assert.deepEqual(ofKind(await derive(base()), 'checkout-off-default'), []);
  });

  it('falls back to main, with a warning, when the default branch is unknown', async () => {
    const onMain = base();
    onMain.repos[0].main.defaultBranch = null;
    const first = await derive(onMain);
    assert.deepEqual(ofKind(first, 'checkout-off-default'), []);
    assert.equal(first.warnings.length, 1);
    const elsewhere = base();
    elsewhere.repos[0].main.defaultBranch = null;
    elsewhere.repos[0].main.branch = 'feat/y';
    assert.equal(ofKind(await derive(elsewhere), 'checkout-off-default').length, 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('detectors change-open, pipeline-failed, forge-unavailable and protections-unreadable', () => {
  const CHANGE = (number, sourceBranch, pipeline) => ({ number, title: `Change ${number}`, sourceBranch, url: `https://example.com/org/alpha/-/merge_requests/${number}`, pipeline });

  it('reports each open change, with its URL as the source', async () => {
    const report = await derive(forgeScenario(idle(1), { openChanges: [CHANGE(7, 'feat/a', null), CHANGE(8, 'feat/b', 'success')] }));
    const found = ofKind(report, 'change-open');
    assert.equal(found.length, 2);
    assertMatch(found[0], { role: 'hygiene', severity: 'info', repo: 'alpha', source: { path: 'https://example.com/org/alpha/-/merge_requests/7', origin: 'forge' }, params: { number: 7, title: 'Change 7', sourceBranch: 'feat/a' } });
  });

  it('reports no change without --forge, nor when the forge failed', async () => {
    const off = forgeScenario(idle(1), { openChanges: [CHANGE(7, 'feat/a', null)] });
    off.forge = false;
    assert.deepEqual(ofKind(await derive(off), 'change-open'), []);
    const failed = forgeScenario(idle(1), { ok: false, error: 'HTTP 500', openChanges: [CHANGE(7, 'feat/a', null)] });
    assert.deepEqual(ofKind(await derive(failed), 'change-open'), []);
  });

  it('reports a failed pipeline of an open change, with the URL of the change, and none for success, running or unknown', async () => {
    const report = await derive(forgeScenario(idle(1), { openChanges: [CHANGE(7, 'feat/a', 'failed'), CHANGE(8, 'feat/b', 'success'), CHANGE(9, 'feat/c', 'running'), CHANGE(10, 'feat/d', null)] }));
    const found = ofKind(report, 'pipeline-failed');
    assert.equal(found.length, 1);
    assertMatch(found[0], { role: 'hygiene', severity: 'attention', repo: 'alpha', source: { path: 'https://example.com/org/alpha/-/merge_requests/7', origin: 'forge' } });
  });

  it('reports a failed pipeline of the default branch, with the URL of the pipeline', async () => {
    const report = await derive(forgeScenario(idle(1), { defaultPipeline: { status: 'failed', url: 'https://example.com/org/alpha/-/pipelines/77' } }));
    const found = ofKind(report, 'pipeline-failed');
    assert.equal(found.length, 1);
    assertMatch(found[0], { severity: 'attention', source: { path: 'https://example.com/org/alpha/-/pipelines/77', origin: 'forge' } });
    for (const status of ['success', 'running', null]) {
      assert.deepEqual(ofKind(await derive(forgeScenario(idle(1), { defaultPipeline: { status, url: 'https://example.com/org/alpha/-/pipelines/1' } })), 'pipeline-failed'), [], `${status}`);
    }
  });

  it('reports a forge that does not answer, with its label as the source and the 429 case flagged', async () => {
    const [finding] = ofKind(await derive(forgeScenario(idle(1), { ok: false, error: 'HTTP 500' })), 'forge-unavailable');
    assertMatch(finding, { role: 'hygiene', severity: 'info', repo: 'alpha', source: { path: 'example.com/org/alpha', origin: 'forge' }, params: { error: 'HTTP 500', rateLimited: false } });
    const [limited] = ofKind(await derive(forgeScenario(idle(1), { ok: false, error: 'HTTP 429 Rate limit' })), 'forge-unavailable');
    assert.equal(limited.params.rateLimited, true);
    assert.deepEqual(ofKind(await derive(forgeScenario(idle(1))), 'forge-unavailable'), []);
  });

  it('reports a protection source that cannot be read, once, for the machine and not for a repository', async () => {
    const report = await derive(registryUnreadable(base()));
    const found = ofKind(report, 'protections-unreadable');
    assert.equal(found.length, 1);
    assertMatch(found[0], { role: 'hygiene', severity: 'attention', repo: null, source: { path: 'protections', origin: 'machine' }, params: { unreadable: ['sessions'] } });
    assert.deepEqual(report.protections, { readable: false });
    assert.deepEqual(ofKind(await derive(base()), 'protections-unreadable'), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('detector session-stale', () => {
  it('reports an open session whose process is gone, in an included repository', async () => {
    const collect = base();
    collect.sessions.entries = [session('s3', { alive: false, display: 'unknown', startedAt: '2026-12-10T09:00:00.000Z' })];
    const [finding] = ofKind(await derive(collect), 'session-stale');
    assertMatch(finding, { role: 'hygiene', severity: 'info', repo: 'alpha', source: { path: '~/src/alpha', origin: 'repo' }, params: { sessionId: 's3', startedAt: '2026-12-10T09:00:00.000Z' } });
    assert.ok(typeof finding.proposal === 'string' && finding.proposal !== '');
  });

  it('reports nothing for a live process (even a session too old to display as alive) or for a session that ended', async () => {
    const collect = base();
    collect.sessions.entries = [
      session('s1'),
      session('s2', { display: 'unknown' }),
      session('s3', { ...DEAD }),
    ];
    assert.deepEqual(ofKind(await derive(collect), 'session-stale'), []);
  });

  it('does not name a stale session of a repository that is out of the scope', async () => {
    const collect = base();
    collect.sessions.entries = [session('zz-stale-hidden', { alive: false, display: 'unknown', cwd: '/srv/u1/src/zz-other', cwdCommonDir: null })];
    const report = await derive(collect);
    assert.deepEqual(ofKind(report, 'session-stale'), []);
    assert.ok(!JSON.stringify(report).includes('zz-stale-hidden'));
  });
});

// ---------------------------------------------------------------------------------------------
describe('detector same-plan', () => {
  const claim = (sessionId, plan = 'plan-a', over = {}) => session(sessionId, { artifacts: [{ type: 'plan', ref: plan }], ...over });

  it('reports one conflict for two live sessions on the same plan, with the session ids sorted', async () => {
    const collect = base();
    collect.sessions.entries = [claim('s2'), claim('s1')];
    const report = await derive(collect);
    assert.equal(ofKind(report, 'same-plan').length, 1);
    assertMatch(ofKind(report, 'same-plan')[0], { role: 'conflicts', severity: 'attention', repo: 'alpha', source: { path: 'plan-a' }, params: { plan: 'plan-a', sessionIds: ['s1', 's2'] } });
  });

  it('lists all the sessions of a conflict of three in one finding', async () => {
    const collect = base();
    collect.sessions.entries = [claim('s1'), claim('s2'), claim('s3')];
    const found = ofKind(await derive(collect), 'same-plan');
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].params.sessionIds, ['s1', 's2', 's3']);
  });

  it('is not a conflict when one session cites a plan twice, when the plans differ, or when the other sessions are not alive', async () => {
    const twice = base();
    twice.sessions.entries = [session('s1', { artifacts: [{ type: 'plan', ref: 'plan-a' }, { type: 'plan', ref: 'plan-a' }] })];
    assert.deepEqual(ofKind(await derive(twice), 'same-plan'), []);
    const different = base();
    different.sessions.entries = [claim('s1', 'plan-a'), claim('s2', 'plan-b')];
    assert.deepEqual(ofKind(await derive(different), 'same-plan'), []);
    const dead = base();
    dead.sessions.entries = [claim('s1'), claim('s2', 'plan-a', { ...DEAD }), claim('s3', 'plan-a', { alive: false, display: 'unknown' })];
    assert.deepEqual(ofKind(await derive(dead), 'same-plan'), []);
  });

  it('ignores the artifacts of another type as a claim and tolerates a type it does not know', async () => {
    const collect = base();
    const extras = [{ type: 'idea', ref: 'idea-q' }, { type: 'adr', ref: 'adr-z' }, { type: 'unheard-of', ref: 'x' }];
    collect.sessions.entries = [claim('s1', 'plan-a', { artifacts: [...extras, { type: 'plan', ref: 'plan-a' }] }), claim('s2')];
    const withExtras = await derive(collect);
    assert.deepEqual(ofKind(withExtras, 'same-plan').map((f) => f.params.sessionIds), [['s1', 's2']]);
    const lonely = base();
    lonely.sessions.entries = [session('s1', { artifacts: extras }), claim('s2')];
    assert.deepEqual(ofKind(await derive(lonely), 'same-plan'), []);
  });

  it('ignores a session that is out of the scope', async () => {
    const collect = base();
    collect.sessions.entries = [claim('s1'), claim('zz-far', 'plan-a', { cwd: '/srv/u1/elsewhere', cwdCommonDir: null })];
    assert.deepEqual(ofKind(await derive(collect), 'same-plan'), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('detector same-branch', () => {
  const Y = '/srv/u1/wt/alpha-y';
  const withWorktree = () => {
    const collect = base();
    collect.repos[0].branches.push({ name: 'plan/y', upstream: null, upstreamGone: false, originRef: true, ahead: 0, unpushed: 0 });
    collect.repos[0].worktrees = [{ path: Y, branch: 'plan/y', head: '9a9a9a9', prunable: false, lastActivityAt: iso(NOW - DAY), status: [] }];
    return collect;
  };
  const inY = (sessionId, cwd = Y, over = {}) => session(sessionId, { cwd, cwdWorktree: Y, cwdBranch: 'plan/y', ...over });

  it('reports two live sessions in the same linked worktree, with the worktree as the source', async () => {
    const collect = withWorktree();
    collect.sessions.entries = [inY('s1'), inY('s3', `${Y}/sub`)];
    const found = ofKind(await derive(collect), 'same-branch');
    assert.equal(found.length, 1);
    assertMatch(found[0], { role: 'conflicts', severity: 'attention', repo: 'alpha', source: { path: '~/wt/alpha-y', origin: 'repo' } });
    for (const needle of ['plan/y', 's1', 's3']) assert.ok(found[0].summary.includes(needle), `${needle} in ${found[0].summary}`);
  });

  it('counts a worktree that a session claims through an artifact', async () => {
    const collect = withWorktree();
    collect.sessions.entries = [
      session('s1', { artifacts: [{ type: 'worktree', ref: Y }], resolvedWorktrees: [{ path: Y, commonDir: '/srv/u1/src/alpha/.git', branch: 'plan/y' }] }),
      inY('s3'),
    ];
    assert.equal(ofKind(await derive(collect), 'same-branch').length, 1);
  });

  it('reports a local branch claimed by two sessions, with the main checkout as the source when no worktree holds it', async () => {
    const collect = base();
    collect.repos[0].branches.push({ name: 'feat/x', upstream: null, upstreamGone: false, originRef: false, ahead: null, unpushed: 1 });
    const claimed = { artifacts: [{ type: 'branch', ref: 'feat/x' }] };
    collect.sessions.entries = [session('s1', claimed), session('s2', claimed)];
    const found = ofKind(await derive(collect), 'same-branch');
    assert.equal(found.length, 1);
    assertMatch(found[0], { source: { path: '~/src/alpha', origin: 'repo' } });
    const unknown = base();
    const ghost = { artifacts: [{ type: 'branch', ref: 'feat/ghost' }] };
    unknown.sessions.entries = [session('s1', ghost), session('s2', ghost)];
    assert.deepEqual(ofKind(await derive(unknown), 'same-branch'), [], 'a branch that is not local is no claim');
  });

  it('reports a change claimed by two sessions, with its URL as the source, and ignores the change of another project', async () => {
    const url = 'https://example.com/org/alpha/-/merge_requests/7';
    const collect = base();
    collect.sessions.entries = [session('s1', { artifacts: [{ type: 'mr', ref: url }] }), session('s2', { artifacts: [{ type: 'mr', ref: url }] })];
    const found = ofKind(await derive(collect), 'same-branch');
    assert.equal(found.length, 1);
    assertMatch(found[0], { source: { path: url, origin: 'forge' } });
    const other = base();
    const foreign = [{ type: 'mr', ref: 'https://example.com/org/zz-other/-/merge_requests/1' }];
    other.sessions.entries = [session('s1', { artifacts: foreign }), session('s2', { artifacts: foreign })];
    assert.deepEqual(ofKind(await derive(other), 'same-branch'), []);
  });

  it('is not a conflict for two sessions in the same main checkout, for a dead session, or for one session alone', async () => {
    const shared = base();
    shared.sessions.entries = [session('s1'), session('s2')];
    assert.deepEqual(ofKind(await derive(shared), 'same-branch'), []);
    const dead = withWorktree();
    dead.sessions.entries = [inY('s1'), inY('s3', Y, { ...DEAD })];
    assert.deepEqual(ofKind(await derive(dead), 'same-branch'), []);
    const alone = withWorktree();
    alone.sessions.entries = [inY('s1')];
    assert.deepEqual(ofKind(await derive(alone), 'same-branch'), []);
  });
});


// ---------------------------------------------------------------------------------------------
// Review fixes of phase 4. Law (scope first): a path that the configuration excludes, or that lies in no included
// repository, is never named by a finding, by its source, its params, its summary, its proposal or a warning: it is
// only counted in scope.outOfScope.
const SECRET = '/srv/u1/wt/alpha-secret';
const CLIENTS = '/srv/u1/clients';
const ALPHA_COMMON = '/srv/u1/src/alpha/.git';

/** Two live sessions of the scope that both cite the worktree SECRET, which the configuration excludes. */
function secretWorktreeScenario({ listed }) {
  const collect = base();
  collect.scope.excludedCount = 1;
  collect.scope.excludedPaths = [SECRET, CLIENTS];
  collect.repos[0].branches.push({ name: 'feat/hidden', upstream: 'origin/feat/hidden', upstreamGone: false, originRef: true, ahead: 0, unpushed: 0 });
  if (listed) collect.repos[0].worktrees = [{ path: SECRET, branch: 'feat/hidden', head: '5ec5ec5', prunable: false, lastActivityAt: null, status: [] }];
  const cites = { artifacts: [{ type: 'worktree', ref: SECRET }], resolvedWorktrees: [{ path: SECRET, commonDir: ALPHA_COMMON, branch: 'feat/hidden' }] };
  collect.sessions.entries = [session('s1', cites), session('s2', cites)];
  return collect;
}

/** Fails, naming where, when one of `needles` appears anywhere in the report (findings and warnings). */
function assertNeverNamed(report, needles) {
  for (const finding of report.findings) {
    const text = JSON.stringify(finding);
    for (const needle of needles) assert.ok(!text.includes(needle), `the finding ${finding.kind} names ${needle}: ${text}`);
  }
  for (const warning of report.warnings) {
    for (const needle of needles) assert.ok(!warning.includes(needle), `a warning names ${needle}: ${warning}`);
  }
}

describe('judge C1a: same-branch never names a worktree that the scope excludes', () => {
  it('reports no conflict through an excluded worktree that two live sessions cite, and names neither its path nor its branch', async () => {
    const report = await derive(secretWorktreeScenario({ listed: true }));
    assert.deepEqual(ofKind(report, 'same-branch'), [], 'the conflict is on an excluded worktree');
    assertNeverNamed(report, ['alpha-secret', 'feat/hidden']);
  });

  it('counts that excluded worktree in scope.outOfScope even when the collection did not list it', async () => {
    const report = await derive(secretWorktreeScenario({ listed: false }));
    assert.deepEqual(ofKind(report, 'same-branch'), []);
    assertNeverNamed(report, ['alpha-secret', 'feat/hidden']);
    assert.ok(report.scope.outOfScope >= 1, `outOfScope is ${report.scope.outOfScope}, the excluded worktree was not counted`);
  });

  it('still reports the conflict on an included worktree next to the excluded one', async () => {
    const included = '/srv/u1/wt/alpha-y';
    const collect = secretWorktreeScenario({ listed: true });
    collect.repos[0].branches.push({ name: 'plan/y', upstream: null, upstreamGone: false, originRef: true, ahead: 0, unpushed: 0 });
    collect.repos[0].worktrees.push({ path: included, branch: 'plan/y', head: '9a9a9a9', prunable: false, lastActivityAt: iso(NOW - DAY), status: [] });
    const inY = { cwd: included, cwdWorktree: included, cwdBranch: 'plan/y' };
    collect.sessions.entries = [...collect.sessions.entries, session('s3', inY), session('s4', inY)];
    const report = await derive(collect);
    const found = ofKind(report, 'same-branch');
    assert.equal(found.length, 1, JSON.stringify(found));
    assertMatch(found[0], { source: { path: '~/wt/alpha-y', origin: 'repo' }, params: { branch: 'plan/y', sessionIds: ['s3', 's4'] } });
    assertNeverNamed(report, ['alpha-secret', 'feat/hidden']);
  });
});

describe('judge C1b: same-plan never names a plan outside the included repositories', () => {
  const cite = (plan) => ({ artifacts: [{ type: 'plan', ref: plan }] });
  const twoOn = (plan, ids = ['s1', 's2']) => ids.map((id) => session(id, cite(plan)));

  it('does not name a plan under an excluded path, only counts it, and keeps reporting a plan of the scope', async () => {
    const collect = base();
    collect.scope.excludedCount = 1;
    collect.scope.excludedPaths = [CLIENTS];
    collect.sessions.entries = [...twoOn('/srv/u1/clients/acme/docs/plans/p.md'), ...twoOn('plan-a', ['s3', 's4'])];
    const report = await derive(collect);
    assert.deepEqual(ofKind(report, 'same-plan').map((finding) => finding.params.plan), ['plan-a'], 'only the plan of the scope may be named');
    assertNeverNamed(report, ['acme', 'clients']);
    assert.ok(report.scope.outOfScope >= 1, `outOfScope is ${report.scope.outOfScope}, the excluded plan was not counted`);
  });

  it('does not name a plan whose path lies in no included repository, only counts it', async () => {
    const collect = base();
    collect.sessions.entries = twoOn('/srv/u1/src/gamma/docs/plans/p.md');
    const report = await derive(collect);
    assert.deepEqual(ofKind(report, 'same-plan'), []);
    assertNeverNamed(report, ['gamma']);
    assert.ok(report.scope.outOfScope >= 1, `outOfScope is ${report.scope.outOfScope}, the foreign plan was not counted`);
  });

  it('still reports a plan that lies in an included repository, under its abbreviated path', async () => {
    const collect = base();
    collect.sessions.entries = twoOn('/srv/u1/src/alpha/docs/plans/p.md');
    const found = ofKind(await derive(collect), 'same-plan');
    assert.equal(found.length, 1);
    const abbreviated = '~/src/alpha/docs/plans/p.md';
    assertMatch(found[0], { repo: 'alpha', source: { path: abbreviated, origin: 'repo' }, params: { plan: abbreviated, sessionIds: ['s1', 's2'] } });
  });
});

// ---------------------------------------------------------------------------------------------
// Judge m1: protection comes first. A worktree that a protection covers is reported as protected, and only that: the
// open question of its merge is not a second finding (it would invite a removal that the protection forbids).
describe('judge m1: a protected idle worktree gives worktree-protected alone', () => {
  const live = (collect) => { collect.sessions.entries = [session('s1', { cwd: W })]; return collect; };

  it('gives only worktree-protected when the forge was not asked', async () => {
    const collect = live(forgeScenario());
    collect.forge = false;
    delete collect.repos[0].forgeFacts;
    assert.deepEqual(worktreeKindsOf(await derive(collect)), ['worktree-protected']);
  });

  it('gives only worktree-protected when the forge did not answer, and still reports the forge as unavailable', async () => {
    const report = await derive(live(forgeScenario(WT_DONE, { ok: false, error: 'HTTP 500', mergedBranches: [] })));
    assert.deepEqual(worktreeKindsOf(report), ['worktree-protected']);
    assert.equal(ofKind(report, 'forge-unavailable').length, 1);
  });

  it('gives only worktree-protected when the merge is not proved and the changes are uncommitted', async () => {
    const collect = forgeScenario(idle(47, { status: [' M a.txt'] }), { mergedBranches: [] });
    assert.deepEqual(worktreeKindsOf(await derive(collect)), ['worktree-protected']);
  });

  it('still asks to check an unprotected idle worktree whose merge is not proved', async () => {
    const noForge = forgeScenario();
    noForge.forge = false;
    delete noForge.repos[0].forgeFacts;
    const down = forgeScenario(WT_DONE, { ok: false, error: 'HTTP 500', mergedBranches: [] });
    for (const [collect, reason] of [[noForge, 'no-forge'], [down, 'forge-unavailable']]) {
      const report = await derive(collect);
      assert.deepEqual(worktreeKindsOf(report), ['worktree-to-check'], reason);
      assert.equal(ofKind(report, 'worktree-to-check')[0].params.reason, reason);
    }
  });
});

/** The commands of a proposal -> the argument lists they pass to git, as the shell reads them. */
function argvsOf(proposal) {
  const tail = typeof proposal === 'string' ? /after approval: (.*)\.$/i.exec(proposal) : null;
  assert.ok(tail !== null, `unexpected proposal: ${proposal}`);
  const commands = tail[1].split(', then ');
  return commands.map((command) => {
    const shell = spawnSync('sh', ['-c', `git() { printf '%s\\n' "$@"; }\n${command}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(shell.status, 0, `the shell refused ${command}: ${shell.stderr}`);
    return shell.stdout.split('\n').slice(0, -1);
  });
}

// ---------------------------------------------------------------------------------------------
// Judge m2: a proposal can be pasted into a shell. The text is read by a real POSIX shell in which `git` only prints its
// arguments, so what the judge compares is what git would receive: every value must come back as ONE argument, equal to
// the value, and nothing else may run. A value made only of safe characters stays as it is.
describe('judge m2: the proposals are safe to paste into a shell', () => {
  const BAD_BRANCHES = ['feat/a;echo pwned', 'feat/$(echo pwned)', 'feat/`echo pwned`', "feat/it's mine"];

  it('hands a branch that holds shell syntax to git as one argument (branch-ahead)', async () => {
    for (const branch of BAD_BRANCHES) {
      const collect = base();
      collect.home = '/srv/u9';
      collect.repos[0].branches.push({ name: branch, upstream: `origin/${branch}`, upstreamGone: false, originRef: true, ahead: 2, unpushed: 0 });
      const [finding] = ofKind(await derive(collect), 'branch-ahead');
      assert.deepEqual(argvsOf(finding.proposal), [['-C', '/srv/u1/src/alpha', 'push', 'origin', branch]], branch);
    }
  });

  it('hands a branch and a worktree path that need quoting to git as single arguments (worktree-removable)', async () => {
    for (const [branch, path] of [['feat/a;echo pwned', '/srv/u1/wt/alpha done'], ['feat/$(echo pwned)', '/srv/u1/wt/alpha`echo pwned`']]) {
      const collect = forgeScenario({ ...WT_DONE, branch, path }, { mergedBranches: [branch] });
      collect.home = '/srv/u9';
      const [finding] = ofKind(await derive(collect), 'worktree-removable');
      assert.deepEqual(argvsOf(finding.proposal), [
        ['-C', '/srv/u1/src/alpha', 'worktree', 'remove', path],
        ['-C', '/srv/u1/src/alpha', 'branch', '-d', branch],
      ], `${branch} ${path}`);
    }
  });

  it('hands the path of a checkout that holds a space to git as one argument (checkout-off-default)', async () => {
    const collect = base();
    collect.home = '/srv/u9';
    collect.repos[0].main.path = '/srv/u1/src/my alpha';
    collect.repos[0].main.branch = 'feat/x';
    const [finding] = ofKind(await derive(collect), 'checkout-off-default');
    assert.deepEqual(argvsOf(finding.proposal), [['-C', '/srv/u1/src/my alpha', 'switch', 'main']]);
  });

  it('leaves a value made of safe characters exactly as it is', async () => {
    const [finding] = ofKind(await derive(forgeScenario()), 'worktree-removable');
    assert.equal(finding.proposal, 'After approval: git -C ~/src/alpha worktree remove ~/wt/alpha-done, then git -C ~/src/alpha branch -d feat/done.');
    const collect = base();
    collect.repos[0].branches.push({ name: 'feat/v1.2+x=y:w@z', upstream: 'origin/feat/v1.2+x=y:w@z', upstreamGone: false, originRef: true, ahead: 1, unpushed: 0 });
    assert.equal(ofKind(await derive(collect), 'branch-ahead')[0].proposal, 'After approval: git -C ~/src/alpha push origin feat/v1.2+x=y:w@z.');
  });
});

// ---------------------------------------------------------------------------------------------
// Second review of phase 4: two residual leaks of the scope law (see above) and one shell reading.

/** Two live sessions of the scope that both cite `branch` as an artifact, while `holder` (a worktree) holds it. */
function branchHolderScenario({ holder, excludedPaths }) {
  const collect = base();
  collect.scope.excludedCount = excludedPaths.length;
  collect.scope.excludedPaths = excludedPaths;
  collect.repos[0].branches.push({ name: 'feat/held', upstream: 'origin/feat/held', upstreamGone: false, originRef: true, ahead: 0, unpushed: 0 });
  if (holder !== null) collect.repos[0].worktrees = [{ path: holder, branch: 'feat/held', head: '5ec5ec5', prunable: false, lastActivityAt: null, status: [] }];
  const cites = { artifacts: [{ type: 'branch', ref: 'feat/held' }] };
  collect.sessions.entries = [session('s1', cites), session('s2', cites)];
  return collect;
}

describe('judge C1a2: same-branch never names the excluded worktree that holds the branch', () => {
  for (const [label, holder] of [['an excluded worktree', SECRET], ['a worktree under an excluded folder', `${CLIENTS}/acme/wt-held`]]) {
    it(`falls back to the main checkout of the repository when ${label} holds the cited branch`, async () => {
      const report = await derive(branchHolderScenario({ holder, excludedPaths: [SECRET, CLIENTS] }));
      const found = ofKind(report, 'same-branch');
      assert.equal(found.length, 1, JSON.stringify(found));
      assertMatch(found[0], { repo: 'alpha', source: { path: '~/src/alpha', origin: 'repo' }, params: { branch: 'feat/held', sessionIds: ['s1', 's2'] } });
      assertNeverNamed(report, ['alpha-secret', 'acme', 'wt-held', SECRET, CLIENTS]);
    });
  }

  it('still counts an excluded worktree that a session also cites as a worktree', async () => {
    const collect = branchHolderScenario({ holder: SECRET, excludedPaths: [SECRET] });
    collect.sessions.entries[0].artifacts.push({ type: 'worktree', ref: SECRET });
    collect.sessions.entries[0].resolvedWorktrees = [{ path: SECRET, commonDir: ALPHA_COMMON, branch: 'feat/held' }];
    const report = await derive(collect);
    assert.equal(ofKind(report, 'same-branch').length, 1);
    assertNeverNamed(report, ['alpha-secret']);
    assert.ok(report.scope.outOfScope >= 1, `outOfScope is ${report.scope.outOfScope}, the excluded worktree was not counted`);
  });

  it('keeps the abbreviated path of an included worktree as the source when it holds the branch', async () => {
    const included = '/srv/u1/wt/alpha-held';
    const report = await derive(branchHolderScenario({ holder: included, excludedPaths: [SECRET] }));
    const found = ofKind(report, 'same-branch');
    assert.equal(found.length, 1);
    assertMatch(found[0], { source: { path: '~/wt/alpha-held', origin: 'repo' }, params: { branch: 'feat/held', sessionIds: ['s1', 's2'] } });
  });

  it('uses the main checkout when no worktree holds the cited branch', async () => {
    const found = ofKind(await derive(branchHolderScenario({ holder: null, excludedPaths: [SECRET] })), 'same-branch');
    assert.equal(found.length, 1);
    assertMatch(found[0], { source: { path: '~/src/alpha', origin: 'repo' } });
  });
});

describe('judge C1b2: same-plan never names a plan through a ~/ form or a .. segment', () => {
  const cite = (plan) => ({ artifacts: [{ type: 'plan', ref: plan }] });
  const twoOn = (plan, ids = ['s1', 's2']) => ids.map((id) => session(id, cite(plan)));
  /** The collection of the scope with `CLIENTS` excluded, and two live sessions on each of the given plans. */
  const scenario = (...plans) => {
    const collect = base();
    collect.home = '/srv/u1';
    collect.scope.excludedCount = 1;
    collect.scope.excludedPaths = [CLIENTS];
    collect.sessions.entries = plans.flatMap((plan, index) => twoOn(plan, [`s${2 * index + 1}`, `s${2 * index + 2}`]));
    return collect;
  };
  const NEVER = ['acme', 'clients', 'gamma', 'secret'];

  // The home folder is the `home` field of the collection (/srv/u1 here): `~/x` stands for `<home>/x`.
  for (const plan of ['~/clients/acme/docs/plans/p.md', '~/src/alpha/../../clients/acme/p.md']) {
    it(`counts ${plan} under an excluded path and never names it`, async () => {
      const report = await derive(scenario(plan, 'plan-a'));
      assert.deepEqual(ofKind(report, 'same-plan').map((finding) => finding.params.plan), ['plan-a']);
      assertNeverNamed(report, NEVER);
      assert.ok(report.scope.outOfScope >= 1, `outOfScope is ${report.scope.outOfScope}, the excluded plan was not counted`);
    });
  }

  it('counts a ~/ plan that lies in no included repository and never names it', async () => {
    const report = await derive(scenario('~/src/gamma/docs/plans/p.md'));
    assert.deepEqual(ofKind(report, 'same-plan'), []);
    assertNeverNamed(report, NEVER);
    assert.ok(report.scope.outOfScope >= 1, `outOfScope is ${report.scope.outOfScope}, the foreign plan was not counted`);
  });

  it('expands ~/ against the home of the collection, not against a fixed folder', async () => {
    const collect = scenario('~/src/alpha/docs/plans/p.md');
    collect.home = '/srv/u9';
    const report = await derive(collect);
    assert.deepEqual(ofKind(report, 'same-plan'), [], 'under another home, ~/src/alpha is not the repository alpha');
    assertNeverNamed(report, ['docs/plans/p.md']);
  });

  it('still reports a ~/ plan of an included repository, under its abbreviated path', async () => {
    const found = ofKind(await derive(scenario('~/src/alpha/docs/plans/p.md')), 'same-plan');
    assert.equal(found.length, 1);
    const abbreviated = '~/src/alpha/docs/plans/p.md';
    assertMatch(found[0], { repo: 'alpha', source: { path: abbreviated, origin: 'repo' }, params: { plan: abbreviated, sessionIds: ['s1', 's2'] } });
  });

  for (const plan of ['../clients/acme/p.md', 'docs/../../clients/acme/p.md', './../secret/p.md', 'plans/../p.md']) {
    it(`counts the relative plan ${plan} and never names it`, async () => {
      const report = await derive(scenario(plan, 'plan-a'));
      assert.deepEqual(ofKind(report, 'same-plan').map((finding) => finding.params.plan), ['plan-a']);
      assertNeverNamed(report, [...NEVER, '..']);
      assert.ok(report.scope.outOfScope >= 1, `outOfScope is ${report.scope.outOfScope}, the plan was not counted`);
    });
  }

  it('still reports a relative plan without a .. segment and an absolute plan with one that stays out of the scope law', async () => {
    const report = await derive(scenario('docs/plans/p.md', 'plan-a', '/srv/u1/src/alpha/../../clients/acme/p.md'));
    assert.deepEqual(ofKind(report, 'same-plan').map((finding) => finding.params.plan).sort(), ['docs/plans/p.md', 'plan-a']);
    assertNeverNamed(report, ['acme', 'clients']);
  });
});

describe('judge m2b: a value that starts with a dash is never read by git as an option', () => {
  // After the first `--` every token is an operand. Before it, only the options that the proposals use may start with a dash.
  const OPTIONS = new Set(['-C', '-d']);
  function assertNoStrayOption(argv, label) {
    let operands = false;
    for (let at = 0; at < argv.length; at += 1) {
      const token = argv[at];
      if (operands) continue;
      if (token === '--') operands = true;
      else if (token === '-C') at += 1;
      else if (token.startsWith('-')) assert.ok(OPTIONS.has(token), `${label}: git would read ${JSON.stringify(token)} as an option: ${JSON.stringify(argv)}`);
    }
  }

  it('does not hand a default branch such as -x to git as an option (checkout-off-default)', async () => {
    const collect = base();
    collect.home = '/srv/u9';
    collect.repos[0].main.defaultBranch = '-x';
    collect.repos[0].main.branch = 'feat/x';
    const [finding] = ofKind(await derive(collect), 'checkout-off-default');
    assert.ok(finding, 'the checkout off the default branch is not reported');
    for (const argv of argvsOf(finding.proposal)) {
      assertNoStrayOption(argv, 'switch');
      assert.ok(argv.includes('-x'), `the value is lost: ${JSON.stringify(argv)}`);
    }
  });

  it('keeps a plain default branch as it was, with no separator', async () => {
    const collect = base();
    collect.home = '/srv/u9';
    collect.repos[0].main.branch = 'feat/x';
    const [finding] = ofKind(await derive(collect), 'checkout-off-default');
    assert.deepEqual(argvsOf(finding.proposal), [['-C', '/srv/u1/src/alpha', 'switch', 'main']]);
  });
});
