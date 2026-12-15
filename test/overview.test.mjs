// Tests of the overview of the orchestrator: scripts/overview.mjs and its pure core scripts/lib/overview-core.mjs.
//
//   node scripts/overview.mjs [--json] [--threshold <tokens>] [--base <branch>]
//
// One page for the orchestrator to read before it acts, and the check of the context of its own conversation:
//   the address of the orchestrator and the size of its context (with `handover due` above the threshold),
//   the sessions (the registry joined with the list of the harness), the linked worktrees of the repository,
//   the plans of `docs/plans` on `origin/<base>`, and the sessions to close.
// It only reads: the registry, the list of the harness, git (no fetch), the transcript. It writes nothing.
//
// Where it reads
//   the repository     the git repository of the working folder (a linked worktree is as good as the main one)
//   the registry       MAGCC_SESSIONS_DIR, else ~/.magcc/sessions: the journal gives the address of the orchestrator, the
//                      sessions and their verdicts
//   the harness        the list of sessions, through MAGCC_SESSIONS_HARNESS_BIN (the adapter of the repository)
//   the transcript     <home>/.claude/projects/<folder>/<sessionId>.jsonl of the orchestrator (see transcript.test.mjs)
// Options: --threshold is a whole number of tokens >= 0 (200000 by default; "above" is strict), --base is the branch the plans
// are read on (`main` by default). Exit codes: 0, 2 for a usage error (`overview: <message>` on stderr, nothing on stdout).
// Problems (a bad line of the journal, a list of the harness that cannot be read, a plan outside the vocabularies, no repository,
// no `origin/<base>`) are `warning: ...` lines on stderr: they never change the exit code and never stop the page.
//
// What is listed
//   sessions    the sessions of the snapshot of the registry (the orchestrator itself left out), in the order of the
//               snapshot: the recorded sessions in the order of their first line of the journal, then the live sessions
//               that the registry does not know (`unmanaged`)
//   worktrees   the LINKED worktrees of the repository (the main one is not listed), sorted by path; `dirty` = something
//               to commit (an untracked file counts); `ahead` = the commits of its HEAD that are not in origin/<base>
//               (null when origin/<base> does not exist); `branch` is null for a detached HEAD
//   plans       the `plan-*.md` files (the human views, not the `.agent.md` ones) that sit directly in docs/plans on
//               origin/<base>, sorted by id (the file name without `.md`): the status of the front matter and the number of
//               phases `todo`, `in progress` and `done` of the summary table; what the working folder holds is not read
//   toClose     the sessions that are not closed whose LAST verdict in the journal is `closable`, in the order of `sessions`
//
// --json (two-space indent, a final line break), fixed here:
//   { schema: 1, generatedAt: <ISO>, base,
//     orchestrator: null | { name, ref, sessionId },
//     context: { tokens: number | null, threshold, handoverDue },
//     sessions: [ { name, ref, sessionId, state, plan: string | null, unmanaged } ],
//     worktrees: [ { path, branch: string | null, dirty, ahead: number | null } ],
//     plans: [ { id, status: string | null, phases: { todo, inProgress, done } } ],
//     toClose: [ { name, sessionId } ] }
//
// Text (renderOverview(report) is the text, without a final line break; the command adds one):
//   Orchestrator: ORCH-MAIN (0f0f0f0f)                          or  Orchestrator: address not set   (a missing ref shows as ?)
//   Context: 250k (threshold 200k) - handover due               or  Context: 150k (threshold 200k)  or  Context: unknown (threshold 200k)
//   Sessions:                                                   one line per session, two spaces, then as `status` shows it:
//     working  a1a1a1a1  PLAN-A [unmanaged - never closable] - plan-a.agent.md
//                                                               <state padded to 8> <ref or - padded to 9> <name>, a space between the
//                                                               three; the bracket only for an unmanaged session, and
//                                                               ` - <file name of the plan>` only with a plan
//   Worktrees:                                                  two spaces, <branch or (detached)>, two spaces, <path>, two spaces,
//     feat/a  /path/wt-a  dirty  ahead 2                        clean|dirty, two spaces, `ahead <n>` (`ahead ?` for null)
//   Plans (origin/main):                                        two spaces, <id>, two spaces, <status or ?>, two spaces,
//     plan-a  in-progress  1/3 phases done                      <done>/<todo + in progress + done> phases done
//   To close:
//     PLAN-B
//   an empty section shows `  (none)`. A control character in a value is shown as `?` (a name cannot break the page).
//   The context is written in k: the tokens over 1000, at most 3 decimals, no trailing zero, a dot, no grouping: 250k, 200.001k.
//
// Core, exports judged here: formatK(tokens), handoverDue(tokens, threshold), parsePlan(text, id), renderOverview(report).
//   parsePlan(plan text, id) -> { plan: { id, status, phases: { todo, inProgress, done } }, warnings }
//     status     the `status:` of the front matter when it is draft | ready | in-progress | done; otherwise null, and a
//                `warning: plan <id>: status "<value>" is not in the table, ignored` when a value is there
//     phases     the rows of the first table whose header has a `Status` cell (any case, any column): the cell is
//                `todo`, `in progress` or `done`; any other value is not counted, with
//                `warning: plan <id>: phase status "<value>" is not in the table, ignored`; no table: all zero
//
// The command is spawned. Nothing real is run: the harness is a fake binary, the repositories are real git repositories in
// throw-away folders whose remote is a local bare repository, the home folder and the registry are throw-away too.
//
// Replay: MAGCC_JUDGE_LIB=<folder> points the core at another `scripts/lib` folder, MAGCC_JUDGE_OVERVIEW=<file> the command
// (a throw-away reference, for instance).

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIB = process.env['MAGCC_JUDGE_LIB']
  ? pathToFileURL(`${resolve(process.env['MAGCC_JUDGE_LIB'])}/`)
  : new URL('../scripts/lib/', import.meta.url);
const core = await import(new URL('overview-core.mjs', LIB));
const SCRIPT = process.env['MAGCC_JUDGE_OVERVIEW'] ?? fileURLToPath(new URL('../scripts/overview.mjs', import.meta.url));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SID_ORCH = '0f0f0f0f-0000-4000-8000-0000000000b2';
const SID_A = 'a1a1a1a1-0000-4000-8000-0000000000a1';
const SID_B = 'b2b2b2b2-0000-4000-8000-0000000000b3';
const SID_STRAY = 'c3c3c3c3-0000-4000-8000-0000000000c4';
const BASE_DATE = '2026-01-01T00:00:00Z';

