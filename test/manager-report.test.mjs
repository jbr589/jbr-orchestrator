// Tests of the pure derivation of the manager: deriveReport, validateFinding and renderText of
// scripts/lib/manager-core.mjs, and the purity of that module.
//
//   deriveReport(collect, now, { messages, disable })  ->  report      (now = epoch milliseconds)
//   validateFinding(raw)                               ->  { finding, warning }
//   renderText(report, { messages })                   ->  string
//
// The report (schemaVersion 1), the order of its keys being part of the contract:
//   { schemaVersion, collectedAt, forge, scope: { included, excluded, outOfScope }, protections: { readable },
//     findings, warnings }
// A finding: { role, kind, severity, repo, source: { path, origin }, summary, proposal, params }.
//
// Laws judged here (the expected values are written in this file, never computed with the code under test):
//   - pure and deterministic: the same collection gives the same bytes, whatever the order of the input arrays, the
//     time zone or a frozen input; nothing is printed;
//   - the scope is fail-closed: a fact of a repository that is not in `scope.included`, under an excluded path, or of
//     an unknown session appears NOWHERE in the report (not in a finding, not in a warning), it is only counted;
//   - a live session protects a worktree even when it is out of the scope, without being named;
//   - the text comes from an injectable table of messages: it changes the words, never the ids or the order.
// Warnings are lines `warning: manager: ...`, sorted in code unit order.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  CORE_FILE, DAY, DEAD, NOW, assertMatch, base, clone, coreFn, coreModule, deepFreeze, derive, fleet, forgeScenario, iso,
  kindsOf, ofKind, registryUnreadable, session,
} from './fixtures/manager/builders.mjs';

const PUBLIC_KINDS = [
  'worktree-removable', 'worktree-to-check', 'worktree-protected', 'branch-never-pushed', 'branch-ahead', 'uncommitted',
  'change-open', 'pipeline-failed', 'forge-unavailable', 'protections-unreadable', 'session-stale',
  'same-plan', 'same-branch', 'checkout-off-default',
];

