// Tests of `close-and-clean`: the guard of the destructive close, in the core (scripts/lib/sessions-core.mjs) and on the
// command line (scripts/sessions.mjs).
//
//   node scripts/sessions.mjs close-and-clean <name> [--session-id S] [--confirm] [--json] [--base B] [--forge gh|glab|none]
//
// What it does: it closes a session that the tool launched, then removes its worktree and its local branch. It is a guard
// of its own, NOT a layer on `close`: it asks for no verdict and no `done` plan, and it lets an `idle` session through.
// Without --confirm it only says what it would do (it still runs `git fetch origin`, the one thing it writes: remote refs).
//
// ---- Core (pure: no disk, no environment, no sub-process), exports judged here ------------------------------------
//   STOP_WAIT_MS                              15000: the longest wait for a stopped session to leave the harness list
//   validBranchName(name)                     boolean: safe to give to git (see the cases below)
//   hasProcessAncestor(target, start, parentOf)   true | false | null
//        is the process `target` the process `start` or one of its ancestors? `parentOf(pid)` gives the parent (an
//        integer >= 0) or anything else when it cannot be read. null = cannot tell (unreadable parent, a cycle, a pid that
//        is not a positive integer): the caller refuses.
//   cleanGuard(facts)                         { ok, reasons }  (fail closed; reasons in the order of the table below)
//        facts = { state, linked, shared, clean, protectedBranch, change, headSha, ancestorOfBase, otherWork }
//          state            a state of the closed table: working | blocked => session-active; idle, done, stopped let through;
//                           unknown or anything else => facts-unreadable
//          linked           true when the launch worktree is a linked worktree of the repository. false => not-linked-worktree
//                           and the facts below are NOT judged (they may be absent or garbage); not a boolean => facts-unreadable
//          shared           another live session has this worktree as its folder        true => worktree-shared
//          clean            no uncommitted change                                         false => worktree-dirty
//          protectedBranch  main, master or the base branch                               true => protected-branch
//          change           'not-judged' (--forge none: no forge to ask) or
//                           { readable, open, merged }: merged = null | { mergeCommitSha, headSha }
//                           (headSha = tip of the merged change when it went to the base branch from the same project, else null)
//                           not readable => facts-unreadable; open => change-open;
//                           no merged change, or one whose mergeCommitSha is not 40 lowercase hexadecimal digits => change-not-merged
//          headSha          the tip of the branch (40 lowercase hexadecimal digits)
//          ancestorOfBase   the tip is an ancestor of origin/<base>
//                           integrated = ancestorOfBase, or (change judged, merged change valid, merged.headSha === headSha);
//                           not integrated => not-integrated
//          otherWork        another worktree or branch of the session is not integrated   true => other-work-not-integrated
//        A fact that is missing or of another type is facts-unreadable (never read as a default). Order of the reasons:
//        session-active, not-linked-worktree, worktree-shared, worktree-dirty, change-open, change-not-merged, not-integrated,
//        other-work-not-integrated, facts-unreadable last; protected-branch is somewhere between worktree-dirty and
//        other-work-not-integrated (the plan lists it before change-open, the private table after other-work: not judged).
//
// ---- Command line ---------------------------------------------------------------------------------------------------
// Exit codes: 0 closable (no --confirm) or done, 1 refused or partial, 2 usage error. Reasons: see REASONS of the core.
// The command is spawned. Nothing real is run: the harness is a fake binary (MAGCC_SESSIONS_HARNESS_BIN), `gh` and `glab` are
// fakes written first on the PATH, and `git` is a thin wrapper that logs its arguments and runs the real git (for an https
// remote it also answers fetch with success and refuses the other network verbs). The repositories are REAL repositories
// whose remote is a local bare repository: fetch, status, worktrees, merge-base, `worktree remove` and `branch -d` are git's own.
//
// Resolution     a session of the registry only (an unmanaged live session is not found); the sessions already closed are
//                left out; two open ones with the name => session-ambiguous, told apart by --session-id (one that matches
//                nothing => session-not-found).
// self           the target is the orchestrator whose address was set (same session id, or same pid), or a process that is the
//                current process or one of its ancestors (chain of parent pids read from /proc). Reasons: exactly [self].
//                A chain that cannot be read => exactly [facts-unreadable]. A target with no pid cannot be an ancestor.
// Facts          `git -C <repo> fetch origin` runs first, WITH or WITHOUT --confirm; it failing => facts-unreadable.
//                Then the guard; the cost is read (transcript of the session, cost table of the tool) only when nothing else
//                refuses; a transcript that cannot be read => cost-unreadable; a model without a price is NOT a refusal:
//                the cost is a lower bound.
// --forge none   (a local remote; implied by a local remote when no --forge is given) change-open and change-not-merged are not
//                judged and the output says so; not-integrated is always judged: the tip must be an ancestor of origin/<base>.
// Gestures       (--confirm, guard green, in this order, never in parallel)
//                  1. `<harness> stop <ref>`, only when the session lives (state working, blocked or idle); then the list of the
//                     harness is read again until the session is gone or in a terminal state (stopped, done, failed, closed)
//                     for at most STOP_WAIT_MS; still alive, or the list unreadable, or the stop command failing => stop-failed:
//                     nothing is written, nothing is removed
//                  2. a `closed` line in the journal
//                  3. git -C <repo> worktree remove <worktree>         (never --force)
//                  4. git -C <repo> branch -d -- <branch>              (never -D; the remote is never touched)
//                  5. a `cleaned` line in the journal (always written once `closed` is, with only the gestures that worked)
//                a failing gesture => partial-cleanup (exit 1): a worktree that cannot be removed stops there (the branch is
//                not tried).
// Output         at most 8 lines. Text: stdout for exit 0, stderr for exit 1.
//                  close-and-clean <name>: closable | done | refused | partial
//                  reasons: <reason>, <reason>                      (only when there is a reason)
//                  not judged: change-open, change-not-merged (no forge)     (--forge none, closable or done)
//                  cost: <seconds> s, $<4 decimals>[ (lower bound[: no price for <model, ...>])]          (only once the cost was read)
//                  <planned|done|remaining>: stop <ref>                      (only when the session lives)
//                  <planned|done|remaining>: worktree-remove <worktree>
//                  <planned|done|remaining>: branch-d <branch>
//                  <first reason>: <advice>   or   to proceed: close-and-clean <name> --confirm
//                --json (stdout, two-space indented, even for exit 1):
//                  { closable, confirmed, reasons, cost: { durationMs, costUsd, lowerBound } | null,
//                    gestures: [{ gesture: stop|worktree-remove|branch-d, target, done }], notJudged: [...] }
//                  gestures is [] until the guard is green; notJudged is ['change-open', 'change-not-merged'] under --forge none.
// Journal        `closed`  { name, ref, sessionId, state: 'closed' }
//                `cleaned` { name, ref, sessionId, worktree?, branch?, cost?, partial }   (worktree and branch only once removed)
//
// Test overrides (honoured with MAGCC_SESSIONS_TEST=1, as the others of the tool):
//   MAGCC_SESSIONS_TEST_STOP_WAIT_MS   replaces STOP_WAIT_MS (the poll is at most a few hundred milliseconds)
//   MAGCC_SESSIONS_TEST_PROC_DIR       a folder that stands for /proc: <pid>/stat files
//   MAGCC_SESSIONS_TEST_SELF_PID       the pid that starts the chain of parents (else the pid of the process itself)
//
// Replay: MAGCC_JUDGE_LIB=<folder> points the core at another `scripts/lib` folder, MAGCC_JUDGE_SESSIONS_SCRIPT=<file> the command
// (a throw-away reference, for instance; its tool root, two folders up, must hold setup/model-policy.toml).
//
// Field names are read with brackets or destructuring where a word of the host list (name, to, pid, at, id, host, ...) would
// otherwise read as a dotted host name.

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIB = process.env['MAGCC_JUDGE_LIB']
  ? pathToFileURL(`${resolve(process.env['MAGCC_JUDGE_LIB'])}/`)
  : new URL('../scripts/lib/', import.meta.url);
const core = await import(new URL('sessions-core.mjs', LIB));
const SCRIPT = process.env['MAGCC_JUDGE_SESSIONS_SCRIPT'] ?? fileURLToPath(new URL('../scripts/sessions.mjs', import.meta.url));
const TOOL = realpathSync(dirname(dirname(SCRIPT)));
const REAL_POLICY = join(TOOL, 'setup', 'model-policy.toml');

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const sorted = (list) => [...list].sort();

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const MERGE_SHA = 'f0e1d2c3b4a5968778695a4b3c2d1e0f11223344';

// ---------------------------------------------------------------------------------------------
// The pure core.

describe('core: the tables', () => {
  it('has the eight events of the journal, `cleaned` last of them', () => {
    // R2: the journal also records the tmux `window` event; R5 adds `assigned`, `proposal-withdrawn` and `close-forced`; the place of those
    // four among the eight is free.
    const later = ['window', 'assigned', 'proposal-withdrawn', 'close-forced'];
    assert.deepEqual([...core.EVENTS].filter((event) => !later.includes(event)), ['launched', 'state', 'close-refused', 'closed', 'verdict', 'orchestrator', 'report', 'cleaned']);
    for (const event of later) assert.ok(core.EVENTS.includes(event), `the journal vocabulary has the ${event} event`);
  });

  it('has the reasons of close-and-clean after the twelve of close, in the order of the plan', () => {
    // R5 appends the three reasons of the options of `close` after the twenty-four of the contract.
    assert.deepEqual([...core.REASONS].slice(12, 24), [
      'session-not-found', 'session-ambiguous', 'self', 'not-linked-worktree', 'worktree-shared', 'protected-branch',
      'change-not-merged', 'not-integrated', 'other-work-not-integrated', 'cost-unreadable', 'stop-failed', 'partial-cleanup',
    ]);
    assert.deepEqual([...core.REASONS].slice(24), ['attribution-doubtful', 'successor-not-found', 'plan-different']);
    assert.equal(core.REASONS.length, 27);
    assert.equal(new Set(core.REASONS).size, 27, 'no reason twice');
  });

  it('waits at most 15 seconds for a stopped session to leave the harness', () => {
    assert.equal(core.STOP_WAIT_MS, 15_000);
  });
});

// ---------------------------------------------------------------------------------------------
describe('validBranchName(name)', () => {
  it('lets through the names that git gives to a branch and that cannot be read as an option', () => {
    for (const name of ['main', 'feat/t', 'release-1.2', 'a', 'x_y', 'Feature/ABC-123', 'a.b/c-d_e', '0start']) {
      assert.equal(core.validBranchName(name), true, name);
    }
  });

  it('refuses an empty name, a leading dash, a space, `..`, a trailing slash, a leading slash, a `.lock` end and a control character', () => {
    for (const name of ['', '-x', '--force', '-D', 'a b', 'a..b', 'a/', '/a', 'x.lock', 'feat/x.lock', 'a\nb', 'a\u0000b', 'a\tb', 'a\u007fb']) {
      assert.equal(core.validBranchName(name), false, JSON.stringify(name));
    }
  });

  it('refuses what is not a string', () => {
    for (const name of [undefined, null, 5, {}, ['main'], true]) assert.equal(core.validBranchName(name), false, String(name));
  });
});