// ---------------------------------------------------------------------------------------------
describe('formatK and handoverDue', () => {
  it('writes the tokens in k with at most three decimals, no trailing zero, no grouping', () => {
    const cases = [[0, '0k'], [999, '0.999k'], [1000, '1k'], [150_000, '150k'], [200_000, '200k'], [200_001, '200.001k'], [200_500, '200.5k'], [250_000, '250k'], [1_234_567, '1234.567k']];
    for (const [tokens, text] of cases) assert.equal(core.formatK(tokens), text, String(tokens));
  });
  it('is due strictly above the threshold, and never without a context', () => {
    assert.equal(core.handoverDue(200_000, 200_000), false);
    assert.equal(core.handoverDue(200_001, 200_000), true);
    assert.equal(core.handoverDue(0, 0), false);
    assert.equal(core.handoverDue(1, 0), true);
    assert.equal(core.handoverDue(null, 0), false);
    assert.equal(core.handoverDue(null, 200_000), false);
  });
});

// ---------------------------------------------------------------------------------------------
const planText = (status, rows, { header = '| # | Phase | Agent (tier) | Parallel | Status | Date |', separator = '|---|---|---|---|---|---|', cells = (row, i) => `| ${i + 1} | Phase ${i + 1} | engineer (standard) | - | ${row} | - |` } = {}) => [
  '---', ...(status === undefined ? [] : [`status: ${status}`]), 'created: 2026-12-01', '---', '', '# Plan', '', '## Summary table', header, separator,
  ...rows.map(cells), '', '## Risks', '',
].join('\n');

describe('parsePlan', () => {
  it('reads the status of the front matter and counts the phases of the summary table', () => {
    const { plan, warnings } = core.parsePlan(planText('in-progress', ['done', 'in progress', 'todo', 'todo']), 'plan-a');
    assert.deepEqual(warnings, []);
    assert.deepEqual(plan, { id: 'plan-a', status: 'in-progress', phases: { todo: 2, inProgress: 1, done: 1 } });
  });
  it('knows the four statuses of a plan', () => {
    for (const status of ['draft', 'ready', 'in-progress', 'done']) {
      assert.equal(core.parsePlan(planText(status, []), 'p').plan['status'], status);
    }
  });
  it('reads a status that is followed by a comment or wrapped in quotes, and takes a `#` that is not preceded by a space for part of the value', () => {
    const text = (line) => `---\n${line}\ncreated: 2026-12-01\n---\n`;
    for (const line of ['status: in-progress # the current state', 'status: "in-progress"  #  quoted', "status: 'in-progress'", 'status:   in-progress   ']) {
      const { plan, warnings } = core.parsePlan(text(line), 'p');
      assert.deepEqual([plan['status'], warnings], ['in-progress', []], line);
    }
    const glued = core.parsePlan(text('status: in-progress#no'), 'p');
    assert.equal(glued.plan['status'], null);
    assert.deepEqual(glued.warnings, ['warning: plan p: status "in-progress#no" is not in the table, ignored']);
  });
  it('drops a status outside the table with a warning, and says nothing for a plan that has none', () => {
    const odd = core.parsePlan(planText('blocked', ['done']), 'plan-b');
    assert.equal(odd.plan['status'], null);
    assert.deepEqual(odd.warnings, ['warning: plan plan-b: status "blocked" is not in the table, ignored']);
    assert.deepEqual(odd.plan['phases'], { todo: 0, inProgress: 0, done: 1 });
    const none = core.parsePlan(planText(undefined, ['done']), 'plan-c');
    assert.equal(none.plan['status'], null);
    assert.deepEqual(none.warnings, []);
    const noFront = core.parsePlan('# Just a title\n', 'plan-d');
    assert.deepEqual(noFront, { plan: { id: 'plan-d', status: null, phases: { todo: 0, inProgress: 0, done: 0 } }, warnings: [] });
  });
  it('does not count a phase whose status is outside the table, and warns for each', () => {
    const { plan, warnings } = core.parsePlan(planText('ready', ['done', 'blocked', 'todo', 'finished']), 'plan-e');
    assert.deepEqual(plan['phases'], { todo: 1, inProgress: 0, done: 1 });
    assert.deepEqual(warnings, [
      'warning: plan plan-e: phase status "blocked" is not in the table, ignored',
      'warning: plan plan-e: phase status "finished" is not in the table, ignored',
    ]);
  });
  it('finds the status column by its header, in any case and at any place', () => {
    const text = planText('ready', ['todo', 'done', 'done'], {
      header: '| # | STATUS | Phase |', separator: '|:-:|:--|---|', cells: (row, i) => `| ${i + 1} | ${row} | Phase ${i + 1} |`,
    });
    assert.deepEqual(core.parsePlan(text, 'p').plan['phases'], { todo: 1, inProgress: 0, done: 2 });
  });
  it('is all zero for a plan whose table has no Status column or that has no table', () => {
    const noColumn = planText('ready', ['done'], { header: '| # | Phase |', separator: '|---|---|', cells: (row, i) => `| ${i + 1} | ${row} |` });
    assert.deepEqual(core.parsePlan(noColumn, 'p').plan['phases'], { todo: 0, inProgress: 0, done: 0 });
    assert.deepEqual(core.parsePlan('---\nstatus: ready\n---\ntext only\n', 'p').plan['phases'], { todo: 0, inProgress: 0, done: 0 });
  });
  it('does not take a block of lines that start with a bar for a table when its second line is not a separator: it goes on to the next one', () => {
    const fake = ['| Status | Note |', '| done | not a separator |', '| done | one more |'].join('\n');
    const real = ['| # | Status |', '|---|:-:|', '| 1 | todo |'].join('\n');
    assert.deepEqual(core.parsePlan(`---\nstatus: ready\n---\n${fake}\n\ntext\n\n${real}\n`, 'p').plan['phases'], { todo: 1, inProgress: 0, done: 0 });
    assert.deepEqual(core.parsePlan(`---\nstatus: ready\n---\n${fake}\n`, 'p').plan['phases'], { todo: 0, inProgress: 0, done: 0 });
  });
  it('stops counting at the end of the table', () => {
    const text = `${planText('ready', ['done', 'todo'])}\n| 9 | stray | x | - | done | - |\n`;
    assert.deepEqual(core.parsePlan(text, 'p').plan['phases'], { todo: 1, inProgress: 0, done: 1 });
  });
});