const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------------------------
describe('manager derivation: pure and deterministic', () => {
  it('gives the same bytes for the same collection, called twice and on a deep copy', async () => {
    const collect = fleet();
    const first = JSON.stringify(await derive(collect));
    const second = JSON.stringify(await derive(collect));
    const third = JSON.stringify(await derive(clone(collect)));
    assert.equal(second, first);
    assert.equal(third, first);
    assert.ok(JSON.parse(first).findings.length >= 10, 'the fixture must produce findings, or the comparison proves nothing');
  });

  it('gives the same bytes when the input arrays are in the reverse order', async () => {
    const collect = fleet();
    const turned = clone(collect);
    turned.repos.reverse();
    for (const repo of turned.repos) {
      repo.branches.reverse();
      repo.worktrees.reverse();
      if (repo.forgeFacts) {
        repo.forgeFacts.openChanges.reverse();
        repo.forgeFacts.mergedBranches.reverse();
      }
    }
    turned.sessions.entries.reverse();
    assert.equal(JSON.stringify(await derive(turned)), JSON.stringify(await derive(collect)));
  });

  it('does not read the local time zone', async () => {
    const collect = fleet();
    const expected = JSON.stringify(await derive(collect));
    const saved = process.env['TZ'];
    try {
      process.env['TZ'] = 'Pacific/Kiritimati';
      assert.equal(JSON.stringify(await derive(collect)), expected);
      process.env['TZ'] = 'America/Adak';
      assert.equal(JSON.stringify(await derive(collect)), expected);
    } finally {
      if (saved === undefined) delete process.env['TZ']; else process.env['TZ'] = saved;
    }
  });

  it('does not mutate its input, even a deeply frozen one', async () => {
    const collect = fleet();
    const before = JSON.stringify(collect);
    const expected = JSON.stringify(await derive(collect));
    const frozen = deepFreeze(clone(collect));
    assert.equal(JSON.stringify(await derive(frozen)), expected);
    assert.equal(JSON.stringify(collect), before);
  });

  it('fixes the order of the keys of the report, of a finding and of its source', async () => {
    const report = await derive(fleet());
    assert.deepEqual(Object.keys(report), ['schemaVersion', 'collectedAt', 'forge', 'scope', 'protections', 'findings', 'warnings']);
    assert.deepEqual(Object.keys(report.scope), ['included', 'excluded', 'outOfScope']);
    assert.deepEqual(Object.keys(report.protections), ['readable']);
    assert.ok(report.findings.length > 0);
    for (const finding of report.findings) {
      assert.deepEqual(Object.keys(finding), ['role', 'kind', 'severity', 'repo', 'source', 'summary', 'proposal', 'params'], finding.kind);
      assert.deepEqual(Object.keys(finding.source), ['path', 'origin'], finding.kind);
    }
  });

  it('sorts the findings by role, severity, repo (null first), source path, kind, summary, in code unit order', async () => {
    const collect = fleet();
    // two more repositories whose ids sort differently in code unit order and in a locale order
    for (const id of ['Zeta', 'alpha2']) {
      const repo = clone(collect.repos[1]);
      repo.repo = id;
      repo.commonDir = `/srv/u1/src/${id}/.git`;
      repo.main.path = `/srv/u1/src/${id}`;
      repo.forgeFacts = { ok: true, error: null, openChanges: [], defaultPipeline: null, mergedBranches: [] };
      collect.repos.push(repo);
      collect.scope.included.push(id);
    }
    const report = await derive(collect);
    const offDefault = ofKind(report, 'checkout-off-default').map((finding) => finding['repo']);
    assert.deepEqual(offDefault, ['Zeta', 'alpha2', 'beta'], 'Z sorts before a in code unit order');
    const rank = (list, value) => list.indexOf(value);
    const roles = ['hygiene', 'conflicts'];
    const severities = ['attention', 'info'];
    const key = (finding) => [rank(roles, finding.role), rank(severities, finding.severity), finding.repo === null ? '' : `1${finding.repo}`, finding.source.path, finding.kind, finding.summary];
    for (let i = 1; i < report.findings.length; i += 1) {
      const a = key(report.findings[i - 1]);
      const b = key(report.findings[i]);
      let order = 0;
      for (let k = 0; k < a.length && order === 0; k += 1) order = typeof a[k] === 'number' ? Math.sign(a[k] - b[k]) : ordinal(a[k], b[k]);
      assert.ok(order <= 0, `finding ${i - 1} must not sort after finding ${i}`);
    }
  });

  it('lists the included ids and the warnings in code unit order, one warning per line of the form warning: manager: ...', async () => {
    const collect = base();
    collect.scope.included = ['alpha'];
    collect.repos[0].main.status = null;
    collect.repos[0].main.defaultBranch = null;
    collect.forge = true;
    collect.repos[0].worktrees = [{ path: '/srv/u1/wt/alpha-x', branch: 'feat/x', head: 'e', prunable: false, lastActivityAt: 'not-a-date', status: [] }];
    collect.repos[0].forgeFacts = { ok: true, error: null, openChanges: [], defaultPipeline: null, mergedBranches: [] };
    const report = await derive(collect);
    assert.ok(report.warnings.length >= 3, `an unreadable status, an unknown default branch and an unreadable date warn: ${JSON.stringify(report.warnings)}`);
    for (const warning of report.warnings) assert.ok(warning.startsWith('warning: manager: '), warning);
    assert.deepEqual(report.warnings, [...report.warnings].sort(), 'the warnings are sorted in code unit order');
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager derivation: the header of the report and the abbreviation of the home folder', () => {
  it('gives collectedAt as the ISO form of the injected time, and the scope counters', async () => {
    const report = await derive(fleet());
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.collectedAt, '2026-12-17T12:00:00.000Z');
    assert.equal(report.forge, true);
    assert.deepEqual(report.scope, { included: ['alpha', 'beta'], excluded: 0, outOfScope: 0 });
    assert.deepEqual(report.protections, { readable: true });
    assert.equal((await derive(fleet(), { now: NOW + 1000 })).collectedAt, '2026-12-17T12:00:01.000Z');
  });

  it('abbreviates the home folder to ~ for the home itself or home + /, and only for those', async () => {
    const inside = await derive(forgeScenario());
    assertMatch(ofKind(inside, 'worktree-removable')[0], { source: { path: '~/wt/alpha-done', origin: 'repo' }, params: { worktreePath: '~/wt/alpha-done', mainPath: '~/src/alpha' } });
    const sibling = forgeScenario({ ...forgeScenario().repos[0].worktrees[0], path: '/srv/u12/wt/alpha-done' });
    assert.equal(ofKind(await derive(sibling), 'worktree-removable')[0].source.path, '/srv/u12/wt/alpha-done', '/srv/u12 is not the home /srv/u1');
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager derivation: a collection that does not follow the schema', () => {
  it('gives an empty report and a warning, never a throw, when schemaVersion is not 1', async () => {
    for (const schemaVersion of [2, 0, '1', null, undefined]) {
      const collect = fleet();
      collect.schemaVersion = schemaVersion;
      const report = await derive(collect);
      assert.equal(report.schemaVersion, 1);
      assert.deepEqual(report.findings, [], `schemaVersion ${JSON.stringify(schemaVersion)}`);
      assert.ok(report.warnings.length >= 1);
    }
  });

  it('survives anything that is not a collection', async () => {
    for (const input of [null, undefined, 42, 'text', [], {}]) {
      const report = await derive(input);
      assert.deepEqual(report.findings, []);
      assert.ok(report.warnings.length >= 1);
    }
  });

  it('ignores an unknown key of the collection with a warning that does not repeat its value', async () => {
    const baseline = await derive(fleet());
    const collect = fleet();
    collect['mystery'] = 'zz-mystery-value';
    const report = await derive(collect);
    assert.deepEqual(report.findings, baseline.findings);
    assert.ok(report.warnings.length > baseline.warnings.length);
    assert.ok(!JSON.stringify(report).includes('zz-mystery-value'));
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager scope: what is out of the scope is only counted', () => {
  const HIDDEN = ['zz-hidden', 'zz-secret-branch', 'zz-secret.txt', 'zz-feat-secret', 'zz-old', 'zz-sess-hidden', 'zz-sess-unknown', 'zz-sess-listed', 'plan-zz'];

  function trapped() {
    const collect = base();
    collect.repos.push({
      repo: 'zz-hidden',
      commonDir: '/srv/u1/src/zz-hidden/.git',
      changeUrlPrefix: 'https://example.com/org/zz-hidden/-/merge_requests/',
      forgeLabel: 'example.com/org/zz-hidden',
      main: { path: '/srv/u1/src/zz-hidden', branch: 'zz-secret-branch', head: 'aaaaaaa', defaultBranch: 'main', status: [' M zz-secret.txt'] },
      branches: [{ name: 'zz-feat-secret', upstream: null, upstreamGone: false, originRef: false, ahead: null, unpushed: 5 }],
      worktrees: [{ path: '/srv/u1/wt/zz-hidden-old', branch: 'zz-old', head: 'bbbbbbb', prunable: false, lastActivityAt: iso(NOW - 90 * DAY), status: [' M x'] }],
    });
    collect.sessions.entries = [
      session('zz-sess-hidden', { cwd: '/srv/u1/src/zz-hidden', cwdCommonDir: '/srv/u1/src/zz-hidden/.git', cwdBranch: 'zz-secret-branch', artifacts: [{ type: 'plan', ref: 'plan-zz' }] }),
      session('zz-sess-unknown', { cwd: '/srv/u1/elsewhere', cwdCommonDir: null, cwdBranch: null, artifacts: [{ type: 'plan', ref: 'plan-zz' }] }),
      session('zz-sess-listed', { cwd: '/srv/u1/elsewhere', cwdCommonDir: '/srv/u1/src/unlisted/.git', cwdBranch: 'zz-secret-branch', artifacts: [{ type: 'plan', ref: 'plan-zz' }] }),
    ];
    return collect;
  }

  it('drops a repository that is not in scope.included: no finding and no trace of it anywhere', async () => {
    const report = await derive(trapped());
    assert.deepEqual(report.findings, []);
    const text = JSON.stringify(report);
    for (const needle of HIDDEN) assert.ok(!text.includes(needle), `the report names ${needle}`);
    assert.deepEqual(report.scope.included, ['alpha']);
  });

  it('counts the dropped facts and warns without naming any of them', async () => {
    const report = await derive(trapped());
    assert.equal(report.scope.outOfScope, 4, 'one repository and three live sessions');
    assert.ok(report.warnings.length >= 1);
    for (const warning of report.warnings) for (const needle of HIDDEN) assert.ok(!warning.includes(needle), `a warning names ${needle}`);
  });

  it('does not count a session that is not alive', async () => {
    const collect = base();
    collect.sessions.entries = [session('zz-sess-hidden', { cwd: '/srv/u1/elsewhere', cwdCommonDir: null, ...DEAD })];
    const report = await derive(collect);
    assert.equal(report.scope.outOfScope, 0);
    assert.ok(!JSON.stringify(report).includes('zz-sess-hidden'));
  });

  it('drops everything when scope.included is empty', async () => {
    const collect = fleet();
    collect.scope.included = [];
    const report = await derive(collect);
    assert.deepEqual(report.findings, []);
    assert.deepEqual(report.scope.included, []);
    const text = JSON.stringify(report);
    for (const needle of ['alpha', 'beta', 'feat/', 's1', 's2', 's3']) assert.ok(!text.includes(needle), `the report names ${needle}`);
  });

  it('drops a worktree or a session under an excluded path, without naming it, and keeps a sibling that only shares a prefix', async () => {
    const collect = forgeScenario({ ...forgeScenario().repos[0].worktrees[0], path: '/srv/u1/wt/zz-private/alpha-old' });
    collect.scope.excludedCount = 1;
    collect.scope.excludedPaths = ['/srv/u1/wt/zz-private'];
    collect.sessions.entries = [
      session('zz-sess-a', { cwd: '/srv/u1/wt/zz-private/alpha-old', cwdWorktree: '/srv/u1/wt/zz-private/alpha-old', cwdBranch: 'feat/done', artifacts: [{ type: 'plan', ref: 'plan-zz' }] }),
      session('zz-sess-b', { cwd: '/srv/u1/wt/zz-private/alpha-old', cwdWorktree: '/srv/u1/wt/zz-private/alpha-old', cwdBranch: 'feat/done', artifacts: [{ type: 'plan', ref: 'plan-zz' }] }),
    ];
    const report = await derive(collect);
    assert.deepEqual(report.findings, []);
    assert.ok(report.scope.outOfScope >= 1);
    assert.equal(report.scope.excluded, 1);
    const text = JSON.stringify(report);
    for (const needle of ['zz-private', 'zz-sess-a', 'zz-sess-b', 'plan-zz']) assert.ok(!text.includes(needle), `the report names ${needle}`);

    const sibling = forgeScenario({ ...forgeScenario().repos[0].worktrees[0], path: '/srv/u1/wt/zz-private-extra/alpha-old' });
    sibling.scope.excludedPaths = ['/srv/u1/wt/zz-private'];
    assert.equal(ofKind(await derive(sibling), 'worktree-removable').length, 1, 'a path that only shares a prefix is not excluded');
  });

  it('lets an unknown live session protect a worktree, without naming it', async () => {
    const collect = forgeScenario();
    collect.sessions.entries = [session('zz-sess-hidden', { cwd: '/srv/u1/wt/alpha-done', cwdCommonDir: null, cwdBranch: null })];
    const report = await derive(collect);
    assert.deepEqual(ofKind(report, 'worktree-removable'), []);
    const protectedWorktree = ofKind(report, 'worktree-protected');
    assert.equal(protectedWorktree.length, 1);
    assert.deepEqual(protectedWorktree[0].params.reasons, ['live-session']);
    assert.ok(!JSON.stringify(report).includes('zz-sess-hidden'));
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager derivation: the 14 generic detectors are all reachable and nothing else is', () => {
  it('finds each public kind exactly once in the reference fleet, with its role', async () => {
    const report = await derive(fleet());
    assert.deepEqual([...kindsOf(report)].sort(), [...PUBLIC_KINDS].filter((kind) => kind !== 'protections-unreadable').sort());
    const roleOf = Object.fromEntries(report.findings.map((finding) => [finding.kind, finding.role]));
    for (const kind of ['same-plan', 'same-branch', 'checkout-off-default']) assert.equal(roleOf[kind], 'conflicts', kind);
    for (const kind of kindsOf(report).filter((kind) => !['same-plan', 'same-branch', 'checkout-off-default'].includes(kind))) assert.equal(roleOf[kind], 'hygiene', kind);
    assert.deepEqual(report.warnings, []);
  });

  it('finds protections-unreadable, the fourteenth kind, when the registry cannot be read', async () => {
    const report = await derive(registryUnreadable(fleet()));
    assert.equal(ofKind(report, 'protections-unreadable').length, 1);
    assert.deepEqual(report.protections, { readable: false });
  });

  it('leaves out a disabled detector and only that one', async () => {
    const all = await derive(fleet());
    for (const kind of ['session-stale', 'worktree-removable', 'uncommitted']) {
      const report = await derive(fleet(), { disable: [kind] });
      assert.deepEqual(kindsOf(report), kindsOf(all).filter((other) => other !== kind), `disable ${kind}`);
    }
    assert.deepEqual((await derive(fleet(), { disable: ['no-such-kind'] })).findings, all.findings, 'an unknown kind disables nothing');
  });

  it('cuts a summary at 200 code units with an ellipsis, never inside a surrogate pair', async () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (const lead of ['', 'a']) {
      const collect = forgeScenario(undefined, { openChanges: [{ number: 5, title: `${lead}${'\u{1F600}'.repeat(300)}`, sourceBranch: 'feat/x', url: 'https://example.com/org/alpha/-/merge_requests/5', pipeline: null }] });
      const [finding] = ofKind(await derive(collect), 'change-open');
      assert.ok(finding.summary.length <= 200, `${finding.summary.length} code units`);
      assert.ok(finding.summary.endsWith('\u2026'), 'an ellipsis marks the cut');
      assert.ok(!lone.test(finding.summary), 'a surrogate pair was cut in two');
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager messages: every human text comes from an injectable table', () => {
  const summaryOnly = (text) => ({ summary: () => text, proposal: () => null });

  it('exports a default table with a summary and a proposal for each of the 14 kinds', async () => {
    const { MESSAGES_EN } = await coreModule();
    assert.ok(MESSAGES_EN && typeof MESSAGES_EN === 'object');
    for (const kind of PUBLIC_KINDS) {
      assert.equal(typeof MESSAGES_EN.kinds[kind]?.summary, 'function', `summary of ${kind}`);
      assert.equal(typeof MESSAGES_EN.kinds[kind]?.proposal, 'function', `proposal of ${kind}`);
    }
  });

  it('uses the injected summary and proposal of a kind and passes them the params of the finding', async () => {
    const baseline = await derive(fleet());
    const seen = [];
    const messages = { kinds: { 'branch-ahead': { summary: (params) => { seen.push(params); return `AHEAD<${params.branch}>`; }, proposal: () => null } } };
    const report = await derive(fleet(), { messages });
    const [finding] = ofKind(report, 'branch-ahead');
    assert.equal(finding.summary, 'AHEAD<feat/ahead>');
    assert.equal(finding.proposal, null);
    assert.deepEqual(seen, [ofKind(baseline, 'branch-ahead')[0].params]);
    assert.notEqual(ofKind(baseline, 'branch-ahead')[0].summary, finding.summary);
  });

  it('falls back to the default text for a kind or a table that is missing, never to an empty text', async () => {
    const baseline = JSON.stringify(await derive(fleet()));
    assert.equal(JSON.stringify(await derive(fleet(), { messages: {} })), baseline);
    assert.equal(JSON.stringify(await derive(fleet(), { messages: { kinds: {} } })), baseline);
    const report = await derive(fleet(), { messages: { kinds: { 'branch-ahead': summaryOnly('X') } } });
    for (const finding of report.findings) assert.ok(typeof finding.summary === 'string' && finding.summary !== '', finding.kind);
  });

  it('changes the words, never the ids, the params or the order', async () => {
    const baseline = await derive(fleet());
    const kinds = Object.fromEntries(PUBLIC_KINDS.map((kind) => [kind, summaryOnly(`zz ${kind}`)]));
    const report = await derive(fleet(), { messages: { kinds } });
    const skeleton = (r) => r.findings.map((f) => [f.role, f.kind, f.severity, f.repo, f.source, f.params]);
    assert.deepEqual(skeleton(report), skeleton(baseline));
    assert.ok(report.findings.every((finding) => finding.summary.startsWith('zz ')));
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager text output: renderText', () => {
  it('shows every summary, the findings of the hygiene role before those of the conflicts role', async () => {
    const renderText = await coreFn('renderText');
    const report = await derive(fleet());
    const text = renderText(report, {});
    assert.equal(typeof text, 'string');
    for (const finding of report.findings) assert.ok(text.includes(finding.summary), `the text lacks the summary of ${finding.kind}`);
    const lastHygiene = Math.max(...report.findings.filter((f) => f.role === 'hygiene').map((f) => text.indexOf(f.summary)));
    const firstConflict = Math.min(...report.findings.filter((f) => f.role === 'conflicts').map((f) => text.indexOf(f.summary)));
    assert.ok(lastHygiene < firstConflict, 'the hygiene findings come first');
  });

  it('takes its labels from the injected table and is pure', async () => {
    const renderText = await coreFn('renderText');
    const report = await derive(fleet());
    const frozen = deepFreeze(clone(report));
    const plain = renderText(frozen, {});
    assert.equal(renderText(frozen, {}), plain);
    const custom = renderText(frozen, { messages: { render: { title: 'ZZ-TITLE-ZZ' } } });
    assert.ok(custom.includes('ZZ-TITLE-ZZ'));
    assert.ok(!plain.includes('ZZ-TITLE-ZZ'));
  });

  it('renders an empty report as text', async () => {
    const renderText = await coreFn('renderText');
    const text = renderText(await derive(base()), {});
    assert.equal(typeof text, 'string');
    assert.notEqual(text.trim(), '');
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager findings read from the outside: validateFinding', () => {
  const ROLE_OF = {
    'worktree-removable': 'hygiene', 'worktree-to-check': 'hygiene', 'worktree-protected': 'hygiene', 'branch-never-pushed': 'hygiene',
    'branch-ahead': 'hygiene', uncommitted: 'hygiene', 'change-open': 'hygiene', 'pipeline-failed': 'hygiene', 'forge-unavailable': 'hygiene',
    'protections-unreadable': 'hygiene', 'session-stale': 'hygiene', 'same-plan': 'conflicts', 'same-branch': 'conflicts', 'checkout-off-default': 'conflicts',
  };
  const valid = (kind = 'uncommitted') => ({
    role: ROLE_OF[kind], kind, severity: 'info', repo: 'alpha', source: { path: '~/src/alpha', origin: 'repo' }, summary: 'one change', proposal: null, params: { modified: 1 },
  });

  it('returns a valid finding as it is, without a warning', async () => {
    const validateFinding = await coreFn('validateFinding');
    const result = validateFinding(valid());
    assert.equal(result.warning, null);
    assert.deepEqual(result.finding, valid());
  });

  it('accepts each of the 14 kinds under its own role and refuses it under the other', async () => {
    const validateFinding = await coreFn('validateFinding');
    for (const [kind, role] of Object.entries(ROLE_OF)) {
      assert.equal(validateFinding(valid(kind)).warning, null, `${kind} under ${role}`);
      const wrong = { ...valid(kind), role: role === 'hygiene' ? 'conflicts' : 'hygiene' };
      const result = validateFinding(wrong);
      assert.equal(result.finding, null, `${kind} under the other role`);
      assert.ok(result.warning.startsWith('warning: manager: '));
    }
  });

  it('discards a value outside the closed vocabularies, with a warning, and never casts it', async () => {
    const validateFinding = await coreFn('validateFinding');
    const cases = [
      ['a role', { role: 'decisions' }],
      ['a kind', { kind: 'typo-kind' }],
      ['a kind of the private tools', { kind: 'question-open' }],
      ['a severity', { severity: 'critical' }],
      ['an origin', { source: { path: '~/src/alpha', origin: 'cloud' } }],
    ];
    for (const [label, over] of cases) {
      const result = validateFinding({ ...valid(), ...over });
      assert.equal(result.finding, null, label);
      assert.ok(result.warning.startsWith('warning: manager: '), label);
    }
  });

  it('survives a value that is not an object, with a warning', async () => {
    const validateFinding = await coreFn('validateFinding');
    for (const raw of [null, undefined, 42, 'text', []]) {
      const result = validateFinding(raw);
      assert.equal(result.finding, null);
      assert.ok(result.warning.startsWith('warning: manager: '));
    }
  });

  it('ignores an unknown key of a finding, with a warning, and keeps the rest', async () => {
    const validateFinding = await coreFn('validateFinding');
    const result = validateFinding({ ...valid(), extra: 'zz-extra-value' });
    assert.deepEqual(result.finding, valid());
    assert.ok(result.warning.startsWith('warning: manager: '));
    assert.ok(!result.warning.includes('zz-extra-value'));
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager core: no write, no process, no network (static analysis of the source)', () => {
  const BANNED = ['fs', 'fs/promises', 'child_process', 'net', 'http', 'https', 'dns', 'dgram', 'worker_threads', 'cluster', 'vm'];

  /** The source without its comments (strings are kept). */
  function stripComments(source) {
    return source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (all, text) => text ?? ' ');
  }

  /** What a module imports that a pure core must not: static and dynamic imports, require, process and console. */
  function offences(source) {
    const code = stripComments(source);
    const found = [];
    const names = BANNED.map((name) => name.replace('/', '\\/')).join('|');
    if (new RegExp(`\\bfrom\\s*['"](?:node:)?(?:${names})['"]`).test(code)) found.push('static import');
    if (new RegExp(`\\bimport\\s*['"](?:node:)?(?:${names})['"]`).test(code)) found.push('bare import');
    if (/\bimport\s*\(/.test(code)) found.push('dynamic import');
    if (/\brequire\s*\(|\bcreateRequire\b/.test(code)) found.push('require');
    if (/\bprocess\s*\.\s*[A-Za-z]/.test(code)) found.push('process');
    if (/\bconsole\s*\.\s*[A-Za-z]/.test(code)) found.push('console');
    return found;
  }

  it('catches what it must (self-check of the analysis) and finds nothing in the core and in the modules it imports', () => {
    assert.deepEqual(offences("import fs from 'node:fs';"), ['static import']);
    assert.deepEqual(offences("import { execSync } from 'child_process';"), ['static import']);
    assert.deepEqual(offences("import 'node:fs';"), ['bare import']);
    assert.deepEqual(offences("const m = await import('node:fs');"), ['dynamic import']);
    assert.deepEqual(offences("const fs = require('fs');"), ['require']);
    assert.deepEqual(offences("console.log(process.env.X);"), ['process', 'console']);
    assert.deepEqual(offences("// import fs from 'node:fs';\n/* require('fs') console.log() */\nimport path from 'node:path';"), []);

    const seen = new Set();
    const visit = (file) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      assert.deepEqual(offences(source), [], `${file} is not pure`);
      for (const match of stripComments(source).matchAll(/\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g)) visit(resolve(dirname(file), match[1]));
    };
    visit(CORE_FILE);
    assert.ok(seen.size >= 1);
  });

  it('exports the closed vocabularies and the default table, frozen', async () => {
    const core = await coreModule();
    assert.equal(core.SCHEMA_VERSION, 1);
    assert.deepEqual([...core.ROLES], ['hygiene', 'conflicts']);
    assert.deepEqual([...core.SEVERITIES], ['attention', 'info']);
    assert.deepEqual([...core.ORIGINS], ['repo', 'machine', 'forge']);
    assert.deepEqual([...core.PROTECTION_REASONS], ['referenced', 'configured', 'live-session', 'uncommitted']);
    assert.deepEqual([...core.KINDS_BY_ROLE.hygiene, ...core.KINDS_BY_ROLE.conflicts].sort(), [...PUBLIC_KINDS].sort());
    assert.ok(Object.isFrozen(core.ROLES) && Object.isFrozen(core.KINDS_BY_ROLE));
  });
});