// ---------------------------------------------------------------------------------------------
describe('hasProcessAncestor(target, start, parentOf)', () => {
  const chain = (map, calls = []) => (pid) => {
    calls.push(pid);
    return map.has(pid) ? map.get(pid) : undefined;
  };
  const PARENTS = new Map([[9000, 100], [100, 50], [50, 1], [1, 0]]);

  it('is true when the target is the start itself, without reading any parent', () => {
    const calls = [];
    assert.equal(core.hasProcessAncestor(9000, 9000, chain(PARENTS, calls)), true);
    assert.deepEqual(calls, []);
  });

  it('is true for an ancestor, and stops reading as soon as it is found', () => {
    const calls = [];
    assert.equal(core.hasProcessAncestor(100, 9000, chain(PARENTS, calls)), true);
    assert.deepEqual(calls, [9000]);
    assert.equal(core.hasProcessAncestor(1, 9000, chain(PARENTS)), true, 'the root of the chain too');
  });

  it('is false when the chain ends at 0 without meeting the target', () => {
    assert.equal(core.hasProcessAncestor(777, 9000, chain(PARENTS)), false);
    assert.equal(core.hasProcessAncestor(9000, 100, chain(PARENTS)), false, 'a child is not an ancestor');
  });

  it('is null when a parent cannot be read: a missing process, a negative, a fraction or a text', () => {
    for (const bad of [undefined, null, -1, 1.5, '50', NaN]) {
      const map = new Map([[9000, 100], [100, bad]]);
      assert.equal(core.hasProcessAncestor(777, 9000, chain(map)), null, String(bad));
    }
    assert.equal(core.hasProcessAncestor(777, 9000, chain(new Map())), null);
  });

  it('is null for a chain that loops, whatever the target', () => {
    const loop = new Map([[9000, 100], [100, 50], [50, 100]]);
    assert.equal(core.hasProcessAncestor(777, 9000, chain(loop)), null);
    assert.equal(core.hasProcessAncestor(1, 9000, chain(new Map([[9000, 9000]]))), null);
  });

  it('is null when the target or the start is not a positive integer', () => {
    for (const bad of [0, -3, 1.5, '41001', null, undefined, NaN]) {
      assert.equal(core.hasProcessAncestor(bad, 9000, chain(PARENTS)), null, `target ${String(bad)}`);
      assert.equal(core.hasProcessAncestor(100, bad, chain(PARENTS)), null, `start ${String(bad)}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('cleanGuard(facts)', () => {
  const GREEN = Object.freeze({
    state: 'idle',
    linked: true,
    shared: false,
    clean: true,
    protectedBranch: false,
    change: Object.freeze({ readable: true, open: false, merged: Object.freeze({ mergeCommitSha: MERGE_SHA, headSha: HEAD_SHA }) }),
    headSha: HEAD_SHA,
    ancestorOfBase: false,
    otherWork: false,
  });
  const guard = (over) => core.cleanGuard({ ...GREEN, ...over });
  const reasonsOf = (over) => guard(over)['reasons'];

  it('lets everything through when every fact is in order', () => {
    assert.deepEqual(core.cleanGuard(GREEN), { ok: true, reasons: [] });
  });

  it('lets an idle, a done and a stopped session through, and refuses a working and a blocked one', () => {
    for (const state of ['idle', 'done', 'stopped']) assert.deepEqual(reasonsOf({ state }), [], state);
    for (const state of ['working', 'blocked']) assert.deepEqual(reasonsOf({ state }), ['session-active'], state);
  });

  it('refuses a state it does not know, as unreadable: never as a default', () => {
    for (const state of ['unknown', 'zombie', '', undefined, null, 3]) assert.deepEqual(reasonsOf({ state }), ['facts-unreadable'], String(state));
  });

  it('judges outside a linked worktree on the worktree alone: the other facts are not judged, whatever they say', () => {
    const noise = { shared: true, clean: false, protectedBranch: true, change: 'garbage', headSha: 'nope', ancestorOfBase: 'maybe', otherWork: 'sans' };
    assert.deepEqual(guard({ linked: false }), { ok: false, reasons: ['not-linked-worktree'] });
    assert.deepEqual(guard({ linked: false, ...noise }), { ok: false, reasons: ['not-linked-worktree'] });
    assert.deepEqual(guard({ linked: false, state: 'working', ...noise })['reasons'], ['session-active', 'not-linked-worktree']);
    const bare = core.cleanGuard({ state: 'idle', linked: false });
    assert.deepEqual(bare, { ok: false, reasons: ['not-linked-worktree'] });
  });

  it('reads a `linked` that is not a boolean as unreadable, and judges nothing else', () => {
    for (const linked of [undefined, null, 'yes', 1, 0]) {
      assert.deepEqual(guard({ linked, clean: false, shared: true }), { ok: false, reasons: ['facts-unreadable'] }, String(linked));
    }
  });

  it('refuses a shared worktree, a dirty one and a protected branch, one fact at a time', () => {
    assert.deepEqual(reasonsOf({ shared: true }), ['worktree-shared']);
    assert.deepEqual(reasonsOf({ clean: false }), ['worktree-dirty']);
    assert.deepEqual(reasonsOf({ protectedBranch: true }), ['protected-branch']);
  });

  it('reads a boolean fact that is missing or of another type as unreadable, never as its harmless value', () => {
    for (const key of ['shared', 'clean', 'protectedBranch', 'otherWork', 'ancestorOfBase']) {
      for (const bad of [undefined, null, 'false', 0, 1]) {
        assert.deepEqual(reasonsOf({ [key]: bad }), ['facts-unreadable'], `${key}=${String(bad)}`);
      }
    }
  });

  it('refuses an open change, with a merged one before it or not', () => {
    assert.deepEqual(reasonsOf({ change: { readable: true, open: true, merged: { mergeCommitSha: MERGE_SHA, headSha: HEAD_SHA } } }), ['change-open']);
    assert.deepEqual(
      reasonsOf({ change: { readable: true, open: true, merged: null } }),
      ['change-open', 'change-not-merged', 'not-integrated'],
    );
  });

  it('refuses a branch without a merged change, even when its tip is in the base branch', () => {
    assert.deepEqual(reasonsOf({ change: { readable: true, open: false, merged: null }, ancestorOfBase: true }), ['change-not-merged']);
    assert.deepEqual(reasonsOf({ change: { readable: true, open: false, merged: null } }), ['change-not-merged', 'not-integrated']);
  });

  it('wants 40 lowercase hexadecimal digits for the merge commit of the merged change', () => {
    for (const mergeCommitSha of [null, undefined, '', 'abc123', 'f'.repeat(39), 'f'.repeat(41), 'z'.repeat(40), 'F'.repeat(40), 7]) {
      const change = { readable: true, open: false, merged: { mergeCommitSha, headSha: HEAD_SHA } };
      assert.deepEqual(reasonsOf({ change, ancestorOfBase: true }), ['change-not-merged'], String(mergeCommitSha));
      assert.deepEqual(reasonsOf({ change }), ['change-not-merged', 'not-integrated'], `${String(mergeCommitSha)}: a merged change that is not valid proves nothing`);
    }
  });

  it('integrates a branch that is an ancestor of the base, or the tip of its merged change (squash merge), and no other', () => {
    assert.deepEqual(reasonsOf({ ancestorOfBase: true, change: { readable: true, open: false, merged: { mergeCommitSha: MERGE_SHA, headSha: null } } }), []);
    assert.deepEqual(reasonsOf({ ancestorOfBase: false, change: { readable: true, open: false, merged: { mergeCommitSha: MERGE_SHA, headSha: HEAD_SHA } } }), []);
    for (const headSha of [OTHER_SHA, null, undefined, '']) {
      const change = { readable: true, open: false, merged: { mergeCommitSha: MERGE_SHA, headSha } };
      assert.deepEqual(reasonsOf({ change }), ['not-integrated'], String(headSha));
    }
  });

  it('does not judge the change under --forge none, and judges the integration on the base branch alone', () => {
    assert.deepEqual(reasonsOf({ change: 'not-judged', ancestorOfBase: true }), []);
    assert.deepEqual(reasonsOf({ change: 'not-judged', ancestorOfBase: false }), ['not-integrated']);
  });

  it('reads a change that cannot be read as unreadable, and still judges the rest', () => {
    for (const change of [undefined, null, 'x', 7, {}, { readable: false, open: false, merged: null }, { readable: 'yes', open: false, merged: null }]) {
      const { ok, reasons } = guard({ change });
      assert.equal(ok, false);
      assert.ok(reasons.includes('facts-unreadable'), JSON.stringify(change));
    }
    assert.ok(reasonsOf({ change: { readable: false, open: false, merged: null }, clean: false }).includes('worktree-dirty'));
  });

  it('reads a tip that is not 40 lowercase hexadecimal digits as unreadable', () => {
    for (const headSha of [undefined, null, '', 'abc', 'A'.repeat(40), '0'.repeat(41), 12]) {
      assert.ok(reasonsOf({ headSha }).includes('facts-unreadable'), String(headSha));
    }
  });

  it('refuses other work that is not integrated', () => {
    assert.deepEqual(reasonsOf({ otherWork: true }), ['other-work-not-integrated']);
    assert.deepEqual(reasonsOf({ otherWork: 'sans' }), ['facts-unreadable']);
  });

  it('gives every reason that applies, in the order of the table, `facts-unreadable` last', () => {
    const all = guard({
      state: 'blocked', shared: true, clean: false, protectedBranch: true, otherWork: true,
      change: { readable: true, open: true, merged: null }, ancestorOfBase: false,
    })['reasons'];
    assert.deepEqual(
      all.filter((reason) => reason !== 'protected-branch'),
      ['session-active', 'worktree-shared', 'worktree-dirty', 'change-open', 'change-not-merged', 'not-integrated', 'other-work-not-integrated'],
    );
    assert.ok(all.includes('protected-branch'));
    assert.equal(all.includes('facts-unreadable'), false);
    assert.equal(new Set(all).size, all.length, 'no reason twice');
    const mixed = guard({ state: 'working', clean: undefined })['reasons'];
    assert.deepEqual(mixed, ['session-active', 'facts-unreadable']);
  });

  it('fails closed on what is not an object of facts', () => {
    for (const facts of [undefined, null, 'idle', 3, [], [GREEN]]) {
      assert.deepEqual(core.cleanGuard(facts), { ok: false, reasons: ['facts-unreadable'] }, JSON.stringify(facts));
    }
    assert.deepEqual(core.cleanGuard({}), { ok: false, reasons: ['facts-unreadable'] });
  });

  it('only gives reasons of the closed table, and does not change the facts it is given', () => {
    const facts = JSON.parse(JSON.stringify({ ...GREEN, state: 'blocked', clean: false, otherWork: true }));
    const copy = JSON.parse(JSON.stringify(facts));
    const { reasons } = core.cleanGuard(facts);
    assert.deepEqual(facts, copy);
    for (const reason of reasons) assert.ok(core.REASONS.includes(reason), reason);
  });
});

// ---------------------------------------------------------------------------------------------
describe('core: the journal knows the `cleaned` event', () => {
  const NOW = new Date('2026-12-10T21:00:00.000Z');
  const ev = (fields) => core.journalEvent(fields, { now: NOW });
  const COST = { durationMs: 5000, costUsd: 0.0035, lowerBound: false };
  const SID = '1234abcd-0000-4000-8000-000000000002';

  it('writes a cleaned line with the worktree, the branch, the cost and whether the cleaning is partial', () => {
    const { line, warnings } = ev({
      event: 'cleaned', name: 'PLAN-T', ref: '1234abcd', sessionId: SID, worktree: '/repo-wt/t', branch: 'feat/t', cost: COST, partial: false,
    });
    assert.deepEqual(warnings, []);
    assert.deepEqual(line, {
      schema: 1, ts: '2026-12-10T21:00:00.000Z', event: 'cleaned', name: 'PLAN-T', ref: '1234abcd', sessionId: SID,
      worktree: '/repo-wt/t', branch: 'feat/t', cost: COST, partial: false,
    });
    assert.equal(ev({ event: 'cleaned', name: 'PLAN-T', partial: true }).line['partial'], true);
    assert.equal(ev({ event: 'cleaned', name: 'PLAN-T', cost: { ...COST, lowerBound: true } }).line['cost']['lowerBound'], true);
  });

  it('keeps `branch`, `cost` and `partial` on a cleaned line only', () => {
    for (const event of ['launched', 'state', 'closed', 'report', 'orchestrator']) {
      const { line } = ev({ event, name: 'N', branch: 'feat/t', cost: COST, partial: true, worktree: '/w' });
      // R5: a `closed` line also records the branch that its stop left in place (`closed` of the stop options of `close`).
      for (const key of ['branch', 'cost', 'partial']) assert.equal(key in line, event === 'closed' && key === 'branch', `${event}: ${key}`);
      assert.equal(line['worktree'], '/w', `${event}: the worktree stays what it was`);
    }
  });

  it('drops a cost that is not { durationMs >= 0, costUsd >= 0, lowerBound: boolean } with a warning, and keeps the line', () => {
    const bad = [
      'cheap', 5, [], {}, { durationMs: -1, costUsd: 1, lowerBound: false }, { durationMs: 5, costUsd: 'x', lowerBound: true },
      { durationMs: 5, costUsd: 1 }, { durationMs: 5, costUsd: 1, lowerBound: 'no' }, { durationMs: Number.NaN, costUsd: 1, lowerBound: false },
      { durationMs: 5, costUsd: Number.POSITIVE_INFINITY, lowerBound: false },
    ];
    for (const cost of bad) {
      const { line, warnings } = ev({ event: 'cleaned', name: 'N', cost });
      assert.equal(line['event'], 'cleaned', JSON.stringify(cost));
      assert.equal('cost' in line, false, JSON.stringify(cost));
      assert.equal(warnings.length, 1, JSON.stringify(cost));
      assert.match(warnings[0], /^warning: /);
    }
  });

  it('drops a `partial` that is not a boolean with a warning: never cast', () => {
    for (const partial of ['yes', 'false', 1, 0, {}]) {
      const { line, warnings } = ev({ event: 'cleaned', name: 'N', partial });
      assert.equal('partial' in line, false, JSON.stringify(partial));
      assert.equal(warnings.length, 1, JSON.stringify(partial));
      assert.match(warnings[0], /^warning: /);
    }
  });

  it('puts no control character in the branch of a cleaned line', () => {
    const { line } = ev({ event: 'cleaned', name: 'N', branch: 'feat/a\nb' });
    assert.equal(/[\u0000-\u001f\u007f]/.test(line['branch']), false);
  });

  it('accepts the new reasons on a close-refused line', () => {
    const wanted = [
      'session-not-found', 'session-ambiguous', 'self', 'not-linked-worktree', 'worktree-shared', 'protected-branch',
      'change-not-merged', 'not-integrated', 'other-work-not-integrated', 'cost-unreadable', 'stop-failed', 'partial-cleanup',
    ];
    const { line, warnings } = ev({ event: 'close-refused', name: 'N', reasons: wanted });
    assert.deepEqual(line['reasons'], wanted);
    assert.deepEqual(warnings, []);
  });

  it('reads a cleaned line back, and drops a line whose event is a near miss', () => {
    const written = ev({ event: 'cleaned', name: 'PLAN-T', worktree: '/w', branch: 'b', cost: COST, partial: false }).line;
    const text = `${JSON.stringify(written)}\n${JSON.stringify({ ...written, event: 'cleanup' })}\n`;
    const { entries, warnings } = core.parseJournal(text);
    assert.deepEqual(entries, [written]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^warning: /);
  });

  it('keeps a session closed after its cleaned line, with the cleaned line as its last event', () => {
    const lines = [
      ev({ event: 'launched', name: 'PLAN-T', ref: '1234abcd', sessionId: SID, worktree: '/w', repo: '/r', state: 'working' }).line,
      core.journalEvent({ event: 'closed', name: 'PLAN-T', ref: '1234abcd', sessionId: SID, state: 'closed' }, { now: new Date('2026-12-10T21:05:00.000Z') }).line,
      core.journalEvent({ event: 'cleaned', name: 'PLAN-T', ref: '1234abcd', sessionId: SID, partial: false }, { now: new Date('2026-12-10T21:06:00.000Z') }).line,
    ];
    const snap = core.snapshot(lines, [], [], { now: NOW });
    assert.equal(snap['sessions'].length, 1);
    assert.equal(snap['sessions'][0]['state'], 'closed');
    assert.equal(snap['sessions'][0]['lastEvent'], 'cleaned');
    assert.equal(snap['sessions'][0]['closedAt'], '2026-12-10T21:05:00.000Z');
  });
});

// ---------------------------------------------------------------------------------------------
// The command line: the scratch space.

const PLAN_REL = 'docs/plans/plan-t.agent.md';
const BASE_DATE = '2026-01-01T00:00:00Z';
const LAUNCH = '2026-06-01T00:00:00.000Z';
const ORCH_TS = '2026-05-31T00:00:00.000Z';
const SID_T = '1234abcd-0000-4000-8000-000000000002';
const SID_O = '0f0f0f0f-0000-4000-8000-0000000000b2';
const SID_X = 'c0c0c0c0-0000-4000-8000-0000000000c1';
const SID_OLD = 'dddddddd-0000-4000-8000-0000000000d1';
const SID_T2 = '5678abcd-0000-4000-8000-000000000003';
const SELF_PID = 9000;
const ORCH_PID = 555;
const TARGET_PID = 41001;
const KNOWN_MODEL = (() => {
  const block = readFileSync(REAL_POLICY, 'utf8').split(/^\[/m).find((b) => b.startsWith('tiers.anthropic]'));
  return /^fast\s*=\s*"([^"]+)"/m.exec(block ?? '')?.[1] ?? 'model-missing-from-the-policy';
})();

let tmp;
let home;
let registry;
let harnessDir;
let fakeBin;
let logBin;
let procDir;
let settings;
let traceFile;
let caseCount = 0;

/** A fake program written in node. */
function writeFake(file, body) {
  writeFileSync(file, `#!${process.execPath}\n${body}\n`);
  chmodSync(file, 0o755);
}

// Every fake appends `{ tool, argv, events }` to the trace: `events` are the events of the journal AT THAT MOMENT, so that the
// order of the gestures against the journal can be judged.
const SNAP_EVENTS = `
const snapEvents = () => {
  try {
    return fs.readFileSync(path.join(process.env.MAGCC_SESSIONS_DIR, 'journal.jsonl'), 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l).event);
  } catch { return []; }
};
const trace = (tool, argv) => fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ tool, argv, events: snapEvents() }) + '\\n');
`;

const FAKE_HARNESS = `
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
${SNAP_EVENTS}
const argv = process.argv.slice(2);
const read = (file) => { try { return fs.readFileSync(path.join(dir, file), 'utf8'); } catch { return null; } };
trace('claude', argv);
if (argv[0] === 'agents') {
  if (read('agents-fail') !== null) process.exit(1);
  if (fs.existsSync(path.join(dir, 'stopped'))) {
    const n = Number(read('stopped') || 0);
    const lag = Number(read('stop-lag') ?? 0);
    if (read('agents-fail-after-stop') !== null) process.exit(1);
    const after = read('agents-after-stop.json');
    if (after !== null && n >= lag) { process.stdout.write(after); process.exit(0); }
    fs.writeFileSync(path.join(dir, 'stopped'), String(n + 1));
  }
  process.stdout.write(read('agents.json') ?? '[]');
  process.exit(0);
}
if (argv[0] === 'stop') {
  const code = Number(read('stop-exit') ?? 0);
  if (code === 0) fs.writeFileSync(path.join(dir, 'stopped'), '0');
  process.exit(code);
}
process.exit(1);
`;

const FAKE_FORGE = (name) => `
const fs = require('node:fs');
const path = require('node:path');
${SNAP_EVENTS}
const read = (file) => { try { return fs.readFileSync(path.join(__dirname, file), 'utf8'); } catch { return null; } };
trace(${JSON.stringify(name)}, process.argv.slice(2));
process.stdout.write(read(${JSON.stringify(`${name}-output`)}) ?? '[]');
process.exit(Number(read(${JSON.stringify(`${name}-exit`)}) ?? 0));
`;

const realGit = () => spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

const FAKE_GIT = (real) => `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
${SNAP_EVENTS}
const argv = process.argv.slice(2);
trace('git', argv);
if (process.env.FAKE_NONET === '1') {
  if (argv.includes('fetch')) process.exit(0);
  if (argv.some((word) => ['ls-remote', 'pull', 'push', 'clone'].includes(word))) process.exit(1);
}
const r = spawnSync(${JSON.stringify(real)}, argv, { stdio: 'inherit' });
process.exit(r.status ?? 1);
`;

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'magcc-clean-')));
  home = join(tmp, 'home');
  registry = join(tmp, 'registry');
  harnessDir = join(tmp, 'harness');
  fakeBin = join(tmp, 'bin-fake');
  logBin = join(tmp, 'bin-log');
  procDir = join(tmp, 'proc');
  settings = join(tmp, 'settings.json');
  traceFile = join(tmp, 'trace.log');
  for (const folder of [home, harnessDir, fakeBin, logBin, join(tmp, 'cases')]) mkdirSync(folder, { recursive: true });
  writeFake(join(harnessDir, 'claude'), FAKE_HARNESS);
  writeFake(join(fakeBin, 'gh'), FAKE_FORGE('gh'));
  writeFake(join(fakeBin, 'glab'), FAKE_FORGE('glab'));
  writeFake(join(logBin, 'git'), FAKE_GIT(realGit()));
  writeFileSync(settings, JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }));
});