// ---------------------------------------------------------------------------------------------
const FULL = {
  schema: 1, generatedAt: '2026-12-14T10:00:00.000Z', base: 'main',
  orchestrator: { name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_ORCH },
  context: { tokens: 250_000, threshold: 200_000, handoverDue: true },
  sessions: [
    { name: 'PLAN-A', ref: 'a1a1a1a1', sessionId: SID_A, state: 'working', plan: '/work/wt-a/docs/plans/plan-a.agent.md', unmanaged: false },
    { name: 'STRAY', ref: 'c3c3c3c3', sessionId: SID_STRAY, state: 'idle', plan: null, unmanaged: true },
    { name: 'NOREF', ref: null, sessionId: null, state: 'unknown', plan: null, unmanaged: false },
  ],
  worktrees: [
    { path: '/work/wt-a', branch: 'feat/a', dirty: true, ahead: 2 },
    { path: '/work/wt-b', branch: null, dirty: false, ahead: null },
  ],
  plans: [
    { id: 'plan-a', status: 'in-progress', phases: { todo: 1, inProgress: 1, done: 1 } },
    { id: 'plan-z', status: null, phases: { todo: 0, inProgress: 0, done: 0 } },
  ],
  toClose: [{ name: 'PLAN-B', sessionId: SID_B }],
};

describe('buildReport: the sessions of the page', () => {
  const NOW = new Date('2026-12-14T10:00:00.000Z');
  const LAUNCHED = '2026-12-10T09:00:00.000Z';
  const session = (name, ref, sessionId, extra = {}) => ({
    name, ref, sessionId, state: 'working', plan: null, unmanaged: false, launchedAt: LAUNCHED, ...extra,
  });
  const report = (orchestrator, sessions) => core.buildReport({
    now: NOW, base: 'main', threshold: 200_000, entries: [], snap: { orchestrator, sessions }, contextTokens: null, worktrees: [], plans: [],
  });
  const names = (built) => built['sessions'].map((item) => item['name']);

  it('leaves out a recorded session that was never launched (an older address of the orchestrator), and keeps a launched one and an unmanaged one', () => {
    const built = report(null, [
      session('OLD-ADDRESS', 'dddddddd', SID_STRAY, { launchedAt: null }),
      session('PLAN-A', 'a1a1a1a1', SID_A),
      session('STRAY', 'c3c3c3c3', 'c3c3c3c3-0000-4000-8000-0000000000c9', { launchedAt: null, unmanaged: true }),
    ]);
    assert.deepEqual(names(built), ['PLAN-A', 'STRAY']);
  });
  it('leaves out the orchestrator by its session id when the address has one, and by its ref when it has none', () => {
    const bySessionId = report({ name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_ORCH }, [
      session('ORCH-MAIN', '0f0f0f0f', SID_ORCH),
      session('PLAN-A', '0f0f0f0f', SID_A),
    ]);
    assert.deepEqual(names(bySessionId), ['PLAN-A'], 'the ref alone does not make an orchestrator when the address has a session id');
    const byRef = report({ name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: null }, [
      session('ORCH-MAIN', '0f0f0f0f', null),
      session('PLAN-A', 'a1a1a1a1', SID_A),
    ]);
    assert.deepEqual(names(byRef), ['PLAN-A']);
    const nothing = report({ name: 'ORCH-MAIN', ref: null, sessionId: null }, [session('PLAN-A', null, null), session('PLAN-B', 'b2b2b2b2', SID_B)]);
    assert.deepEqual(names(nothing), ['PLAN-A', 'PLAN-B'], 'an address that says nothing leaves nobody out');
  });
});

describe('renderOverview', () => {
  it('prints the page in the fixed layout', () => {
    assert.equal(core.renderOverview(FULL), [
      'Orchestrator: ORCH-MAIN (0f0f0f0f)',
      'Context: 250k (threshold 200k) - handover due',
      'Sessions:',
      '  working  a1a1a1a1  PLAN-A - plan-a.agent.md',
      '  idle     c3c3c3c3  STRAY [unmanaged - never closable]',
      '  unknown  -         NOREF',
      'Worktrees:',
      '  feat/a  /work/wt-a  dirty  ahead 2',
      '  (detached)  /work/wt-b  clean  ahead ?',
      'Plans (origin/main):',
      '  plan-a  in-progress  1/3 phases done',
      '  plan-z  ?  0/0 phases done',
      'To close:',
      '  PLAN-B',
    ].join('\n'));
  });
  it('prints a page with nothing in it: no address, an unknown context, `(none)` in every section', () => {
    const empty = { ...FULL, orchestrator: null, context: { tokens: null, threshold: 200_000, handoverDue: false }, sessions: [], worktrees: [], plans: [], toClose: [], base: 'trunk' };
    assert.equal(core.renderOverview(empty), [
      'Orchestrator: address not set',
      'Context: unknown (threshold 200k)',
      'Sessions:',
      '  (none)',
      'Worktrees:',
      '  (none)',
      'Plans (origin/trunk):',
      '  (none)',
      'To close:',
      '  (none)',
    ].join('\n'));
  });
  it('says `handover due` only above the threshold, and writes the threshold in k', () => {
    const at = { ...FULL, context: { tokens: 150_000, threshold: 150_000, handoverDue: false } };
    assert.equal(core.renderOverview(at).split('\n')[1], 'Context: 150k (threshold 150k)');
    const over = { ...FULL, context: { tokens: 200_001, threshold: 200_000, handoverDue: true } };
    assert.equal(core.renderOverview(over).split('\n')[1], 'Context: 200.001k (threshold 200k) - handover due');
  });
  it('shows an orchestrator without a ref with a question mark', () => {
    const report = { ...FULL, orchestrator: { name: 'ORCH-MAIN', ref: null, sessionId: null } };
    assert.equal(core.renderOverview(report).split('\n')[0], 'Orchestrator: ORCH-MAIN (?)');
  });
  it('shows a control character of a value as a question mark, so that a name cannot break the page', () => {
    const evil = { ...FULL, sessions: [{ ...FULL.sessions[0], name: 'evil\u001b[31m\nname\r' }], toClose: [{ name: 'a\nb', sessionId: null }] };
    const text = core.renderOverview(evil);
    assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text), false);
    assert.equal(text.split('\n').length, 12);
    assert.ok(text.includes('evil?[31m?name?'));
  });
  it('shows a control character of a branch, a path, a plan id or the base as a question mark in the worktrees and the plans', () => {
    const evil = {
      ...FULL,
      base: 'ma\u001bin',
      worktrees: [{ path: '/work/wt\n-a\u001b[2J', branch: 'feat/\r\u0007a', dirty: false, ahead: 1 }],
      plans: [{ id: 'plan-\nz\u001b', status: 'ready', phases: { todo: 0, inProgress: 0, done: 0 } }],
    };
    const lines = core.renderOverview(evil).split('\n');
    assert.equal(lines.length, 12, 'no line was added');
    assert.ok(lines.includes('  feat/??a  /work/wt?-a?[2J  clean  ahead 1'));
    assert.ok(lines.includes('Plans (origin/ma?in):'));
    assert.ok(lines.includes('  plan-?z?  ready  0/0 phases done'));
    assert.equal(/[\u0000-\u001f\u007f]/.test(lines.join('')), false);
  });
});