after(() => rmSync(tmp, { recursive: true, force: true }));

/** `<pid> (<comm>) S <ppid> ...`: the file of /proc that the tool reads (the fields that count are the third and fourth). */
const statLine = (pid, ppid, comm = 'node') => `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n`;

/** Replaces the fake /proc by the chain `parents` = [[pid, ppid, comm?], ...]. */
function setProc(parents) {
  rmSync(procDir, { recursive: true, force: true });
  for (const [pid, ppid, comm] of parents) {
    mkdirSync(join(procDir, String(pid)), { recursive: true });
    writeFileSync(join(procDir, String(pid), 'stat'), statLine(pid, ppid, comm));
  }
}
const DEFAULT_CHAIN = [[SELF_PID, 100], [100, 1], [1, 0]];

beforeEach(() => {
  rmSync(registry, { recursive: true, force: true });
  rmSync(join(home, '.claude'), { recursive: true, force: true });
  for (const file of readdirSync(harnessDir)) if (file !== 'claude') rmSync(join(harnessDir, file), { force: true });
  for (const file of readdirSync(fakeBin)) if (file !== 'gh' && file !== 'glab') rmSync(join(fakeBin, file), { force: true });
  rmSync(traceFile, { force: true });
  setProc(DEFAULT_CHAIN);
});

const HARNESS_BIN = () => join(harnessDir, 'claude');

/** Spawn the command line. `proc: 'real'` leaves /proc to the tool; `nonet` makes the git wrapper answer fetch and refuse the network. */
function run(args, { env = {}, nonet = false, proc = 'fake' } = {}) {
  const full = { ...process.env };
  for (const key of Object.keys(full)) if ((key.startsWith('MAGCC_') && !key.startsWith('MAGCC_JUDGE_')) || key.startsWith('FAKE_')) delete full[key];
  Object.assign(full, {
    HOME: home,
    USERPROFILE: home,
    MAGCC_SESSIONS_DIR: registry,
    MAGCC_SESSIONS_HARNESS_BIN: HARNESS_BIN(),
    MAGCC_SESSIONS_SETTINGS: settings,
    MAGCC_SESSIONS_TEST: '1',
    MAGCC_SESSIONS_TEST_STOP_WAIT_MS: '600',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    FAKE_TRACE: traceFile,
    FAKE_NONET: nonet ? '1' : '0',
    PATH: `${logBin}:${fakeBin}:${process.env['PATH']}`,
    ...(proc === 'fake' ? { MAGCC_SESSIONS_TEST_PROC_DIR: procDir, MAGCC_SESSIONS_TEST_SELF_PID: String(SELF_PID) } : {}),
    ...env,
  });
  for (const [key, value] of Object.entries(full)) if (value === undefined) delete full[key];
  const started = Date.now();
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: full, cwd: tmp, timeout: 120_000 });
  return { code: r.status, out: r.stdout, err: r.stderr, error: r.error, ms: Date.now() - started };
}

// --- the fakes, from the test's point of view
const setAgents = (list) => writeFileSync(join(harnessDir, 'agents.json'), JSON.stringify(list));
const setAfterStop = (list) => writeFileSync(join(harnessDir, 'agents-after-stop.json'), JSON.stringify(list));
const setHarnessFlag = (file, value = '1') => writeFileSync(join(harnessDir, file), String(value));
// The fake harness answers with the list of `setAfterStop` for good once it was asked to stop: a test that builds several worlds clears it.
const clearStopMarker = () => rmSync(join(harnessDir, 'stopped'), { force: true });
const setForge = (tool, output, code = 0) => {
  writeFileSync(join(fakeBin, `${tool}-output`), typeof output === 'string' ? output : JSON.stringify(output));
  writeFileSync(join(fakeBin, `${tool}-exit`), String(code));
};
const trace = () => (existsSync(traceFile) ? readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const gitCalls = () => trace().filter((t) => t['tool'] === 'git').map((t) => t['argv']);
const stopCalls = () => trace().filter((t) => t['tool'] === 'claude' && t['argv'][0] === 'stop');
const forgeCalls = (tool) => trace().filter((t) => t['tool'] === tool).map((t) => t['argv']);
const isRemoval = (argv) => argv.includes('remove') || argv.includes('-d') || argv.includes('-D') || argv.includes('--delete');
const destructiveGit = () => gitCalls().filter(isRemoval);

// --- the journal, from the test's point of view
const journalFile = () => join(registry, 'journal.jsonl');
const journalText = () => (existsSync(journalFile()) ? readFileSync(journalFile(), 'utf8') : null);
const journalLines = () => (journalText() ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const writeJournal = (lines) => {
  mkdirSync(registry, { recursive: true });
  writeFileSync(journalFile(), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
};
const eventsOf = () => journalLines().filter((line) => line['event'] !== 'state' && line['event'] !== 'close-refused').map((line) => line['event']);
const withoutTs = (line) => {
  assert.match(line['ts'], ISO, 'every line is stamped');
  assert.ok(Math.abs(Date.parse(line['ts']) - new Date().getTime()) < 120_000, 'with the clock of the moment');
  const { ts: _ts, ...rest } = line;
  return rest;
};
const lastLine = (event) => journalLines().filter((line) => line['event'] === event).pop();

// --- git, from the test's point of view
function git(cwd, args, { date = BASE_DATE, allowFail = false } = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'tester', GIT_AUTHOR_EMAIL: 'tester', GIT_COMMITTER_NAME: 'tester', GIT_COMMITTER_EMAIL: 'tester',
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    },
  });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}
const branchExists = (c, branch = c.branch) => spawnSync('git', ['-C', c.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
const remoteBranchSha = (c, branch = c.branch) => git(c.bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true });
const worktreePaths = (c) => git(c.repo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));