// ---------------------------------------------------------------------------------------------
// The command line.

let tmp;
let home;
let registry;
let harnessDir;
let caseCount = 0;

const FAKE_HARNESS = `
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(argv) + '\\n');
if (argv[0] === 'agents') {
  if (fs.existsSync(path.join(dir, 'agents-fail'))) process.exit(1);
  try { process.stdout.write(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')); } catch { process.stdout.write('[]'); }
  process.exit(0);
}
process.exit(1);
`;

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'magcc-overview-')));
  home = join(tmp, 'home');
  registry = join(tmp, 'registry');
  harnessDir = join(tmp, 'harness');
  for (const folder of [home, harnessDir, join(tmp, 'cases')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(harnessDir, 'claude'), `#!${process.execPath}\n${FAKE_HARNESS}\n`);
  chmodSync(join(harnessDir, 'claude'), 0o755);
});
after(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(registry, { recursive: true, force: true });
  rmSync(join(home, '.claude'), { recursive: true, force: true });
  for (const file of readdirSync(harnessDir)) if (file !== 'claude') rmSync(join(harnessDir, file), { force: true });
});

function run(args, { cwd = tmp, env = {} } = {}) {
  const full = { ...process.env };
  for (const key of Object.keys(full)) if ((key.startsWith('MAGCC_') && !key.startsWith('MAGCC_JUDGE_')) || key.startsWith('XDG_')) delete full[key];
  Object.assign(full, {
    HOME: home, USERPROFILE: home, MAGCC_SESSIONS_DIR: registry, MAGCC_SESSIONS_HARNESS_BIN: join(harnessDir, 'claude'), MAGCC_SESSIONS_TEST: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...env,
  });
  for (const [key, value] of Object.entries(full)) if (value === undefined) delete full[key];
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: full, cwd, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr, error: r.error };
}
const json = (args, options) => {
  const r = run(['--json', ...args], options);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.endsWith('}\n'), 'a final line break');
  assert.ok(r.out.startsWith('{\n  "schema": 1,'), 'two-space indent, schema first');
  return { report: JSON.parse(r.out), err: r.err };
};
const warningLines = (text) => text.split('\n').filter((line) => line.startsWith('warning: '));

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

const AGENT_VIEW = '---\nstatus: in-progress\n---\n# agent view\n';
/**
 * A real repository with a local bare remote. `plans` = { file name: text } committed on main under docs/plans and pushed.
 * origin/main is fetched.
 */
function makeRepo({ plans = {}, remote = true } = {}) {
  caseCount += 1;
  const root = join(tmp, 'cases', `c${caseCount}`);
  const bare = join(root, 'origin.git');
  const repo = join(root, 'repo');
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q', '--bare', '-b', 'main', bare]);
  git(root, ['init', '-q', '-b', 'main', repo]);
  mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
  writeFileSync(join(repo, 'README.txt'), 'readme\n');
  for (const [file, text] of Object.entries(plans)) writeFileSync(join(repo, 'docs', 'plans', file), text);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);
  if (remote) {
    git(repo, ['remote', 'add', 'origin', bare]);
    git(repo, ['push', '-q', 'origin', 'main']);
    git(repo, ['fetch', '-q', 'origin']);
  }
  return { root, bare, repo };
}
/** A linked worktree on its own new branch, `commits` commits ahead of main (not pushed), dirty or not. */
function addWorktree(c, name, { commits = 0, dirty = false, detach = false, parent = '' } = {}) {
  const path = join(c.root, parent, name);
  mkdirSync(join(c.root, parent), { recursive: true });
  git(c.repo, ['worktree', 'add', '-q', '--no-track', '-b', `feat/${name}`, path, 'main']);
  for (let i = 0; i < commits; i++) {
    writeFileSync(join(path, `file-${i}.txt`), `${i}\n`);
    git(path, ['add', '-A']);
    git(path, ['commit', '-q', '-m', `commit ${i}`]);
  }
  if (dirty) writeFileSync(join(path, 'untracked.txt'), 'scratch\n');
  if (detach) git(path, ['checkout', '-q', '--detach']);
  return path;
}