/** A transcript of the session: one question, one answer of 5 seconds, 1000 tokens in and 500 out, by `model`. */
function writeTranscript(sessionId, model) {
  const folder = join(home, '.claude', 'projects', '-work-plan-t');
  mkdirSync(folder, { recursive: true });
  const lines = [
    { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', uuid: 'u1', message: { role: 'user', content: 'go' } },
    {
      type: 'assistant', timestamp: '2026-12-01T10:00:05.000Z', requestId: 'req_1', uuid: 'u2',
      message: { id: 'msg_1', model, content: [], usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    },
  ];
  writeFileSync(join(folder, `${sessionId}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
}

const agentOf = (c, over = {}) => ({
  id: '1234abcd', cwd: c.wt, kind: 'background', startedAt: 2, sessionId: SID_T, name: 'PLAN-T', state: 'idle', pid: TARGET_PID, ...over,
});
const ORCH_AGENT = (c) => ({ pid: ORCH_PID, cwd: c.repo, kind: 'interactive', startedAt: 1, sessionId: SID_O, name: 'ORCH-MAIN', status: 'busy' });
const orchestratorLine = (over = {}) => ({
  schema: 1, ts: ORCH_TS, event: 'orchestrator', name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_O, pid: ORCH_PID, state: 'working', ...over,
});
const launchedLine = (c, over = {}) => ({
  schema: 1, ts: c.launchTs, event: 'launched', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, pid: TARGET_PID,
  plan: join(c.wt, PLAN_REL), repo: c.repo, worktree: c.wt, state: 'working', ...over,
});

/**
 * A real repository with a local bare remote and the launch worktree on its own branch (one commit, pushed), the registry that
 * describes the session PLAN-T launched there (and the orchestrator ORCH-MAIN), the fake harness that lists them both, and a
 * transcript of PLAN-T. `integrated`: the branch was merged into main, locally and on the remote.
 *   repo  main worktree, branch main      wt  launch worktree, branch `branch`      bare  the remote
 */
function makeWorld({
  remote = 'local', integrated = true, launchTs = LAUNCH, state = 'idle', pid = TARGET_PID, model = KNOWN_MODEL, branch = 'feat/t', journal = true,
} = {}) {
  caseCount += 1;
  const root = join(tmp, 'cases', `c${caseCount}`);
  const bare = join(root, 'origin.git');
  const repo = join(root, 'repo');
  const wt = join(root, 'wt-t');
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q', '--bare', '-b', 'main', bare]);
  git(root, ['init', '-q', '-b', 'main', repo]);
  mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
  writeFileSync(join(repo, PLAN_REL), '---\nstatus: in-progress\ncreated: 2026-12-01\n---\n# Plan T\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'plan']);
  git(repo, ['remote', 'add', 'origin', bare]);
  git(repo, ['push', '-q', 'origin', 'main']);
  git(repo, ['fetch', '-q', 'origin']);
  git(repo, ['worktree', 'add', '-q', '--no-track', '-b', branch, wt, 'main']);
  writeFileSync(join(wt, 'work.txt'), 'work\n');
  git(wt, ['add', 'work.txt']);
  git(wt, ['commit', '-q', '-m', 'work']);
  git(wt, ['push', '-q', 'origin', branch]);
  if (integrated) {
    git(repo, ['merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch]);
    git(repo, ['push', '-q', 'origin', 'main']);
  }
  const tip = git(wt, ['rev-parse', 'HEAD']);
  if (remote === 'github') git(repo, ['remote', 'set-url', 'origin', 'https://github.com/o/r']);
  if (remote === 'gitlab') git(repo, ['remote', 'set-url', 'origin', 'https://git.example.com/team/tool.git']);
  const c = { root, bare, repo, wt, tip, branch, launchTs, nonet: remote !== 'local' };
  if (journal) writeJournal([orchestratorLine(), launchedLine(c)]);
  setAgents([ORCH_AGENT(c), agentOf(c, { state, ...(pid === null ? { pid: undefined } : { pid }) })]);
  if (model !== null) writeTranscript(SID_T, model);
  return c;
}

/** A commit made after the launch that no worktree has: a new branch `name` at the commit time `date` (plumbing: nothing is checked out). */
function branchAt(c, name, date) {
  const tree = git(c.repo, ['rev-parse', 'main^{tree}']);
  const sha = git(c.repo, ['commit-tree', tree, '-p', 'main', '-m', name], { date });
  git(c.repo, ['branch', name, sha]);
  return sha;
}

/** A second linked worktree of the repository on its own branch, made now (so after the launch), on main. */
function strayWorktree(c, name) {
  const path = join(c.root, name);
  git(c.repo, ['worktree', 'add', '-q', '--no-track', '-b', `feat/${name}`, path, 'main']);
  return path;
}
const commitIn = (path, file) => {
  writeFileSync(join(path, file), 'x\n');
  git(path, ['add', file]);
  git(path, ['commit', '-q', '-m', file]);
};

/** `close-and-clean PLAN-T` on the world. Parses the JSON of --json. */
function clean(c, { confirm = false, json = true, forge = c.nonet ? null : 'none', name = 'PLAN-T', args = [], env, proc } = {}) {
  const argv = ['close-and-clean', name];
  if (forge) argv.push('--forge', forge);
  if (json) argv.push('--json');
  if (confirm) argv.push('--confirm');
  argv.push(...args);
  const r = run(argv, { env, nonet: c.nonet, proc });
  let body = null;
  if (json) {
    try {
      body = JSON.parse(r.out);
    } catch {
      body = null;
    }
  }
  return { ...r, body };
}
const shownLines = (r) => (r.code === 0 ? r.out : r.err).split('\n').filter((line) => line !== '');

/** What the command must leave alone when it refuses: the session, the worktree, the branch, the remote, the journal. */
function snapshotWorld(c) {
  return { journal: journalText(), registry: existsSync(registry) ? readdirSync(registry).sort() : null, remote: remoteBranchSha(c), tip: c.tip };
}
function assertUntouched(c, before) {
  assert.deepEqual(stopCalls(), [], 'nothing was stopped');
  assert.deepEqual(destructiveGit(), [], 'nothing was removed, nothing was deleted');
  assert.equal(existsSync(c.wt), true, 'the worktree is there');
  assert.equal(branchExists(c), true, 'the branch is there');
  assert.equal(remoteBranchSha(c), before.remote, 'the remote is as it was');
  assert.deepEqual(eventsOf().filter((event) => event === 'closed' || event === 'cleaned'), [], 'no closed line, no cleaned line');
}

/** Dry run of the case: it must refuse with exactly `reasons`, and leave everything alone. */
function expectRefused(c, reasons, options = {}) {
  const before = snapshotWorld(c);
  const r = clean(c, options);
  assert.equal(r.code, 1, `${r.out}${r.err}`);
  assert.ok(r.body, `JSON on stdout: ${r.out} / ${r.err}`);
  assert.equal(r.body['closable'], false);
  assert.deepEqual(r.body['reasons'], reasons);
  assert.deepEqual(r.body['gestures'], []);
  assertUntouched(c, before);
  assert.equal(journalText(), before.journal, 'a dry run writes nothing');
  return r;
}

// ---------------------------------------------------------------------------------------------
describe('this file: the world describes what it says it describes', () => {
  it('builds a real repository with a local remote, a clean launch worktree on its own pushed branch, merged into main', () => {
    const c = makeWorld();
    assert.equal(git(c.wt, ['status', '--porcelain']), '');
    assert.equal(git(c.wt, ['branch', '--show-current']), 'feat/t');
    assert.equal(git(c.repo, ['config', '--get', 'remote.origin.url']), c.bare);
    assert.equal(git(c.repo, ['rev-parse', 'refs/remotes/origin/main']), git(c.bare, ['rev-parse', 'refs/heads/main']));
    assert.equal(spawnSync('git', ['-C', c.repo, 'merge-base', '--is-ancestor', c.tip, 'refs/remotes/origin/main']).status, 0);
    assert.equal(spawnSync('git', ['-C', c.repo, 'merge-base', '--is-ancestor', c.tip, 'refs/heads/main']).status, 0, 'and in the local main: branch -d accepts it');
    assert.equal(c.tip, remoteBranchSha(c));
    assert.deepEqual(journalLines().map((line) => line['event']), ['orchestrator', 'launched']);
  });

  it('builds the not-yet-merged world: the tip is in no branch of the remote but its own', () => {
    const c = makeWorld({ integrated: false });
    assert.equal(spawnSync('git', ['-C', c.repo, 'merge-base', '--is-ancestor', c.tip, 'refs/remotes/origin/main']).status, 1);
  });

  it('logs the calls of the fakes, in order, with the events of the journal at that moment', () => {
    const c = makeWorld();
    const r = spawnSync(HARNESS_BIN(), ['agents', '--json', '--all'], { encoding: 'utf8', env: { ...process.env, FAKE_TRACE: traceFile, MAGCC_SESSIONS_DIR: registry } });
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).length, 2);
    spawnSync(join(logBin, 'git'), ['-C', c.repo, 'status'], { env: { ...process.env, FAKE_TRACE: traceFile, MAGCC_SESSIONS_DIR: registry } });
    assert.deepEqual(trace().map((t) => [t['tool'], t['argv'][0], t['events']]), [
      ['claude', 'agents', ['orchestrator', 'launched']],
      ['git', '-C', ['orchestrator', 'launched']],
    ]);
  });

  it('puts a fake /proc where the tool is told to read it, with the chain of the process', () => {
    assert.equal(readFileSync(join(procDir, String(SELF_PID), 'stat'), 'utf8').split(') ')[1].split(' ')[1], '100');
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean: usage', () => {
  const usage = (args, label) => {
    const r = run(args);
    assert.equal(r.code, 2, label);
    assert.equal(r.out, '', label);
    assert.notEqual(r.err.trim(), '', `${label}: the usage is explained on stderr`);
    assert.equal(r.err.includes('unknown command'), false, `${label}: the subcommand exists`);
    assert.deepEqual(stopCalls(), [], label);
    assert.deepEqual(destructiveGit(), [], label);
  };

  it('is listed in the usage of the tool', () => {
    const r = run(['frobnicate']);
    assert.equal(r.code, 2);
    assert.ok(r.err.includes('close-and-clean'), r.err);
  });

  it('exits 2 without a name, with two names, with an unknown option or with --forge outside gh, glab and none', () => {
    usage(['close-and-clean'], 'no name');
    usage(['close-and-clean', 'A', 'B'], 'two names');
    usage(['close-and-clean', 'PLAN-T', '--bogus'], 'unknown option');
    usage(['close-and-clean', 'PLAN-T', '--forge', 'bitbucket'], '--forge bitbucket');
    usage(['close-and-clean', 'PLAN-T', '--check'], '--check belongs to close');
  });

  it('refuses --forge none when the remote is not local, and --forge gh or glab when it is another forge, before doing anything', () => {
    const lab = makeWorld({ remote: 'gitlab', integrated: false });
    const before = snapshotWorld(lab);
    const none = clean(lab, { forge: 'none', confirm: true, json: false });
    assert.equal(none.code, 1);
    assert.match(none.err, /^Refused \(forge-none-needs-local-remote\): /);
    assert.equal(none.out, '');
    const wrong = clean(lab, { forge: 'gh', confirm: true, json: false });
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /^Refused \(forge-mismatch\): /);
    assertUntouched(lab, before);
    assert.equal(journalText(), before.journal);
    const local = makeWorld();
    const mismatch = clean(local, { forge: 'glab', json: false });
    assert.equal(mismatch.code, 1);
    assert.match(mismatch.err, /^Refused \(forge-mismatch\): /);
  });

  it('does nothing with --confirm when a test override is set and MAGCC_SESSIONS_TEST is not 1', () => {
    const c = makeWorld();
    const before = snapshotWorld(c);
    const r = clean(c, { confirm: true, env: { MAGCC_SESSIONS_TEST: '0' } });
    assert.equal(r.code, 1);
    assertUntouched(c, before);
    assert.equal(journalText(), before.journal);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean: which session', () => {
  it('finds a session of the registry by its name', () => {
    const c = makeWorld();
    const r = clean(c);
    assert.equal(r.code, 0, r.err);
  });

  it('answers session-not-found for a name that is nowhere, for a live session that is not in the registry, and for a stranger session id', () => {
    const c = makeWorld();
    expectRefused(c, ['session-not-found'], { name: 'NOBODY' });
    setAgents([ORCH_AGENT(c), agentOf(c), { id: 'c0c0c0c0', cwd: c.root, kind: 'background', startedAt: 3, sessionId: SID_X, name: 'STRANGER', state: 'idle', pid: 7777 }]);
    expectRefused(c, ['session-not-found'], { name: 'STRANGER' });
    expectRefused(c, ['session-not-found'], { args: ['--session-id', SID_X] });
    expectRefused(c, ['session-not-found'], { args: ['--session-id', 'nope'] });
  });

  it('answers session-ambiguous for two open sessions of that name, and --session-id tells them apart', () => {
    const c = makeWorld();
    const second = { ...launchedLine(c), ts: '2026-06-02T00:00:00.000Z', ref: '5678abcd', sessionId: SID_T2, pid: 41002 };
    writeJournal([orchestratorLine(), launchedLine(c), second]);
    setAgents([ORCH_AGENT(c), agentOf(c), agentOf(c, { id: '5678abcd', sessionId: SID_T2, pid: 41002, cwd: c.root })]);
    expectRefused(c, ['session-ambiguous']);
    const one = clean(c, { args: ['--session-id', SID_T] });
    assert.equal(one.code, 0, `${one.out}${one.err}`);
    assert.equal(one.body['gestures'].find((g) => g['gesture'] === 'stop')?.['target'], '1234abcd');
    const two = clean(c, { args: ['--session-id', SID_T2] });
    assert.deepEqual(two.body['reasons'], ['worktree-shared'], 'the other one is resolved, and its worktree is in use by the first');
  });

  it('leaves out an older session of the same name that is already closed', () => {
    const c = makeWorld();
    const old = { ...launchedLine(c), ts: '2026-05-01T00:00:00.000Z', ref: 'dddddddd', sessionId: SID_OLD, pid: 40000 };
    const closed = { schema: 1, ts: '2026-05-02T00:00:00.000Z', event: 'closed', name: 'PLAN-T', ref: 'dddddddd', sessionId: SID_OLD, state: 'closed' };
    writeJournal([orchestratorLine(), old, closed, launchedLine(c)]);
    const r = clean(c);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.equal(r.body['gestures'][0]['target'], '1234abcd');
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean: self (the orchestrator, or a process that holds the one that runs)', () => {
  it('refuses the session whose address was set as the orchestrator, by session id, with exactly [self], even with --confirm', () => {
    const c = makeWorld();
    writeJournal([launchedLine(c), orchestratorLine({ name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, pid: undefined })]);
    expectRefused(c, ['self']);
    const before = snapshotWorld(c);
    const sure = clean(c, { confirm: true });
    assert.equal(sure.code, 1);
    assert.deepEqual(sure.body['reasons'], ['self']);
    assertUntouched(c, before);
  });

  it('refuses the orchestrator session itself, found by the name of its address', () => {
    const c = makeWorld();
    const r = expectRefused(c, ['self'], { name: 'ORCH-MAIN' });
    assert.equal(r.body['cost'], null);
  });

  it('refuses a session that has the pid of the orchestrator address', () => {
    const c = makeWorld();
    writeJournal([launchedLine(c), orchestratorLine({ pid: TARGET_PID })]);
    expectRefused(c, ['self']);
  });

  it('refuses a session whose process is the current process, or one of its ancestors, with exactly [self]', () => {
    for (const pid of [SELF_PID, 100, 1]) {
      const c = makeWorld({ pid });
      expectRefused(c, ['self']);
      const before = snapshotWorld(c);
      assert.equal(clean(c, { confirm: true }).code, 1, `pid ${pid}`);
      assertUntouched(c, before);
    }
  });

  it('reads the parent of a process that has parentheses and spaces in its name from the last parenthesis', () => {
    setProc([[SELF_PID, 100], [100, 1, 'x) S 7 (y'], [1, 0]]);
    const c = makeWorld({ pid: 1 });
    expectRefused(c, ['self']);
  });

  it('does not take a process that is not in the chain for the current one', () => {
    setProc([[SELF_PID, 100], [100, 1], [1, 0], [TARGET_PID, 1]]);
    const c = makeWorld();
    assert.equal(clean(c).code, 0);
  });

  it('refuses with exactly [facts-unreadable] when the chain of parents cannot be read: never a green light', () => {
    setProc([[SELF_PID, 100], [1, 0]]);
    const c = makeWorld();
    expectRefused(c, ['facts-unreadable']);
    setProc([[SELF_PID, 100], [100, 1, 'broken'], [1, 0]]);
    writeFileSync(join(procDir, '100', 'stat'), 'garbage\n');
    expectRefused(c, ['facts-unreadable']);
    setProc([[SELF_PID, 100], [100, SELF_PID]]);
    expectRefused(c, ['facts-unreadable']);
    const before = snapshotWorld(c);
    assert.equal(clean(c, { confirm: true }).code, 1);
    assertUntouched(c, before);
  });

  it('reads the real /proc when it is not told otherwise: the test process that spawned the command is one of its ancestors', { skip: !existsSync('/proc/self/stat') }, () => {
    const c = makeWorld({ pid: process.pid });
    expectRefused(c, ['self'], { proc: 'real' });
  });

  it('ignores the fake /proc and the fake own pid when MAGCC_SESSIONS_TEST is not 1: the real /proc answers', () => {
    // The fake chain has no entry for the real pid of the command: if it were read, the chain would be unreadable.
    const c = makeWorld();
    const r = clean(c, { env: { MAGCC_SESSIONS_TEST: undefined } });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.equal(r.body['closable'], true);
    assert.deepEqual(r.body['reasons'], []);
  });

  it('does not need the chain for a session that has no process (a stopped one): its pid is unknown, it cannot hold the command', () => {
    setProc([[SELF_PID, 100]]);
    const c = makeWorld({ state: 'stopped', pid: null });
    const r = clean(c);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean: a session that lives but has no usable pid is never judged', () => {
  const ABSENT = Symbol('absent');
  const LIVE_STATES = ['working', 'blocked', 'idle', 'done', 'failed'];

  /** A world whose harness lists the session in `state`, with the raw `pid` as the harness gave it (or without a pid field). */
  function worldWithPid(state, pid) {
    const c = makeWorld({ state });
    const agent = agentOf(c, { state });
    if (pid === ABSENT) delete agent['pid'];
    else agent['pid'] = pid;
    setAgents([ORCH_AGENT(c), agent]);
    return c;
  }

  it('refuses with exactly [facts-unreadable] an idle session whose pid is null, a working one whose pid is absent, a done one whose pid is 0', () => {
    for (const [state, pid] of [['idle', null], ['working', ABSENT], ['done', 0]]) {
      const c = worldWithPid(state, pid);
      const r = expectRefused(c, ['facts-unreadable']);
      assert.equal(r.body['cost'], null, `${state} / ${String(pid)}: nothing was costed`);
    }
  });

  it('refuses the same way every live state whose pid is null, absent, 0, negative or not an integer', () => {
    for (const state of LIVE_STATES) {
      for (const pid of [null, ABSENT, 0, -7, 1.5]) {
        expectRefused(worldWithPid(state, pid), ['facts-unreadable']);
      }
    }
  });

  it('does not stop, remove, delete or write anything with --confirm either', () => {
    for (const [state, pid] of [['idle', null], ['working', ABSENT], ['done', 0], ['failed', -1], ['blocked', 2.5]]) {
      const c = worldWithPid(state, pid);
      const before = snapshotWorld(c);
      const r = clean(c, { confirm: true });
      assert.equal(r.code, 1, `${state} / ${String(pid)}: ${r.out}${r.err}`);
      assert.deepEqual(r.body['reasons'], ['facts-unreadable']);
      assert.deepEqual(r.body['gestures'], []);
      assertUntouched(c, before);
      assert.equal(journalText(), before.journal, 'the journal is as it was');
      rmSync(traceFile, { force: true });
    }
  });

  it('still judges a stopped session that has no pid, and refuses a done one that has a pid that is not in a readable chain', () => {
    const stopped = worldWithPid('stopped', ABSENT);
    assert.equal(clean(stopped).code, 0);
    // a real positive pid that the chain cannot follow stays unreadable: the usable-pid case keeps its refusal
    setProc([[SELF_PID, 100], [1, 0]]);
    expectRefused(worldWithPid('done', TARGET_PID), ['facts-unreadable']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean --confirm: the stop reaches every session that occupies the worktree (done and failed too)', () => {
  const stopIndex = (calls) => calls.findIndex((t) => t['tool'] === 'claude' && t['argv'][0] === 'stop');
  const removeIndex = (calls) => calls.findIndex((t) => t['tool'] === 'git' && t['argv'].includes('worktree') && t['argv'].includes('remove'));

  it('shows the stop among the gestures of a dry run for a done session and a failed one, and not for a stopped one', () => {
    for (const state of ['done', 'failed']) {
      const r = clean(makeWorld({ state }));
      assert.equal(r.code, 0, `${state}: ${r.out}${r.err}`);
      assert.deepEqual(r.body['gestures'].map((g) => g['gesture']), ['stop', 'worktree-remove', 'branch-d'], state);
      assert.deepEqual(stopCalls(), [], `${state}: a dry run stops nothing`);
    }
    const stopped = clean(makeWorld({ state: 'stopped' }));
    assert.equal(stopped.code, 0, `${stopped.out}${stopped.err}`);
    assert.deepEqual(stopped.body['gestures'].map((g) => g['gesture']), ['worktree-remove', 'branch-d']);
  });

  it('sends the stop of the harness to a done session and to a failed one before the worktree is removed, then waits for it', () => {
    for (const state of ['done', 'failed']) {
      rmSync(traceFile, { force: true });
      clearStopMarker();
      const c = makeWorld({ state });
      setAfterStop([ORCH_AGENT(c)]);
      const r = clean(c, { confirm: true });
      assert.equal(r.code, 0, `${state}: ${r.out}${r.err}`);
      assert.deepEqual(r.body['gestures'], [
        { gesture: 'stop', target: '1234abcd', done: true },
        { gesture: 'worktree-remove', target: c.wt, done: true },
        { gesture: 'branch-d', target: 'feat/t', done: true },
      ], state);
      const calls = trace();
      assert.equal(stopCalls().length, 1, `${state}: the harness was asked to stop, once`);
      const iStop = stopIndex(calls);
      const iRemove = removeIndex(calls);
      assert.ok(iStop >= 0 && iRemove > iStop, `${state}: stop ${iStop}, remove ${iRemove}`);
      assert.deepEqual(calls[iStop]['argv'], ['stop', '1234abcd'], state);
      const rereads = calls.slice(iStop + 1, iRemove).filter((t) => t['tool'] === 'claude' && t['argv'][0] === 'agents');
      assert.ok(rereads.length >= 1, `${state}: the list of the harness is read again after the stop, before anything is removed`);
      assert.equal(calls[iStop]['events'].includes('closed'), false, `${state}: closed is not written before the stop`);
      assert.equal(calls[iRemove]['events'].includes('closed'), true, `${state}: closed is written before the removal`);
      assert.equal(calls[iRemove]['events'].includes('cleaned'), false, state);
      assert.equal(existsSync(c.wt), false, state);
      assert.equal(branchExists(c), false, state);
      assert.deepEqual(eventsOf(), ['orchestrator', 'launched', 'closed', 'cleaned'], state);
    }
  });

  it('removes nothing when the stop of a done or a failed session fails', () => {
    for (const state of ['done', 'failed']) {
      rmSync(traceFile, { force: true });
      clearStopMarker();
      const c = makeWorld({ state });
      setHarnessFlag('stop-exit', 1);
      const before = snapshotWorld(c);
      const r = clean(c, { confirm: true });
      assert.equal(r.code, 1, `${state}: ${r.out}${r.err}`);
      assert.deepEqual(r.body['reasons'], ['stop-failed'], state);
      assert.equal(stopCalls().length, 1, `${state}: the stop was tried`);
      assert.deepEqual(destructiveGit(), [], `${state}: nothing was removed`);
      assert.equal(existsSync(c.wt), true, state);
      assert.equal(journalText(), before.journal, state);
    }
  });

  it('does not stop a stopped session, even when the harness still gives it a pid, and cleans it', () => {
    const c = makeWorld({ state: 'stopped' });
    const r = clean(c, { confirm: true });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.deepEqual(stopCalls(), []);
    assert.deepEqual(r.body['gestures'].map((g) => g['gesture']), ['worktree-remove', 'branch-d']);
    assert.equal(existsSync(c.wt), false);
    assert.deepEqual(eventsOf(), ['orchestrator', 'launched', 'closed', 'cleaned']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean: the guard, reason by reason (a real repository, a real local remote, --forge none)', () => {
  it('lets a green session through: closable, with its gestures and its cost, and writes nothing', () => {
    const c = makeWorld();
    const before = snapshotWorld(c);
    const r = clean(c);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.deepEqual(sorted(Object.keys(r.body)), ['closable', 'confirmed', 'cost', 'gestures', 'notJudged', 'reasons']);
    assert.equal(r.body['closable'], true);
    assert.equal(r.body['confirmed'], false);
    assert.deepEqual(r.body['reasons'], []);
    assert.deepEqual(r.body['notJudged'], ['change-open', 'change-not-merged']);
    assert.deepEqual(r.body['gestures'], [
      { gesture: 'stop', target: '1234abcd', done: false },
      { gesture: 'worktree-remove', target: c.wt, done: false },
      { gesture: 'branch-d', target: 'feat/t', done: false },
    ]);
    assert.deepEqual(sorted(Object.keys(r.body['cost'])), ['costUsd', 'durationMs', 'lowerBound']);
    assert.equal(r.body['cost']['durationMs'], 5000);
    assert.equal(r.body['cost']['lowerBound'], false);
    assert.ok(r.body['cost']['costUsd'] > 0, 'a model of the table has a price');
    assertUntouched(c, before);
    assert.equal(journalText(), before.journal);
  });

  it('asks no verdict and no done plan: the journal has no verdict and the plan is in progress', () => {
    const c = makeWorld();
    assert.equal(journalLines().some((line) => line['event'] === 'verdict'), false);
    assert.match(git(c.repo, ['show', `origin/main:${PLAN_REL}`]), /status: in-progress/);
    assert.equal(clean(c).code, 0);
  });

  it('lets an idle session through, a done one and a stopped one', () => {
    for (const [state, pid] of [['idle', TARGET_PID], ['done', TARGET_PID], ['stopped', null]]) {
      const c = makeWorld({ state, pid });
      const r = clean(c);
      assert.equal(r.code, 0, `${state}: ${r.out}${r.err}`);
      assert.equal(r.body['closable'], true, state);
    }
  });

  it('refuses a session that is working, and a blocked one (a question, a permission), with exactly [session-active]', () => {
    for (const state of ['working', 'blocked']) expectRefused(makeWorld({ state }), ['session-active']);
  });

  it('refuses with exactly [facts-unreadable] a session the harness does not list, and a harness that cannot be listed', () => {
    const c = makeWorld();
    setAgents([ORCH_AGENT(c)]);
    expectRefused(c, ['facts-unreadable']);
    const d = makeWorld();
    setHarnessFlag('agents-fail');
    expectRefused(d, ['facts-unreadable']);
  });

  it('refuses a launch worktree that is the main worktree, with exactly [not-linked-worktree] and no other fact judged', () => {
    const c = makeWorld();
    writeFileSync(join(c.repo, 'dirty.txt'), 'x');
    writeJournal([orchestratorLine(), launchedLine(c, { worktree: c.repo })]);
    setAgents([ORCH_AGENT(c), agentOf(c, { cwd: c.repo })]);
    expectRefused(c, ['not-linked-worktree']);
  });

  it('refuses a launch worktree that is gone from the disk, with exactly [not-linked-worktree]', () => {
    const c = makeWorld();
    rmSync(c.wt, { recursive: true, force: true });
    const r = clean(c);
    assert.equal(r.code, 1, `${r.out}${r.err}`);
    assert.deepEqual(r.body['reasons'], ['not-linked-worktree']);
    assert.deepEqual(r.body['gestures'], []);
    assert.deepEqual(stopCalls(), []);
    assert.deepEqual(destructiveGit(), []);
    assert.equal(branchExists(c), true);
  });

  it('refuses a launch worktree that belongs to another repository than the one of the journal, with exactly [not-linked-worktree]', () => {
    const c = makeWorld();
    const elsewhere = join(c.root, 'elsewhere');
    git(c.root, ['init', '-q', '-b', 'main', elsewhere]);
    writeFileSync(join(elsewhere, 'a.txt'), 'a');
    git(elsewhere, ['add', '-A']);
    git(elsewhere, ['commit', '-q', '-m', 'a']);
    const foreign = join(c.root, 'wt-foreign');
    git(elsewhere, ['worktree', 'add', '-q', '--no-track', '-b', 'feat/f', foreign, 'main']);
    writeJournal([orchestratorLine(), launchedLine(c, { worktree: foreign })]);
    setAgents([ORCH_AGENT(c), agentOf(c, { cwd: foreign })]);
    expectRefused(c, ['not-linked-worktree']);
    assert.equal(existsSync(foreign), true);
  });

  it('refuses a journal line that does not say which repository, with exactly [facts-unreadable]', () => {
    const c = makeWorld();
    const { repo: _repo, ...noRepo } = launchedLine(c);
    writeJournal([orchestratorLine(), noRepo]);
    expectRefused(c, ['facts-unreadable']);
  });

  it('refuses a worktree that another live session has for its folder, or a folder inside it, with exactly [worktree-shared]', () => {
    const c = makeWorld();
    for (const cwd of [c.wt, join(c.wt, 'docs')]) {
      setAgents([ORCH_AGENT(c), agentOf(c), { id: 'c0c0c0c0', cwd, kind: 'background', startedAt: 3, sessionId: SID_X, name: 'OTHER', state: 'idle', pid: 7777 }]);
      expectRefused(c, ['worktree-shared']);
    }
    setAgents([ORCH_AGENT(c), agentOf(c), { id: 'c0c0c0c0', cwd: c.wt, kind: 'interactive', startedAt: 3, sessionId: SID_X, name: 'OTHER', status: 'busy', pid: 7777 }]);
    expectRefused(c, ['worktree-shared']);
  });

  it('takes a done or a failed session that lists the worktree as its folder for a user of it', () => {
    const c = makeWorld();
    for (const state of ['done', 'failed']) {
      setAgents([ORCH_AGENT(c), agentOf(c), { id: 'c0c0c0c0', cwd: join(c.wt, 'docs'), kind: 'background', startedAt: 3, sessionId: SID_X, name: 'OTHER', state, pid: 7777 }]);
      expectRefused(c, ['worktree-shared']);
    }
  });

  it('does not take a stopped session, or a folder that only starts like the worktree, for a user of the worktree', () => {
    const c = makeWorld();
    setAgents([
      ORCH_AGENT(c), agentOf(c),
      { id: 'c0c0c0c0', cwd: c.wt, kind: 'background', startedAt: 3, sessionId: SID_X, name: 'GONE', state: 'stopped' },
      { id: 'c1c1c1c1', cwd: `${c.wt}-sibling`, kind: 'background', startedAt: 4, sessionId: 'c1c1c1c1-0000-4000-8000-0000000000c2', name: 'SIBLING', state: 'idle', pid: 7778 },
    ]);
    const r = clean(c);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
  });

  it('refuses a dirty worktree, an untracked file or a changed one, with exactly [worktree-dirty]', () => {
    const c = makeWorld();
    writeFileSync(join(c.wt, 'scratch.txt'), 'x');
    expectRefused(c, ['worktree-dirty']);
    const d = makeWorld();
    writeFileSync(join(d.wt, 'work.txt'), 'changed\n');
    expectRefused(d, ['worktree-dirty']);
  });

  it('refuses a protected branch (master, the base branch), with exactly [protected-branch]', () => {
    expectRefused(makeWorld({ branch: 'master' }), ['protected-branch']);
    const c = makeWorld({ branch: 'trunk' });
    git(c.repo, ['push', '-q', 'origin', 'main:trunk']);
    expectRefused(c, ['protected-branch'], { args: ['--base', 'trunk'] });
  });

  it('refuses a branch that is not in the base branch of the remote, with exactly [not-integrated]', () => {
    expectRefused(makeWorld({ integrated: false }), ['not-integrated']);
  });

  it('judges the integration on the base branch that it is given: a tip merged into main only is not in develop', () => {
    const c = makeWorld();
    git(c.repo, ['push', '-q', 'origin', `${c.tip}~1:refs/heads/develop`]);
    expectRefused(c, ['not-integrated'], { args: ['--base', 'develop'] });
    git(c.repo, ['push', '-q', 'origin', 'main:refs/heads/develop']);
    assert.equal(clean(c, { args: ['--base', 'develop'] }).code, 0);
  });

  it('refuses a base branch that the remote does not have, as unreadable', () => {
    const c = makeWorld();
    expectRefused(c, ['facts-unreadable'], { args: ['--base', 'nowhere'] });
  });

  it('refuses a launch worktree on a detached head, as unreadable', () => {
    const c = makeWorld();
    git(c.wt, ['checkout', '-q', '--detach']);
    const r = clean(c);
    assert.equal(r.code, 1);
    assert.ok(r.body['reasons'].includes('facts-unreadable'), JSON.stringify(r.body));
    assert.deepEqual(stopCalls(), []);
  });

  it('fetches before it judges: a merge made elsewhere since the last fetch is seen', () => {
    const c = makeWorld({ integrated: false });
    const other = join(c.root, 'other-clone');
    git(c.root, ['clone', '-q', '--branch', 'main', c.bare, other]);
    git(other, ['merge', '-q', '--no-ff', '-m', 'merge elsewhere', `origin/${c.branch}`]);
    git(other, ['push', '-q', 'origin', 'main']);
    assert.equal(spawnSync('git', ['-C', c.repo, 'merge-base', '--is-ancestor', c.tip, 'refs/remotes/origin/main']).status, 1, 'not yet fetched');
    const r = clean(c);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.equal(spawnSync('git', ['-C', c.repo, 'merge-base', '--is-ancestor', c.tip, 'refs/remotes/origin/main']).status, 0, 'fetched by the command');
  });

  it('gives every reason that applies, in order', () => {
    const c = makeWorld({ integrated: false, state: 'blocked' });
    writeFileSync(join(c.wt, 'scratch.txt'), 'x');
    setAgents([ORCH_AGENT(c), agentOf(c, { state: 'blocked' }), { id: 'c0c0c0c0', cwd: c.wt, kind: 'background', startedAt: 3, sessionId: SID_X, name: 'OTHER', state: 'idle', pid: 7777 }]);
    branchAt(c, 'feat/late', '2026-07-01T00:00:00Z');
    const r = clean(c);
    assert.equal(r.code, 1);
    assert.deepEqual(r.body['reasons'], ['session-active', 'worktree-shared', 'worktree-dirty', 'not-integrated', 'other-work-not-integrated']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean: the other work of the session', () => {
  it('refuses a worktree made after the launch whose branch has a commit that is not in the base, with exactly [other-work-not-integrated]', () => {
    const c = makeWorld();
    const stray = strayWorktree(c, 'wt-stray');
    commitIn(stray, 'more.txt');
    expectRefused(c, ['other-work-not-integrated']);
  });

  it('refuses a branch whose tip is after the launch and that is not in the base, on no worktree', () => {
    const c = makeWorld();
    branchAt(c, 'feat/late', '2026-07-01T00:00:00Z');
    expectRefused(c, ['other-work-not-integrated']);
  });

  it('does not count a branch whose tip is before the launch, integrated or not', () => {
    const c = makeWorld();
    branchAt(c, 'feat/early', '2026-05-01T00:00:00Z');
    assert.equal(clean(c).code, 0);
  });

  it('lets a clean worktree made after the launch through when its branch is in the base', () => {
    const c = makeWorld();
    strayWorktree(c, 'wt-stray');
    const r = clean(c);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
  });

  it('refuses a worktree made after the launch that has uncommitted work, even on an integrated branch', () => {
    const c = makeWorld();
    const stray = strayWorktree(c, 'wt-stray');
    writeFileSync(join(stray, 'scratch.txt'), 'x');
    expectRefused(c, ['other-work-not-integrated']);
  });

  it('refuses a worktree made after the launch on a detached head at a commit that is not in the base', () => {
    const c = makeWorld();
    const sha = branchAt(c, 'feat/tmp', '2026-05-01T00:00:00Z');
    git(c.repo, ['branch', '-q', '-D', 'feat/tmp']);
    const stray = join(c.root, 'wt-detached');
    git(c.repo, ['worktree', 'add', '-q', '--detach', stray, sha]);
    expectRefused(c, ['other-work-not-integrated']);
  });

  it('does not count a worktree that was made before the launch', () => {
    const c = makeWorld({ launchTs: new Date(Date.now() + 3600_000).toISOString() });
    const stray = strayWorktree(c, 'wt-old');
    commitIn(stray, 'more.txt');
    const r = clean(c);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
  });

  it('does not look at the main worktree: dirty or not, it is not work of the session', () => {
    const c = makeWorld();
    writeFileSync(join(c.repo, 'scratch.txt'), 'x');
    assert.equal(clean(c).code, 0);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean: the cost', () => {
  it('refuses with exactly [cost-unreadable] when there is no transcript, or none that can be read, and says nothing of the cost', () => {
    const none = makeWorld({ model: null });
    const r = expectRefused(none, ['cost-unreadable']);
    assert.equal(r.body['cost'], null);
    const garbage = makeWorld({ model: null });
    mkdirSync(join(home, '.claude', 'projects', '-x'), { recursive: true });
    writeFileSync(join(home, '.claude', 'projects', '-x', `${SID_T}.jsonl`), 'not json\n\n{"type":"user"}\n');
    expectRefused(garbage, ['cost-unreadable']);
  });

  it('does not read the cost of a session that is refused for another reason', () => {
    const c = makeWorld({ model: null, state: 'working' });
    expectRefused(c, ['session-active']);
  });

  it('does NOT refuse a model that has no price: the cost is a lower bound', () => {
    const c = makeWorld({ model: 'model-without-a-price-9' });
    const r = clean(c);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.deepEqual(r.body['reasons'], []);
    assert.equal(r.body['cost']['lowerBound'], true);
    assert.equal(r.body['cost']['costUsd'], 0);
    assert.equal(r.body['cost']['durationMs'], 5000);
  });

  it('says the lower bound in the text of the cost line', () => {
    const c = makeWorld({ model: 'model-without-a-price-9' });
    const r = clean(c, { json: false });
    assert.equal(r.code, 0);
    assert.ok(shownLines(r).includes('cost: 5 s, $0.0000 (lower bound: no price for model-without-a-price-9)'), r.out);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean: a dry run writes nothing, stops nothing, removes nothing, and fetches', () => {
  it('runs `git fetch origin` in the repository, with or without --confirm', () => {
    for (const confirm of [false, true]) {
      rmSync(traceFile, { force: true });
      const c = makeWorld();
      setAfterStop([ORCH_AGENT(c)]);
      const r = clean(c, { confirm });
      assert.equal(r.code, 0, `${r.out}${r.err}`);
      const fetches = gitCalls().filter((argv) => argv.includes('fetch'));
      assert.ok(fetches.length >= 1, `confirm=${confirm}`);
      for (const argv of fetches) {
        assert.deepEqual(argv.slice(0, 3), ['-C', c.repo, 'fetch']);
        assert.equal(argv[argv.length - 1], 'origin');
      }
      const firstFetch = trace().findIndex((t) => t['tool'] === 'git' && t['argv'].includes('fetch'));
      const firstStop = trace().findIndex((t) => t['tool'] === 'claude' && t['argv'][0] === 'stop');
      assert.ok(firstStop < 0 || firstFetch < firstStop, 'the facts come before the stop');
    }
  });

  it('does not change a thing of the world in a dry run: the journal byte for byte, the registry, the worktree, the branch, the remote', () => {
    const c = makeWorld({ state: 'idle' });
    const journalBefore = journalText();
    const registryBefore = readdirSync(registry).sort();
    const r = clean(c);
    assert.equal(r.code, 0);
    assert.equal(journalText(), journalBefore, 'although the harness says idle and the journal says working');
    assert.deepEqual(readdirSync(registry).sort(), registryBefore);
    assert.deepEqual(stopCalls(), []);
    assert.deepEqual(destructiveGit(), []);
    assert.equal(existsSync(c.wt), true);
    assert.equal(branchExists(c), true);
    assert.deepEqual(gitCalls().filter((argv) => argv.includes('push')), []);
  });

  it('refuses with exactly [facts-unreadable] when the fetch fails, with or without --confirm, and does nothing', () => {
    for (const confirm of [false, true]) {
      const c = makeWorld();
      renameSync(c.bare, `${c.bare}.gone`);
      const before = snapshotWorld(c);
      const r = clean(c, { confirm });
      assert.equal(r.code, 1, `confirm=${confirm}: ${r.out}${r.err}`);
      assert.deepEqual(r.body['reasons'], ['facts-unreadable']);
      assert.deepEqual(stopCalls(), []);
      assert.deepEqual(destructiveGit(), []);
      assert.equal(existsSync(c.wt), true);
      assert.equal(branchExists(c), true);
      assert.equal(journalText(), before.journal);
      rmSync(traceFile, { force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean --forge none, and a local remote', () => {
  it('does not judge change-open and change-not-merged, and says so; it asks no forge', () => {
    const c = makeWorld();
    setForge('glab', JSON.stringify([{ state: 'opened' }]));
    setForge('gh', JSON.stringify([{ state: 'open' }]));
    const r = clean(c, { json: false });
    assert.equal(r.code, 0, r.err);
    assert.ok(shownLines(r).includes('not judged: change-open, change-not-merged (no forge)'), r.out);
    assert.deepEqual(forgeCalls('gh'), []);
    assert.deepEqual(forgeCalls('glab'), []);
  });

  it('refuses a branch that is not in origin/<base> (a squash merge is never recognised), and lets an integrated one through', () => {
    expectRefused(makeWorld({ integrated: false }), ['not-integrated']);
    assert.equal(clean(makeWorld({ integrated: true })).code, 0);
  });

  it('is implied by a local remote when no --forge is given', () => {
    const c = makeWorld({ integrated: false });
    expectRefused(c, ['not-integrated'], { forge: null });
    const d = makeWorld();
    const r = clean(d, { forge: null });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.deepEqual(r.body['notJudged'], ['change-open', 'change-not-merged']);
    assert.deepEqual(forgeCalls('glab'), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean with a forge: the changes of the branch (a fake glab, a fake gh, no network)', () => {
  const glabMr = (over = {}, c) => ({
    state: 'merged', source_branch: 'feat/t', target_branch: 'main', source_project_id: 7, target_project_id: 7,
    merged_at: '2026-06-02T00:00:00.000Z', merge_commit_sha: MERGE_SHA, sha: c.tip, ...over,
  });
  const ghPr = (over = {}, c) => ({
    state: 'closed', merged_at: '2026-06-02T00:00:00Z', merge_commit_sha: MERGE_SHA, head: { sha: c.tip, ref: 'feat/t' }, base: { ref: 'main' }, ...over,
  });
  const lab = () => makeWorld({ remote: 'gitlab', integrated: false });
  const hub = () => makeWorld({ remote: 'github', integrated: false });

  it('lets a branch through when its merge request was merged and its tip is the tip of that request (a squash merge)', () => {
    const c = lab();
    setForge('glab', [glabMr({}, c)]);
    const r = clean(c, { forge: 'glab' });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.deepEqual(r.body['notJudged'], []);
    assert.deepEqual(r.body['reasons'], []);
  });

  it('asks the forge read-only: glab api on the host of the remote, never a method, a field, an input or a merge', () => {
    const c = lab();
    setForge('glab', [glabMr({}, c)]);
    assert.equal(clean(c, { forge: 'glab' }).code, 0);
    const calls = forgeCalls('glab');
    assert.ok(calls.length >= 1);
    for (const argv of calls) {
      assert.equal(argv[0], 'api');
      assert.ok(argv.includes('--hostname'));
      assert.equal(argv[argv.indexOf('--hostname') + 1], 'git.example.com');
      for (const forbidden of ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', 'merge']) assert.equal(argv.includes(forbidden), false, forbidden);
      assert.ok(argv.some((word) => word.startsWith('projects/team%2Ftool/merge_requests?') && word.includes('source_branch=feat%2Ft')), argv.join(' '));
    }
    assert.deepEqual(forgeCalls('gh'), []);
  });

  it('refuses an open merge request, one that was never merged and a branch that has no request', () => {
    const open = lab();
    setForge('glab', [glabMr({ state: 'opened', merged_at: null, merge_commit_sha: null }, open)]);
    expectRefused(open, ['change-open', 'change-not-merged', 'not-integrated'], { forge: 'glab' });
    const none = lab();
    setForge('glab', []);
    expectRefused(none, ['change-not-merged', 'not-integrated'], { forge: 'glab' });
    const closed = lab();
    setForge('glab', [glabMr({ state: 'closed', merged_at: null, merge_commit_sha: null }, closed)]);
    expectRefused(closed, ['change-not-merged', 'not-integrated'], { forge: 'glab' });
  });

  it('counts an open request that does not say its source branch: the forge was asked for this branch, so it is one of its requests', () => {
    const c = lab();
    setForge('glab', [glabMr({ state: 'opened', merged_at: null, merge_commit_sha: null, source_branch: undefined }, c)]);
    expectRefused(c, ['change-open', 'change-not-merged', 'not-integrated'], { forge: 'glab' });
  });

  it('wants a merge commit on the merged request, and refuses a branch whose tip is in the base but that no request merged', () => {
    const c = lab();
    setForge('glab', [glabMr({ merge_commit_sha: null }, c)]);
    expectRefused(c, ['change-not-merged', 'not-integrated'], { forge: 'glab' });
    const d = makeWorld({ remote: 'gitlab', integrated: true });
    setForge('glab', []);
    expectRefused(d, ['change-not-merged'], { forge: 'glab' });
  });

  it('does not take a request merged into another branch, or by a fork, or with another tip, for the integration of this branch', () => {
    const other = lab();
    setForge('glab', [glabMr({ target_branch: 'release' }, other)]);
    expectRefused(other, ['not-integrated'], { forge: 'glab' });
    const fork = lab();
    setForge('glab', [glabMr({ source_project_id: 8 }, fork)]);
    expectRefused(fork, ['change-not-merged', 'not-integrated'], { forge: 'glab' });
    const moved = lab();
    setForge('glab', [glabMr({ sha: OTHER_SHA }, moved)]);
    expectRefused(moved, ['not-integrated'], { forge: 'glab' });
  });

  it('refuses a forge that cannot be read: not JSON, a failing glab, a state outside the table', () => {
    for (const [output, code] of [['not json', 0], ['[]', 1], [JSON.stringify([{ state: 'frozen' }]), 0], ['{}', 0]]) {
      const c = lab();
      setForge('glab', output, code);
      const before = snapshotWorld(c);
      const r = clean(c, { forge: 'glab' });
      assert.equal(r.code, 1, `${output}/${code}`);
      assert.ok(r.body['reasons'].includes('facts-unreadable'), `${output}/${code}: ${JSON.stringify(r.body)}`);
      assertUntouched(c, before);
      rmSync(traceFile, { force: true });
    }
  });

  it('asks gh for a github remote: a merged pull request lets the branch through, an open one, a closed one and none refuse it', () => {
    const merged = hub();
    setForge('gh', [ghPr({}, merged)]);
    const r = clean(merged, { forge: 'gh' });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    for (const argv of forgeCalls('gh')) {
      assert.equal(argv[0], 'api');
      for (const forbidden of ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', 'merge']) assert.equal(argv.includes(forbidden), false, forbidden);
      assert.ok(argv.some((word) => word.startsWith('repos/o/r/pulls?')), argv.join(' '));
    }
    assert.deepEqual(forgeCalls('glab'), []);
    const open = hub();
    setForge('gh', [{ state: 'open', merged_at: null, head: { sha: open.tip, ref: 'feat/t' }, base: { ref: 'main' } }]);
    expectRefused(open, ['change-open', 'change-not-merged', 'not-integrated'], { forge: 'gh' });
    const closed = hub();
    setForge('gh', [ghPr({ merged_at: null, merge_commit_sha: null }, closed)]);
    expectRefused(closed, ['change-not-merged', 'not-integrated'], { forge: 'gh' });
    const none = hub();
    setForge('gh', []);
    expectRefused(none, ['change-not-merged', 'not-integrated'], { forge: 'gh' });
  });

  it('deduces the forge from the remote when --forge is not given', () => {
    const c = lab();
    setForge('glab', [glabMr({}, c)]);
    const r = clean(c, { forge: null });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.ok(forgeCalls('glab').length >= 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean --confirm: stop, read the list again, close, clean', () => {
  it('does the gestures in order, with the effects of git itself, and leaves the remote alone', () => {
    const c = makeWorld();
    setAfterStop([ORCH_AGENT(c)]);
    const remoteBefore = remoteBranchSha(c);
    const mainBefore = git(c.repo, ['rev-parse', 'refs/heads/main']);
    const r = clean(c, { confirm: true });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.equal(r.body['closable'], true);
    assert.equal(r.body['confirmed'], true);
    assert.deepEqual(r.body['reasons'], []);
    assert.deepEqual(r.body['gestures'], [
      { gesture: 'stop', target: '1234abcd', done: true },
      { gesture: 'worktree-remove', target: c.wt, done: true },
      { gesture: 'branch-d', target: 'feat/t', done: true },
    ]);
    // the effects
    assert.equal(existsSync(c.wt), false, 'the worktree is removed');
    assert.equal(branchExists(c), false, 'the local branch is deleted');
    assert.deepEqual(worktreePaths(c), [c.repo]);
    assert.equal(remoteBranchSha(c), remoteBefore, 'the remote branch is intact');
    assert.equal(git(c.repo, ['rev-parse', 'refs/heads/main']), mainBefore, 'main is where it was');
    // the calls
    const calls = trace();
    const at = (predicate) => calls.findIndex(predicate);
    const iStop = at((t) => t['tool'] === 'claude' && t['argv'][0] === 'stop');
    const iRemove = at((t) => t['tool'] === 'git' && t['argv'].includes('worktree') && t['argv'].includes('remove'));
    const iBranch = at((t) => t['tool'] === 'git' && t['argv'].includes('branch') && t['argv'].includes('-d'));
    assert.ok(iStop >= 0 && iRemove > iStop && iBranch > iRemove, `stop ${iStop}, remove ${iRemove}, branch ${iBranch}`);
    const rereads = calls.slice(iStop + 1, iRemove).filter((t) => t['tool'] === 'claude' && t['argv'][0] === 'agents');
    assert.ok(rereads.length >= 1, 'the list of the harness is read again after the stop, before anything is removed');
    assert.deepEqual(calls[iStop]['argv'], ['stop', '1234abcd']);
    assert.deepEqual(calls[iRemove]['argv'], ['-C', c.repo, 'worktree', 'remove', c.wt], 'no --force');
    assert.deepEqual(calls[iBranch]['argv'], ['-C', c.repo, 'branch', '-d', '--', 'feat/t'], 'never -D, the name after --');
    assert.deepEqual(destructiveGit().length, 2, 'two gestures, no more');
    assert.deepEqual(gitCalls().filter((argv) => argv.includes('push') || argv.includes('--force') || argv.includes('-f') || argv.includes('-D')), []);
    // the journal, at the moment of each gesture
    assert.equal(calls[iStop]['events'].includes('closed'), false, 'closed is not written before the stop');
    assert.equal(calls[iRemove]['events'].includes('closed'), true, 'closed is written before the worktree is removed');
    assert.equal(calls[iRemove]['events'].includes('cleaned'), false);
    assert.equal(calls[iBranch]['events'].includes('closed'), true);
    assert.equal(calls[iBranch]['events'].includes('cleaned'), false);
  });

  it('writes a closed line, then a cleaned line with the worktree, the branch and the cost', () => {
    const c = makeWorld();
    setAfterStop([ORCH_AGENT(c)]);
    assert.equal(clean(c, { confirm: true }).code, 0);
    assert.deepEqual(eventsOf(), ['orchestrator', 'launched', 'closed', 'cleaned']);
    assert.deepEqual(withoutTs(lastLine('closed')), { schema: 1, event: 'closed', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, state: 'closed' });
    const cleaned = withoutTs(lastLine('cleaned'));
    assert.deepEqual(sorted(Object.keys(cleaned)), sorted(['schema', 'event', 'name', 'ref', 'sessionId', 'worktree', 'branch', 'cost', 'partial']));
    assert.deepEqual({ ...cleaned, cost: undefined }, {
      schema: 1, event: 'cleaned', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, worktree: c.wt, branch: 'feat/t', cost: undefined, partial: false,
    });
    assert.equal(cleaned['cost']['durationMs'], 5000);
    assert.equal(cleaned['cost']['lowerBound'], false);
    assert.ok(cleaned['cost']['costUsd'] > 0);
  });

  it('writes only what the registry knows: no other file is created, the entries of the hooks are not touched', () => {
    const c = makeWorld();
    setAfterStop([ORCH_AGENT(c)]);
    writeFileSync(join(registry, `${SID_T}.json`), JSON.stringify({ sessionId: SID_T, status: 'open', cwd: c.wt, artifacts: [] }));
    const entry = readFileSync(join(registry, `${SID_T}.json`), 'utf8');
    assert.equal(clean(c, { confirm: true }).code, 0);
    assert.deepEqual(readdirSync(registry).sort(), [`${SID_T}.json`, 'journal.jsonl']);
    assert.equal(readFileSync(join(registry, `${SID_T}.json`), 'utf8'), entry);
  });

  it('waits for a session that leaves the list late: it reads the list again until the session is gone', () => {
    const c = makeWorld();
    setAfterStop([ORCH_AGENT(c)]);
    setHarnessFlag('stop-lag', 2);
    const r = clean(c, { confirm: true, env: { MAGCC_SESSIONS_TEST_STOP_WAIT_MS: '5000' } });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    const calls = trace();
    const iStop = calls.findIndex((t) => t['tool'] === 'claude' && t['argv'][0] === 'stop');
    const reads = calls.slice(iStop + 1).filter((t) => t['tool'] === 'claude' && t['argv'][0] === 'agents').length;
    assert.ok(reads >= 3, `read ${reads} times after the stop`);
    assert.equal(existsSync(c.wt), false);
  });

  it('accepts a session that is stopped or done, in the list, as gone', () => {
    for (const state of ['stopped', 'done']) {
      clearStopMarker();
      const c = makeWorld();
      setAfterStop([ORCH_AGENT(c), { id: '1234abcd', cwd: c.wt, kind: 'background', startedAt: 2, sessionId: SID_T, name: 'PLAN-T', state }]);
      const r = clean(c, { confirm: true });
      assert.equal(r.code, 0, `${state}: ${r.out}${r.err}`);
      assert.equal(existsSync(c.wt), false, state);
      rmSync(traceFile, { force: true });
    }
  });

  it('does not stop a session that has no process (stopped), and cleans it all the same', () => {
    const c = makeWorld({ state: 'stopped', pid: null });
    const r = clean(c, { confirm: true });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.deepEqual(stopCalls(), []);
    assert.deepEqual(r.body['gestures'].map((g) => g['gesture']), ['worktree-remove', 'branch-d']);
    assert.equal(existsSync(c.wt), false);
    assert.equal(branchExists(c), false);
    assert.deepEqual(eventsOf(), ['orchestrator', 'launched', 'closed', 'cleaned']);
  });

  it('cleans a session that the harness lists as done, whose process is not held by the command', () => {
    const c = makeWorld({ state: 'done' });
    const r = clean(c, { confirm: true });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.equal(existsSync(c.wt), false);
  });

  it('leaves the other worktrees and branches, the main worktree and the remote branches of the repository alone', () => {
    const c = makeWorld();
    const stray = strayWorktree(c, 'wt-stray');
    git(stray, ['push', '-q', 'origin', 'feat/wt-stray']);
    branchAt(c, 'feat/old', '2026-05-01T00:00:00Z');
    setAfterStop([ORCH_AGENT(c)]);
    const r = clean(c, { confirm: true });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.deepEqual(worktreePaths(c).sort(), [c.repo, stray].sort());
    assert.equal(branchExists(c, 'feat/wt-stray'), true);
    assert.equal(branchExists(c, 'feat/old'), true);
    assert.equal(branchExists(c, 'main'), true);
    assert.notEqual(remoteBranchSha(c, 'feat/wt-stray'), '');
  });

  it('refuses without a trace when the guard is not green, even with --confirm: no stop, no closed line', () => {
    const c = makeWorld();
    writeFileSync(join(c.wt, 'scratch.txt'), 'x');
    const before = snapshotWorld(c);
    const r = clean(c, { confirm: true });
    assert.equal(r.code, 1);
    assert.deepEqual(r.body['reasons'], ['worktree-dirty']);
    assertUntouched(c, before);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean --confirm: a session that does not stop', () => {
  const failed = (c, r, before) => {
    assert.equal(r.code, 1, `${r.out}${r.err}`);
    assert.deepEqual(r.body['reasons'], ['stop-failed']);
    assert.equal(r.body['closable'], false);
    assert.equal(r.body['gestures'].some((g) => g['done'] === true), false, 'no gesture is done');
    assert.equal(existsSync(c.wt), true, 'the worktree is intact');
    assert.equal(branchExists(c), true, 'the branch is intact');
    assert.deepEqual(destructiveGit(), [], 'nothing was removed');
    assert.equal(remoteBranchSha(c), before.remote);
    assert.deepEqual(eventsOf(), ['orchestrator', 'launched'], 'no closed line, no cleaned line');
  };

  it('answers stop-failed when the session is still in the list after the delay, and removes nothing, writes nothing', () => {
    const c = makeWorld();
    const before = snapshotWorld(c);
    const r = clean(c, { confirm: true });
    failed(c, r, before);
    assert.equal(stopCalls().length, 1, 'it was asked to stop');
    assert.ok(r.ms >= 500, `it waited for the delay (${r.ms} ms)`);
    const calls = trace();
    const iStop = calls.findIndex((t) => t['tool'] === 'claude' && t['argv'][0] === 'stop');
    const reads = calls.slice(iStop + 1).filter((t) => t['tool'] === 'claude' && t['argv'][0] === 'agents').length;
    assert.ok(reads >= 2, `it read the list again, more than once (${reads})`);
  });

  it('answers stop-failed when the stop command fails', () => {
    const c = makeWorld();
    setHarnessFlag('stop-exit', 1);
    const before = snapshotWorld(c);
    failed(c, clean(c, { confirm: true }), before);
  });

  it('answers stop-failed when the list cannot be read after the stop: an end that cannot be seen is not an end', () => {
    const c = makeWorld();
    setHarnessFlag('agents-fail-after-stop');
    const before = snapshotWorld(c);
    failed(c, clean(c, { confirm: true }), before);
  });

  it('says so in the text: refused, stop-failed, the gestures still to do, and nothing done', () => {
    const c = makeWorld();
    setHarnessFlag('stop-exit', 1);
    const r = clean(c, { confirm: true, json: false });
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    const lines = shownLines(r);
    assert.equal(lines[0], 'close-and-clean PLAN-T: refused');
    assert.equal(lines[1], 'reasons: stop-failed');
    assert.equal(lines.some((line) => line.startsWith('done:')), false);
    assert.ok(lines.length <= 8);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean --confirm: a cleaning that stops half way', () => {
  /** The branch was merged on the remote by someone else, and the local main is behind: git refuses `branch -d`. */
  function behindWorld() {
    const c = makeWorld({ integrated: false });
    const other = join(c.root, 'other-clone');
    git(c.root, ['clone', '-q', '--branch', 'main', c.bare, other]);
    git(other, ['merge', '-q', '--no-ff', '-m', 'merge elsewhere', `origin/${c.branch}`]);
    git(other, ['push', '-q', 'origin', 'main']);
    setAfterStop([ORCH_AGENT(c)]);
    return c;
  }

  it('answers partial-cleanup, exit 1, when git refuses to delete the branch: the worktree is gone, the branch stays', () => {
    const c = behindWorld();
    const dry = clean(c);
    assert.equal(dry.code, 0, `the guard is green: ${dry.out}${dry.err}`);
    const r = clean(c, { confirm: true });
    assert.equal(r.code, 1, `${r.out}${r.err}`);
    assert.equal(r.body['closable'], false);
    assert.equal(r.body['confirmed'], true);
    assert.deepEqual(r.body['reasons'], ['partial-cleanup']);
    assert.deepEqual(r.body['gestures'], [
      { gesture: 'stop', target: '1234abcd', done: true },
      { gesture: 'worktree-remove', target: c.wt, done: true },
      { gesture: 'branch-d', target: 'feat/t', done: false },
    ]);
    assert.equal(existsSync(c.wt), false);
    assert.equal(branchExists(c), true, 'never -D');
    assert.equal(remoteBranchSha(c), c.tip);
    const attempts = gitCalls().filter((argv) => argv.includes('branch') && (argv.includes('-d') || argv.includes('-D')));
    assert.deepEqual(attempts, [['-C', c.repo, 'branch', '-d', '--', 'feat/t']]);
    assert.deepEqual(eventsOf(), ['orchestrator', 'launched', 'closed', 'cleaned']);
    const cleaned = withoutTs(lastLine('cleaned'));
    assert.equal(cleaned['partial'], true);
    assert.equal(cleaned['worktree'], c.wt);
    assert.equal('branch' in cleaned, false, 'the branch was not deleted');
  });

  it('says it in the text, on stderr, in at most 8 lines, with the way out', () => {
    const c = behindWorld();
    const r = clean(c, { confirm: true, json: false });
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    const lines = shownLines(r);
    assert.ok(lines.length <= 8, r.err);
    assert.equal(lines[0], 'close-and-clean PLAN-T: partial');
    assert.equal(lines[1], 'reasons: partial-cleanup');
    assert.ok(lines.includes('done: stop 1234abcd'), r.err);
    assert.ok(lines.includes(`done: worktree-remove ${c.wt}`), r.err);
    assert.ok(lines.includes('remaining: branch-d feat/t'), r.err);
    const advice = lines.find((line) => line.startsWith('partial-cleanup: '));
    assert.ok(advice && advice.includes('branch -d'), r.err);
  });

  it('stops at a worktree that cannot be removed (locked): the branch is not tried, nothing is forced', () => {
    const c = makeWorld();
    setAfterStop([ORCH_AGENT(c)]);
    git(c.repo, ['worktree', 'lock', c.wt]);
    const r = clean(c, { confirm: true });
    assert.equal(r.code, 1, `${r.out}${r.err}`);
    assert.deepEqual(r.body['reasons'], ['partial-cleanup']);
    assert.deepEqual(r.body['gestures'].map((g) => g['done']), [true, false, false]);
    assert.equal(existsSync(c.wt), true);
    assert.equal(branchExists(c), true);
    assert.deepEqual(gitCalls().filter((argv) => argv.includes('branch') && argv.includes('-d')), [], 'no branch -d once the worktree stays');
    const removals = gitCalls().filter((argv) => argv.includes('remove'));
    assert.deepEqual(removals, [['-C', c.repo, 'worktree', 'remove', c.wt]]);
    const cleaned = withoutTs(lastLine('cleaned'));
    assert.equal(cleaned['partial'], true);
    assert.equal('worktree' in cleaned, false);
    assert.equal('branch' in cleaned, false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close-and-clean: what it prints', () => {
  it('prints, for a closable session, the plan of the gestures and how to go on, on stdout, in at most 8 lines', () => {
    const c = makeWorld();
    const r = clean(c, { json: false });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    const lines = shownLines(r);
    assert.deepEqual(lines.map((line) => (/^cost: 5 s, \$0\.\d{4}$/.test(line) ? 'cost' : line)), [
      'close-and-clean PLAN-T: closable',
      'not judged: change-open, change-not-merged (no forge)',
      'cost',
      'planned: stop 1234abcd',
      `planned: worktree-remove ${c.wt}`,
      'planned: branch-d feat/t',
      'to proceed: close-and-clean PLAN-T --confirm',
    ]);
    assert.ok(lines.length <= 8);
  });

  it('prints, once done, the gestures as done, on stdout', () => {
    const c = makeWorld();
    setAfterStop([ORCH_AGENT(c)]);
    const r = clean(c, { confirm: true, json: false });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    const lines = shownLines(r);
    assert.deepEqual(lines.map((line) => (/^cost: 5 s, \$0\.\d{4}$/.test(line) ? 'cost' : line)), [
      'close-and-clean PLAN-T: done',
      'not judged: change-open, change-not-merged (no forge)',
      'cost',
      'done: stop 1234abcd',
      `done: worktree-remove ${c.wt}`,
      'done: branch-d feat/t',
    ]);
    assert.ok(lines.length <= 8);
  });

  it('prints, for a refusal, the header, the reasons and the advice for the first one, on stderr and nothing on stdout', () => {
    const c = makeWorld();
    writeFileSync(join(c.wt, 'scratch.txt'), 'x');
    const r = clean(c, { json: false });
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    const lines = shownLines(r);
    assert.equal(lines[0], 'close-and-clean PLAN-T: refused');
    assert.equal(lines[1], 'reasons: worktree-dirty');
    assert.ok(lines.some((line) => line.startsWith('worktree-dirty: ') && line.length > 'worktree-dirty: '.length), r.err);
    assert.equal(lines.some((line) => line.startsWith('planned:') || line.startsWith('done:')), false);
    assert.ok(lines.length <= 8);
  });

  it('prints every reason of a refusal on one line, in order, and stays within 8 lines', () => {
    const c = makeWorld({ integrated: false, state: 'blocked' });
    writeFileSync(join(c.wt, 'scratch.txt'), 'x');
    branchAt(c, 'feat/late', '2026-07-01T00:00:00Z');
    const r = clean(c, { json: false });
    assert.equal(r.code, 1);
    const lines = shownLines(r);
    assert.equal(lines[1], 'reasons: session-active, worktree-dirty, not-integrated, other-work-not-integrated');
    assert.ok(lines.length <= 8, r.err);
  });

  it('prints a plain "not found" for a name that is nowhere', () => {
    const c = makeWorld();
    const r = clean(c, { name: 'NOBODY', json: false });
    assert.equal(r.code, 1);
    const lines = shownLines(r);
    assert.equal(lines[0], 'close-and-clean NOBODY: refused');
    assert.equal(lines[1], 'reasons: session-not-found');
  });

  it('keeps a control character of a name out of what it prints', () => {
    const c = makeWorld();
    const r = clean(c, { name: 'BAD\u001b[31mNAME', json: false });
    assert.equal(r.code, 1);
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f]/.test(r.err + r.out), false);
  });

  it('writes the JSON with two spaces and a final line break, even for a refusal', () => {
    const c = makeWorld({ state: 'working' });
    const r = clean(c);
    assert.equal(r.code, 1);
    assert.equal(r.out, `${JSON.stringify(r.body, null, 2)}\n`);
    assert.equal(r.err, '');
  });
});