// --- the registry, the harness and the transcript, from the test's point of view
const journalFile = () => join(registry, 'journal.jsonl');
const writeJournal = (lines) => {
  mkdirSync(registry, { recursive: true });
  writeFileSync(journalFile(), lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
};
const entry = (event, extra = {}) => ({ schema: 1, ts: '2026-12-10T09:00:00.000Z', event, ...extra });
const orchestratorLine = (extra = {}) => entry('orchestrator', { name: 'ORCH-MAIN', ref: SID_ORCH.slice(0, 8), sessionId: SID_ORCH, pid: 4242, ...extra });
const launchedLine = (name, sessionId, worktree, repo, extra = {}) => entry('launched', {
  name, ref: sessionId.slice(0, 8), sessionId, pid: 41001, plan: join(worktree, 'docs/plans/plan-a.agent.md'), repo, worktree, state: 'working', ...extra,
});
const verdictLine = (name, sessionId, verdict) => entry('verdict', { name, ref: sessionId.slice(0, 8), sessionId, verdict });
const closedLine = (name, sessionId) => entry('closed', { name, ref: sessionId.slice(0, 8), sessionId });
const agent = (name, sessionId, state = 'working', extra = {}) => ({
  id: sessionId.slice(0, 8), sessionId, name, cwd: '/work/tree', kind: 'background', state, startedAt: 1, ...(state === 'working' ? { pid: 41001 } : {}), ...extra,
});
const setAgents = (list) => writeFileSync(join(harnessDir, 'agents.json'), JSON.stringify(list));
const harnessCalls = () => {
  const file = join(harnessDir, 'calls.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};
function setContext(tokens, sessionId = SID_ORCH) {
  const dir = join(home, '.claude', 'projects', '-work-project');
  mkdirSync(dir, { recursive: true });
  const call = (id, input, cacheRead, cacheWrite) => ({
    type: 'assistant', timestamp: '2026-12-10T09:00:00.000Z', uuid: `u-${id}`,
    message: { id, model: 'model-x', content: [], usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: 9_999 } },
  });
  const lines = [call('m1', 9_000_000, 0, 0), call('m2', 40, tokens - 340, 300)];
  writeFileSync(join(dir, `${sessionId}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}

// A complete scenario, used by several tests.
const PLAN_A = planText('in-progress', ['done', 'in progress', 'todo']);
const PLAN_B = planText('done', ['done', 'done']);
function scenario() {
  const c = makeRepo({ plans: { 'plan-a.md': PLAN_A, 'plan-a.agent.md': AGENT_VIEW, 'plan-b.md': PLAN_B, 'notes.md': '# notes\n' } });
  const wtA = addWorktree(c, 'wt-a', { commits: 2, dirty: true });
  const wtB = addWorktree(c, 'wt-b');
  writeJournal([
    orchestratorLine(),
    launchedLine('PLAN-A', SID_A, wtA, c.repo),
    launchedLine('PLAN-B', SID_B, wtB, c.repo),
    verdictLine('PLAN-B', SID_B, 'closable'),
  ]);
  setAgents([agent('ORCH-MAIN', SID_ORCH), agent('PLAN-A', SID_A), agent('PLAN-B', SID_B, 'done'), agent('STRAY', SID_STRAY, 'idle')]);
  setContext(250_000);
  return { ...c, wtA, wtB };
}

describe('the command line: the whole page', () => {
  it('prints the JSON of a repository, a registry, a harness and a transcript', () => {
    const c = scenario();
    const { report, err } = json([], { cwd: c.repo });
    assert.equal(err, '');
    assert.match(report['generatedAt'], ISO);
    assert.ok(Math.abs(Date.parse(report['generatedAt']) - new Date().getTime()) < 120_000, 'the clock of the moment');
    const { generatedAt: _generatedAt, ...rest } = report;
    assert.deepEqual(rest, {
      schema: 1,
      base: 'main',
      orchestrator: { name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_ORCH },
      context: { tokens: 250_000, threshold: 200_000, handoverDue: true },
      sessions: [
        { name: 'PLAN-A', ref: 'a1a1a1a1', sessionId: SID_A, state: 'working', plan: join(c.wtA, 'docs/plans/plan-a.agent.md'), unmanaged: false },
        { name: 'PLAN-B', ref: 'b2b2b2b2', sessionId: SID_B, state: 'done', plan: join(c.wtB, 'docs/plans/plan-a.agent.md'), unmanaged: false },
        { name: 'STRAY', ref: 'c3c3c3c3', sessionId: SID_STRAY, state: 'idle', plan: null, unmanaged: true },
      ],
      worktrees: [
        { path: c.wtA, branch: 'feat/wt-a', dirty: true, ahead: 2 },
        { path: c.wtB, branch: 'feat/wt-b', dirty: false, ahead: 0 },
      ],
      plans: [
        { id: 'plan-a', status: 'in-progress', phases: { todo: 1, inProgress: 1, done: 1 } },
        { id: 'plan-b', status: 'done', phases: { todo: 0, inProgress: 0, done: 2 } },
      ],
      toClose: [{ name: 'PLAN-B', sessionId: SID_B }],
    });
  });
  it('prints the text of the same page, one final line break', () => {
    const c = scenario();
    const r = run([], { cwd: c.repo });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.out, [
      'Orchestrator: ORCH-MAIN (0f0f0f0f)',
      'Context: 250k (threshold 200k) - handover due',
      'Sessions:',
      '  working  a1a1a1a1  PLAN-A - plan-a.agent.md',
      '  done     b2b2b2b2  PLAN-B - plan-a.agent.md',
      '  idle     c3c3c3c3  STRAY [unmanaged - never closable]',
      'Worktrees:',
      `  feat/wt-a  ${c.wtA}  dirty  ahead 2`,
      `  feat/wt-b  ${c.wtB}  clean  ahead 0`,
      'Plans (origin/main):',
      '  plan-a  in-progress  1/3 phases done',
      '  plan-b  done  2/2 phases done',
      'To close:',
      '  PLAN-B',
      '',
    ].join('\n'));
  });
  it('writes nothing: the journal, the registry folder, the repository and the harness are left as they were', () => {
    const c = scenario();
    const journalBefore = readFileSync(journalFile(), 'utf8');
    const entriesBefore = readdirSync(registry).sort();
    const statusBefore = git(c.repo, ['status', '--porcelain']) + git(c.wtA, ['status', '--porcelain']);
    const refsBefore = git(c.repo, ['for-each-ref']);
    run([], { cwd: c.repo });
    run(['--json'], { cwd: c.repo });
    assert.equal(readFileSync(journalFile(), 'utf8'), journalBefore);
    assert.deepEqual(readdirSync(registry).sort(), entriesBefore);
    assert.equal(git(c.repo, ['status', '--porcelain']) + git(c.wtA, ['status', '--porcelain']), statusBefore);
    assert.equal(git(c.repo, ['for-each-ref']), refsBefore);
    const calls = harnessCalls();
    assert.ok(calls.length >= 1, 'the list of the harness is read');
    for (const call of calls) assert.equal(call[0], 'agents', 'the harness is only ever asked for its list');
  });
  it('gives the same page from a linked worktree as from the main one', () => {
    const c = scenario();
    const fromMain = json([], { cwd: c.repo }).report;
    const fromLinked = json([], { cwd: c.wtB }).report;
    delete fromMain['generatedAt'];
    delete fromLinked['generatedAt'];
    assert.deepEqual(fromLinked, fromMain);
  });
});

describe('the command line: the orchestrator and its context', () => {
  const repoOnly = () => makeRepo({});

  it('has no address and no context when the registry says nothing', () => {
    const c = repoOnly();
    const { report } = json([], { cwd: c.repo });
    assert.equal(report['orchestrator'], null);
    assert.deepEqual(report['context'], { tokens: null, threshold: 200_000, handoverDue: false });
    assert.equal(report['sessions'].length, 0);
    const r = run([], { cwd: c.repo });
    assert.deepEqual(r.out.split('\n').slice(0, 2), ['Orchestrator: address not set', 'Context: unknown (threshold 200k)']);
  });
  it('has an address and an unknown context when the transcript of the orchestrator is not there', () => {
    const c = repoOnly();
    writeJournal([orchestratorLine()]);
    const { report } = json([], { cwd: c.repo });
    assert.deepEqual(report['orchestrator'], { name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_ORCH });
    assert.deepEqual(report['context'], { tokens: null, threshold: 200_000, handoverDue: false });
  });
  it('takes the context of the LAST call of the transcript, and is due only strictly above the threshold of 200000', () => {
    const c = repoOnly();
    writeJournal([orchestratorLine()]);
    for (const [tokens, due] of [[150_000, false], [200_000, false], [200_001, true], [320_500, true]]) {
      setContext(tokens);
      const { report } = json([], { cwd: c.repo });
      assert.deepEqual(report['context'], { tokens, threshold: 200_000, handoverDue: due }, String(tokens));
    }
  });
  it('takes the threshold from --threshold, 0 included, and writes it in the text', () => {
    const c = repoOnly();
    writeJournal([orchestratorLine()]);
    setContext(120_000);
    assert.deepEqual(json(['--threshold', '119999'], { cwd: c.repo }).report['context'], { tokens: 120_000, threshold: 119_999, handoverDue: true });
    assert.deepEqual(json(['--threshold', '120000'], { cwd: c.repo }).report['context'], { tokens: 120_000, threshold: 120_000, handoverDue: false });
    assert.equal(json(['--threshold', '0'], { cwd: c.repo }).report['context']['handoverDue'], true);
    const r = run(['--threshold', '100000'], { cwd: c.repo });
    assert.equal(r.out.split('\n')[1], 'Context: 120k (threshold 100k) - handover due');
  });
  it('does not take the context of another session, and follows a rename of the address (the last orchestrator line wins)', () => {
    const c = repoOnly();
    const other = '9e9e9e9e-0000-4000-8000-0000000000e9';
    writeJournal([orchestratorLine({ name: 'OLD-NAME', sessionId: other, ref: other.slice(0, 8) }), orchestratorLine()]);
    setContext(300_000, other);
    const { report } = json([], { cwd: c.repo });
    assert.equal(report['orchestrator']['name'], 'ORCH-MAIN');
    assert.equal(report['context']['tokens'], null);
  });
});

describe('the command line: the sessions', () => {
  it('joins the registry with the list of the harness by session id, leaves the orchestrator out and lists a live session the registry does not know as unmanaged', () => {
    const c = makeRepo({});
    const wt = addWorktree(c, 'wt-a');
    writeJournal([orchestratorLine(), launchedLine('PLAN-A', SID_A, wt, c.repo), launchedLine('PLAN-B', SID_B, wt, c.repo)]);
    setAgents([agent('PLAN-A', SID_A, 'blocked'), agent('ORCH-MAIN', SID_ORCH), agent('STRAY', SID_STRAY, 'idle')]);
    const { report } = json([], { cwd: c.repo });
    assert.deepEqual(report['sessions'].map((s) => [s['name'], s['state'], s['unmanaged']]), [
      ['PLAN-A', 'blocked', false],
      ['PLAN-B', 'unknown', false],
      ['STRAY', 'idle', true],
    ]);
  });
  it('shows a session that the tool closed as closed, and one that left the list of the harness as unknown', () => {
    const c = makeRepo({});
    const wt = addWorktree(c, 'wt-a');
    writeJournal([launchedLine('PLAN-A', SID_A, wt, c.repo), launchedLine('PLAN-B', SID_B, wt, c.repo), closedLine('PLAN-B', SID_B)]);
    setAgents([]);
    const { report } = json([], { cwd: c.repo });
    assert.deepEqual(report['sessions'].map((s) => [s['name'], s['state']]), [['PLAN-A', 'unknown'], ['PLAN-B', 'closed']]);
  });
  it('still prints the page when the list of the harness cannot be read: a warning, the sessions of the registry, exit 0', () => {
    const c = makeRepo({});
    const wt = addWorktree(c, 'wt-a');
    writeJournal([orchestratorLine(), launchedLine('PLAN-A', SID_A, wt, c.repo)]);
    writeFileSync(join(harnessDir, 'agents-fail'), '');
    const r = run(['--json'], { cwd: c.repo });
    assert.equal(r.code, 0, r.err);
    assert.equal(warningLines(r.err).length, 1);
    assert.match(r.err, /^warning: .*harness/m);
    const report = JSON.parse(r.out);
    assert.deepEqual(report['sessions'].map((s) => [s['name'], s['state']]), [['PLAN-A', 'unknown']]);
  });
  it('warns about a line of the journal that cannot be read and goes on with the others', () => {
    const c = makeRepo({});
    const wt = addWorktree(c, 'wt-a');
    writeJournal([orchestratorLine(), 'this is not json', launchedLine('PLAN-A', SID_A, wt, c.repo)]);
    setAgents([agent('PLAN-A', SID_A)]);
    const r = run(['--json'], { cwd: c.repo });
    assert.equal(r.code, 0, r.err);
    assert.equal(warningLines(r.err).length >= 1, true);
    assert.deepEqual(JSON.parse(r.out)['sessions'].map((s) => s['name']), ['PLAN-A']);
  });
  it('shows a control character of a session name as a question mark in the text', () => {
    const c = makeRepo({});
    const wt = addWorktree(c, 'wt-a');
    writeJournal([launchedLine('PLAN\u001b[31m-A', SID_A, wt, c.repo)]);
    setAgents([agent('PLAN\u001b[31m-A', SID_A)]);
    const r = run([], { cwd: c.repo });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.includes('\u001b'), false);
    assert.ok(r.out.includes('PLAN?[31m-A'));
  });
});

describe('the command line: what to close', () => {
  const launch = () => {
    const c = makeRepo({});
    const wt = addWorktree(c, 'wt-a');
    return { c, wt, launches: [launchedLine('PLAN-A', SID_A, wt, c.repo), launchedLine('PLAN-B', SID_B, wt, c.repo)] };
  };
  it('lists a session whose last verdict is closable, and not one whose last verdict is remaining or that has none', () => {
    const { c, launches } = launch();
    writeJournal([...launches, verdictLine('PLAN-A', SID_A, 'remaining')]);
    setAgents([agent('PLAN-A', SID_A, 'done'), agent('PLAN-B', SID_B, 'done')]);
    assert.deepEqual(json([], { cwd: c.repo }).report['toClose'], []);
    writeJournal([...launches, verdictLine('PLAN-A', SID_A, 'remaining'), verdictLine('PLAN-A', SID_A, 'closable')]);
    assert.deepEqual(json([], { cwd: c.repo }).report['toClose'], [{ name: 'PLAN-A', sessionId: SID_A }]);
    writeJournal([...launches, verdictLine('PLAN-A', SID_A, 'closable'), verdictLine('PLAN-A', SID_A, 'remaining')]);
    assert.deepEqual(json([], { cwd: c.repo }).report['toClose'], []);
  });
  it('lists the sessions in the order of the sessions, and does not list a session that is already closed', () => {
    const { c, launches } = launch();
    writeJournal([...launches, verdictLine('PLAN-B', SID_B, 'closable'), verdictLine('PLAN-A', SID_A, 'closable')]);
    setAgents([agent('PLAN-A', SID_A, 'done'), agent('PLAN-B', SID_B, 'done')]);
    assert.deepEqual(json([], { cwd: c.repo }).report['toClose'].map((s) => s['name']), ['PLAN-A', 'PLAN-B']);
    writeJournal([...launches, verdictLine('PLAN-B', SID_B, 'closable'), verdictLine('PLAN-A', SID_A, 'closable'), closedLine('PLAN-A', SID_A)]);
    setAgents([agent('PLAN-A', SID_A, 'done'), agent('PLAN-B', SID_B, 'done')]);
    assert.deepEqual(json([], { cwd: c.repo }).report['toClose'].map((s) => s['name']), ['PLAN-B']);
  });
  it('gives a verdict to the session it was recorded for: a newer session of the same name does not inherit it', () => {
    const { c, wt } = launch();
    writeJournal([
      launchedLine('PLAN-A', SID_A, wt, c.repo), verdictLine('PLAN-A', SID_A, 'closable'), closedLine('PLAN-A', SID_A),
      launchedLine('PLAN-A', SID_B, wt, c.repo),
    ]);
    setAgents([agent('PLAN-A', SID_B)]);
    assert.deepEqual(json([], { cwd: c.repo }).report['toClose'], []);
  });
});

describe('the command line: the worktrees', () => {
  it('lists the linked worktrees only, sorted by path, with the branch, the dirty flag and the commits ahead of origin/main', () => {
    const c = makeRepo({});
    // Git lists them in the order it keeps them (here zz/wt-a first); sorted by path, `wt-b` comes before `zz/wt-a`.
    const wtA = addWorktree(c, 'wt-a', { dirty: true, parent: 'zz' });
    const wtB = addWorktree(c, 'wt-b', { commits: 3 });
    const { report } = json([], { cwd: c.repo });
    assert.deepEqual(report['worktrees'], [
      { path: wtB, branch: 'feat/wt-b', dirty: false, ahead: 3 },
      { path: wtA, branch: 'feat/wt-a', dirty: true, ahead: 0 },
    ]);
  });
  it('has a null branch for a detached HEAD, and no worktree for a repository that has none', () => {
    const c = makeRepo({});
    assert.deepEqual(json([], { cwd: c.repo }).report['worktrees'], []);
    const wt = addWorktree(c, 'wt-d', { commits: 1, detach: true });
    assert.deepEqual(json([], { cwd: c.repo }).report['worktrees'], [{ path: wt, branch: null, dirty: false, ahead: 1 }]);
  });
  it('counts a modified tracked file as dirty', () => {
    const c = makeRepo({});
    const wt = addWorktree(c, 'wt-a', { commits: 1 });
    writeFileSync(join(wt, 'file-0.txt'), 'changed\n');
    assert.equal(json([], { cwd: c.repo }).report['worktrees'][0]['dirty'], true);
  });
  it('has a null ahead when origin/main does not exist, with a warning', () => {
    const c = makeRepo({ remote: false });
    const wt = addWorktree(c, 'wt-a', { commits: 1 });
    const { report, err } = json([], { cwd: c.repo });
    assert.deepEqual(report['worktrees'], [{ path: wt, branch: 'feat/wt-a', dirty: false, ahead: null }]);
    assert.deepEqual(report['plans'], []);
    assert.match(err, /^warning: .*origin\/main/m);
  });
});

describe('the command line: the plans', () => {
  it('reads the plans on origin/main, not the working folder: a plan that was not pushed is not listed, a change that was not pushed is not seen', () => {
    const c = makeRepo({ plans: { 'plan-a.md': planText('ready', ['todo', 'todo']) } });
    writeFileSync(join(c.repo, 'docs/plans/plan-a.md'), planText('done', ['done', 'done']));
    writeFileSync(join(c.repo, 'docs/plans/plan-local.md'), planText('draft', ['todo']));
    git(c.repo, ['add', '-A']);
    git(c.repo, ['commit', '-q', '-m', 'local only']);
    writeFileSync(join(c.repo, 'docs/plans/plan-untracked.md'), planText('draft', ['todo']));
    assert.deepEqual(json([], { cwd: c.repo }).report['plans'], [{ id: 'plan-a', status: 'ready', phases: { todo: 2, inProgress: 0, done: 0 } }]);
  });
  it('lists the human views only, sorted by id, and nothing that is not directly in docs/plans', () => {
    const c = makeRepo({ plans: { 'plan-b.md': planText('ready', []), 'plan-a.md': planText('draft', []), 'plan-a.agent.md': AGENT_VIEW, 'README.md': '# readme\n', 'plan-c.txt': 'text' } });
    mkdirSync(join(c.repo, 'docs/plans/old'), { recursive: true });
    writeFileSync(join(c.repo, 'docs/plans/old/plan-z.md'), planText('done', []));
    mkdirSync(join(c.repo, 'other'), { recursive: true });
    writeFileSync(join(c.repo, 'other/plan-y.md'), planText('done', []));
    git(c.repo, ['add', '-A']);
    git(c.repo, ['commit', '-q', '-m', 'more']);
    git(c.repo, ['push', '-q', 'origin', 'main']);
    git(c.repo, ['fetch', '-q', 'origin']);
    assert.deepEqual(json([], { cwd: c.repo }).report['plans'].map((p) => p['id']), ['plan-a', 'plan-b']);
  });
  it('reads the plans of another branch with --base, and says so in the text', () => {
    const c = makeRepo({ plans: { 'plan-a.md': planText('ready', ['todo']) } });
    git(c.repo, ['checkout', '-q', '-b', 'trunk']);
    writeFileSync(join(c.repo, 'docs/plans/plan-t.md'), planText('in-progress', ['in progress']));
    git(c.repo, ['add', '-A']);
    git(c.repo, ['commit', '-q', '-m', 'trunk plan']);
    git(c.repo, ['push', '-q', 'origin', 'trunk']);
    git(c.repo, ['fetch', '-q', 'origin']);
    const { report } = json(['--base', 'trunk'], { cwd: c.repo });
    assert.equal(report['base'], 'trunk');
    assert.deepEqual(report['plans'].map((p) => p['id']), ['plan-a', 'plan-t']);
    assert.ok(run(['--base', 'trunk'], { cwd: c.repo }).out.includes('Plans (origin/trunk):\n'));
  });
  it('counts the commits ahead of the base that --base names', () => {
    const c = makeRepo({});
    const wt = addWorktree(c, 'wt-a', { commits: 2 });
    git(c.repo, ['branch', 'trunk', `feat/wt-a~1`]);
    git(c.repo, ['push', '-q', 'origin', 'trunk']);
    git(c.repo, ['fetch', '-q', 'origin']);
    assert.deepEqual(json(['--base', 'trunk'], { cwd: c.repo }).report['worktrees'], [{ path: wt, branch: 'feat/wt-a', dirty: false, ahead: 1 }]);
  });
  it('warns about a plan whose status or phase status is outside the vocabulary, and still lists it', () => {
    const c = makeRepo({ plans: { 'plan-odd.md': planText('blocked', ['done', 'stuck']) } });
    const { report, err } = json([], { cwd: c.repo });
    assert.deepEqual(report['plans'], [{ id: 'plan-odd', status: null, phases: { todo: 0, inProgress: 0, done: 1 } }]);
    assert.deepEqual(warningLines(err), [
      'warning: plan plan-odd: status "blocked" is not in the table, ignored',
      'warning: plan plan-odd: phase status "stuck" is not in the table, ignored',
    ]);
  });
  it('warns, and lists no plan, for a base that origin does not have', () => {
    const c = makeRepo({ plans: { 'plan-a.md': planText('ready', ['todo']) } });
    const r = run(['--json', '--base', 'nowhere'], { cwd: c.repo });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out)['plans'], []);
    assert.match(r.err, /^warning: .*origin\/nowhere/m);
  });
});

describe('the command line: outside a repository and usage errors', () => {
  it('prints the rest of the page outside a git repository, with one warning and no worktree and no plan', () => {
    writeJournal([orchestratorLine()]);
    setContext(10_000);
    const folder = join(tmp, 'cases', 'not-a-repository');
    mkdirSync(folder, { recursive: true });
    const r = run(['--json'], { cwd: folder, env: { GIT_CEILING_DIRECTORIES: tmp } });
    assert.equal(r.code, 0, r.err);
    const report = JSON.parse(r.out);
    assert.deepEqual([report['worktrees'], report['plans']], [[], []]);
    assert.equal(report['orchestrator']['name'], 'ORCH-MAIN');
    assert.equal(report['context']['tokens'], 10_000);
    assert.equal(warningLines(r.err).length, 1);
    assert.match(r.err, /^warning: .*git repository/m);
  });
  it('is a usage error (exit 2, `overview: ...` on stderr, nothing on stdout) for a bad threshold, an unknown option or a positional', () => {
    const c = makeRepo({});
    const cases = [['--threshold'], ['--threshold', 'abc'], ['--threshold', '-5'], ['--threshold', '1.5'], ['--threshold', ''], ['--base'], ['--bogus'], ['extra']];
    for (const args of cases) {
      const r = run(args, { cwd: c.repo });
      assert.equal(r.code, 2, JSON.stringify(args));
      assert.equal(r.out, '', JSON.stringify(args));
      assert.match(r.err, /^overview: /m, JSON.stringify(args));
    }
  });
  it('is a usage error for a --base that is not a plain branch name: a leading dash or slash, a space, or `..` anywhere', () => {
    const c = makeRepo({});
    for (const base of ['', '-x', '/abs', 'a b', 'a;b', 'main..other', 'a/../b', '..', 'x..']) {
      const r = run([`--base=${base}`], { cwd: c.repo });
      assert.equal(r.code, 2, JSON.stringify(base));
      assert.equal(r.out, '', JSON.stringify(base));
      assert.equal(r.err, 'overview: --base needs a branch name\n', JSON.stringify(base));
    }
    for (const base of ['main', 'release/1.2', 'feat/a.b-c_d']) {
      assert.equal(run([`--base=${base}`], { cwd: c.repo }).code, 0, base);
    }
  });
});
