// Tests of scripts/epic-graph.mjs, driven through its command line (the public contract):
// exit codes, stdout/stderr, the --json object and the --check sweep. Every expected text below
// is written out in full on purpose: a test that derived its expectation from the module under
// test could never fail. Fixtures are synthetic epics under test/fixtures/epics/<case>/docs/.
//
// Contract in short (one case folder = one repository root holding docs/epics and docs/plans):
//   node scripts/epic-graph.mjs [--json] <epic.md>      one epic: graph + plans + summary table
//   node scripts/epic-graph.mjs --check [--root <dir>]  every epic of <root>/docs/epics, plus the
//                                                        reverse reciprocity of <root>/docs/plans
//   exit 0 valid, 1 invalid, 2 usage or unreadable file; --json always exits 0 with a verdict.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/epic-graph.mjs', import.meta.url));
const caseDir = (name) => fileURLToPath(new URL(`./fixtures/epics/${name}`, import.meta.url));
const epicFile = (name, slug) => join(caseDir(name), 'docs', 'epics', `${slug}.md`);

function run(args, cwd) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Run --json on one epic; the exit code must be 0 whatever `ok` says. */
function json(name, slug, cwd) {
  const r = run(['--json', epicFile(name, slug)], cwd);
  assert.equal(r.code, 0, `--json must exit 0, stderr: ${r.err}`);
  return { ...JSON.parse(r.out), stderr: r.err };
}

/** Default mode on one epic that is expected to be invalid: exit 1, nothing on stdout. */
function problemsOf(name, slug) {
  const r = run([epicFile(name, slug)]);
  assert.equal(r.code, 1, `expected exit 1, stdout: ${r.out}`);
  assert.equal(r.out, '', 'nothing on stdout when the epic is invalid');
  return r.err;
}

const LINEAR_DIAGRAM = [
  'epic: epic-linear.md - 3 plans, 3 levels',
  '',
  'Level 1',
  '  * plan-alpha Foundation',
  '      |',
  '      v',
  'Level 2',
  '  * plan-beta Build   <- depends-on plan-alpha',
  '      |',
  '      v',
  'Level 3',
  '  * plan-gamma Release   <- depends-on plan-beta',
  '',
  'epic: converges (valid graph, single leaf).',
  '',
].join('\n');

describe('valid epics: the diagram (a)', () => {
  it('prints a linear epic level by level, byte for byte, exit 0', () => {
    const r = run([epicFile('valid-linear', 'epic-linear')]);
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.equal(r.out, LINEAR_DIAGRAM);
  });

  it('prints a parallel group on one level with its count, byte for byte', () => {
    const r = run([epicFile('valid-parallel', 'epic-fanout')]);
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.equal(r.out, [
      'epic: epic-fanout.md - 4 plans, 3 levels',
      '',
      'Level 1',
      '  * plan-intake Intake',
      '      |',
      '      v',
      'Level 2 (2 parallel plans)',
      '  * plan-left Left branch   <- depends-on plan-intake',
      '  * plan-right Right branch   <- depends-on plan-intake',
      '      |',
      '      v',
      'Level 3',
      '  * plan-merge Merge   <- depends-on plan-left, plan-right',
      '',
      'epic: converges (valid graph, single leaf).',
      '',
    ].join('\n'));
  });

  it('never prints an agent or a tier, and never says "phase"', () => {
    for (const [name, slug] of [['valid-linear', 'epic-linear'], ['valid-parallel', 'epic-fanout']]) {
      const { code, out } = run([epicFile(name, slug)]);
      assert.equal(code, 0);
      assert.ok(out.startsWith('epic: '), 'a diagram was printed');
      assert.doesNotMatch(out, /\[|\]/, 'no [agent, tier] brackets');
      assert.doesNotMatch(out, /phase/i, 'an epic chains plans, not phases');
    }
  });

  it('accepts hyphen, en dash and em dash after the id, at heading levels 2 to 4', () => {
    const r = run([epicFile('valid-dashes', 'epic-dashes')]);
    assert.equal(r.code, 0);
    assert.equal(r.out, [
      'epic: epic-dashes.md - 3 plans, 3 levels',
      '',
      'Level 1',
      '  * plan-one First',
      '      |',
      '      v',
      'Level 2',
      '  * plan-two Second   <- depends-on plan-one',
      '      |',
      '      v',
      'Level 3',
      '  * plan-three Third   <- depends-on plan-two',
      '',
      'epic: converges (valid graph, single leaf).',
      '',
    ].join('\n'));
  });

  it('mirrors plan statuses in the table: done, in-progress, draft and ready give done, in progress, todo', () => {
    // valid-linear holds done / in-progress / ready, valid-parallel holds done / ready / draft:
    // both are valid only if every row mirrors its plan.
    assert.equal(run([epicFile('valid-linear', 'epic-linear')]).code, 0);
    assert.equal(run([epicFile('valid-parallel', 'epic-fanout')]).code, 0);
  });
});

describe('invalid epics (b): one exact "problem:" line, exit 1, stdout empty', () => {
  const cases = [
    ['unknown dependency', 'unknown-dependency', 'epic-unknown-dep',
      'problem: plan-beta: unknown dependency plan-zeta\n'],
    ['cycle', 'cycle', 'epic-cycle',
      'problem: cycle (plans on or behind it): plan-beta, plan-gamma\n'],
    ['self-dependency', 'self-dependency', 'epic-self-dep',
      'problem: plan-beta: self-dependency\n'],
    ['parallel group with different dependencies', 'inconsistent-group', 'epic-group',
      'problem: parallel group lanes: members have different depends-on (plan-beta, plan-gamma)\n'],
    ['two leaves', 'two-leaves', 'epic-two-leaves',
      'problem: graph must converge to exactly one leaf, found 2: plan-beta, plan-gamma\n'],
    ['no node', 'no-node', 'epic-empty',
      'problem: no plan node found (expected "## plan-<slug> - <title>" headings)\n'],
    ['plan file not found', 'plan-not-found', 'epic-missing-plan',
      'problem: plan-beta: plan not found (expected ../plans/plan-beta.md relative to the epic file)\n'],
    ['plan without an "epic:" field', 'epic-field-missing', 'epic-no-field',
      'problem: plan-alpha: the plan has no "epic:" field (expected "epic: epic-no-field")\n'],
    ['plan claiming another epic', 'epic-field-other', 'epic-claimed',
      'problem: plan-beta: the plan claims epic "epic-elsewhere" (expected "epic-claimed")\n'],
    ['node without a row', 'row-missing', 'epic-row-missing',
      'problem: plan-beta: no row in the summary table\n'],
    ['row without a node', 'row-orphan', 'epic-row-orphan',
      'problem: summary table row "plan-ghost": no matching node\n'],
    ['duplicated row', 'row-duplicate', 'epic-row-dup',
      'problem: summary table row "plan-beta": duplicated\n'],
    ['summary table missing', 'table-missing', 'epic-no-table',
      'problem: summary table missing or unrecognized (expected a "## Summary table" heading with columns | # | Plan | Status | Date |)\n'],
    ['summary table with a wrong column', 'table-bad-columns', 'epic-bad-columns',
      'problem: summary table missing or unrecognized (expected a "## Summary table" heading with columns | # | Plan | Status | Date |)\n'],
  ];
  for (const [label, name, slug, expected] of cases) {
    it(`reports ${label}`, () => {
      assert.equal(problemsOf(name, slug), expected);
    });
  }

  it('reports every diverging row, naming the node and both values, in table order', () => {
    assert.equal(problemsOf('row-status-mismatch', 'epic-row-status'), [
      'problem: plan-alpha: row status "todo" differs from "done" (mirror of "status: done" in the plan)',
      'problem: plan-beta: row status "in-progress" differs from "in progress" (mirror of "status: in-progress" in the plan)',
      '',
    ].join('\n'));
  });

  it('names the node of each problem that concerns one node', () => {
    for (const [name, slug, node] of [
      ['unknown-dependency', 'epic-unknown-dep', 'plan-beta'],
      ['plan-not-found', 'epic-missing-plan', 'plan-beta'],
      ['epic-field-missing', 'epic-no-field', 'plan-alpha'],
      ['row-missing', 'epic-row-missing', 'plan-beta'],
    ]) {
      assert.ok(problemsOf(name, slug).startsWith(`problem: ${node}: `), name);
    }
  });
});

describe('status outside the vocabulary: a warning, the row is not checked', () => {
  const WARNINGS = [
    'warning: plan-alpha: "status: wip" is outside the vocabulary (draft|ready|in-progress|done), row not checked',
    'warning: plan-beta: "status: Done" is outside the vocabulary (draft|ready|in-progress|done), row not checked',
    '',
  ].join('\n');

  it('warns on stderr, still prints the diagram and exits 0', () => {
    const r = run([epicFile('status-outside-vocabulary', 'epic-vocab')]);
    assert.equal(r.code, 0);
    assert.equal(r.err, WARNINGS);
    assert.equal(r.out, [
      'epic: epic-vocab.md - 3 plans, 3 levels',
      '',
      'Level 1',
      '  * plan-alpha Foundation',
      '      |',
      '      v',
      'Level 2',
      '  * plan-beta Build   <- depends-on plan-alpha',
      '      |',
      '      v',
      'Level 3',
      '  * plan-gamma Release   <- depends-on plan-beta',
      '',
      'epic: converges (valid graph, single leaf).',
      '',
    ].join('\n'));
  });

  it('counts "Done" (wrong case) as outside the vocabulary: no silent cast', () => {
    // plan-beta says "Done" while its row says "todo": a silent lower-casing would call it a
    // divergence (exit 1); the contract discards the row instead.
    const r = run([epicFile('status-outside-vocabulary', 'epic-vocab')]);
    assert.equal(r.code, 0);
    assert.match(r.err, /^warning: plan-beta: "status: Done"/m);
  });

  it('keeps the same warnings in --json mode, with a clean JSON object on stdout', () => {
    const j = json('status-outside-vocabulary', 'epic-vocab');
    assert.equal(j.ok, true);
    assert.deepEqual(j.problems, []);
    assert.equal(j.stderr, WARNINGS);
  });
});

describe('--json (c)', () => {
  it('prints the documented object for a valid epic, exit 0', () => {
    const r = run(['--json', epicFile('valid-linear', 'epic-linear')]);
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.equal(r.out.trim().split('\n').length, 1, 'one JSON line');
    const j = JSON.parse(r.out);
    assert.deepEqual(Object.keys(j).sort(), ['levels', 'nodes', 'ok', 'problems', 'progress']);
    assert.deepEqual(j, {
      ok: true,
      nodes: [
        { id: 'plan-alpha', title: 'Foundation', dependsOn: [], group: null,
          plan: { exists: true, status: 'done', epic: 'epic-linear' } },
        { id: 'plan-beta', title: 'Build', dependsOn: ['plan-alpha'], group: null,
          plan: { exists: true, status: 'in-progress', epic: 'epic-linear' } },
        { id: 'plan-gamma', title: 'Release', dependsOn: ['plan-beta'], group: null,
          plan: { exists: true, status: 'ready', epic: 'epic-linear' } },
      ],
      levels: [['plan-alpha'], ['plan-beta'], ['plan-gamma']],
      problems: [],
      progress: { total: 3, done: 1, inProgress: 1 },
    });
  });

  it('puts the members of a parallel group on one level and exposes their group', () => {
    const j = json('valid-parallel', 'epic-fanout');
    assert.equal(j.ok, true);
    assert.deepEqual(j.levels, [['plan-intake'], ['plan-left', 'plan-right'], ['plan-merge']]);
    assert.deepEqual(j.nodes.map((n) => n['group']), [null, 'lanes', 'lanes', null]);
    assert.deepEqual(j.nodes[3]['dependsOn'], ['plan-left', 'plan-right']);
    assert.deepEqual(j.progress, { total: 4, done: 1, inProgress: 0 });
  });

  it('exits 0 with ok false and the exact problems for an invalid epic, levels empty', () => {
    const j = json('plan-not-found', 'epic-missing-plan');
    assert.equal(j.ok, false);
    assert.deepEqual(j.problems, ['plan-beta: plan not found (expected ../plans/plan-beta.md relative to the epic file)']);
    assert.deepEqual(j.levels, []);
    assert.equal(j.stderr, '', 'problems are in the object, not on stderr');
    assert.deepEqual(j.nodes[1], {
      id: 'plan-beta', title: 'Build', dependsOn: ['plan-alpha'], group: null,
      plan: { exists: false, status: null, epic: null },
    });
    assert.deepEqual(j.progress, { total: 2, done: 1, inProgress: 0 });
  });

  it('exits 0 and gives progress null when the summary table is not recognised', () => {
    const j = json('table-missing', 'epic-no-table');
    assert.equal(j.ok, false);
    assert.equal(j.progress, null);
    assert.equal(j.problems.length, 1);
  });

  it('has an empty problems list if and only if ok is true', () => {
    for (const [name, slug] of [['valid-linear', 'epic-linear'], ['valid-parallel', 'epic-fanout'], ['valid-dashes', 'epic-dashes']]) {
      const j = json(name, slug);
      assert.equal(j.ok, true, name);
      assert.deepEqual(j.problems, [], name);
    }
    for (const [name, slug] of [['cycle', 'epic-cycle'], ['two-leaves', 'epic-two-leaves'], ['no-node', 'epic-empty'], ['row-orphan', 'epic-row-orphan']]) {
      const j = json(name, slug);
      assert.equal(j.ok, false, name);
      assert.ok(j.problems.length > 0, name);
      assert.deepEqual(j.levels, [], name);
    }
  });

  it('accepts the flag after the file name as well', () => {
    const r = run([epicFile('valid-linear', 'epic-linear'), '--json']);
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.out).ok, true);
  });

  it('lists no node for an epic without any', () => {
    const j = json('no-node', 'epic-empty');
    assert.deepEqual(j.nodes, []);
    assert.deepEqual(j.problems, ['no plan node found (expected "## plan-<slug> - <title>" headings)']);
  });
});

describe('plans are resolved from the epic file, never from the working directory (d)', () => {
  let decoy;
  before(() => {
    // A folder that has its own docs/plans with a plan of the same id, but another epic and status:
    // a lookup relative to the working directory would read it and change the verdict.
    decoy = mkdtempSync(join(tmpdir(), 'epic-graph-decoy-'));
    mkdirSync(join(decoy, 'docs', 'plans'), { recursive: true });
    writeFileSync(join(decoy, 'docs', 'plans', 'plan-alpha.md'), '---\nstatus: draft\nepic: epic-decoy\n---\n\n# Decoy\n');
  });
  after(() => { rmSync(decoy, { recursive: true, force: true }); });

  const root = caseDir('valid-linear');
  const absolute = epicFile('valid-linear', 'epic-linear');

  it('gives the same --json bytes from the case root, from the temp folder and from a decoy', () => {
    const fromRoot = run(['--json', absolute], root);
    const fromTmp = run(['--json', absolute], tmpdir());
    const fromDecoy = run(['--json', absolute], decoy);
    assert.equal(fromRoot.code, 0);
    assert.equal(fromTmp.out, fromRoot.out);
    assert.equal(fromDecoy.out, fromRoot.out);
    const j = JSON.parse(fromRoot.out);
    assert.equal(j.ok, true);
    assert.ok(j.nodes.every((n) => n['plan']['exists']), 'every plan is found next to the epic');
    assert.equal(j.nodes[0]['plan']['status'], 'done', 'the plan beside the epic wins over the decoy');
  });

  it('gives the same verdict for an invalid epic from two working directories', () => {
    const bad = epicFile('epic-field-other', 'epic-claimed');
    const fromRoot = run([bad], caseDir('epic-field-other'));
    const fromTmp = run([bad], tmpdir());
    assert.equal(fromRoot.code, 1);
    assert.equal(fromTmp.code, 1);
    assert.equal(fromTmp.err, fromRoot.err);
    assert.equal(fromRoot.err, 'problem: plan-beta: the plan claims epic "epic-elsewhere" (expected "epic-claimed")\n');
  });

  it('resolves a relative epic path against the epic file, from the epics folder itself', () => {
    const r = run(['epic-linear.md'], join(root, 'docs', 'epics'));
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.equal(r.out, LINEAR_DIAGRAM);
  });

  it('resolves a relative epic path from the case root as well', () => {
    const r = run([join('docs', 'epics', 'epic-linear.md')], root);
    assert.equal(r.code, 0);
    assert.equal(r.out, LINEAR_DIAGRAM);
  });

  it('prints the same diagram from the temp folder', () => {
    const r = run([absolute], tmpdir());
    assert.equal(r.code, 0);
    assert.equal(r.out, LINEAR_DIAGRAM);
  });
});

describe('--check (e)', () => {
  const OK_LINE = (epics, plans) => `check: OK - ${epics} epic(s) valid, ${plans} plan(s) checked for reverse reciprocity.\n`;

  it('accepts a root where every epic is valid, counting plans but not agent views', () => {
    const r = run(['--check', '--root', caseDir('check-all-valid')]);
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    // 4 plans: three listed by an epic and one loose plan; plan-one-a.agent.md is not a plan view
    // (its bogus "epic:" must not be read).
    assert.equal(r.out, OK_LINE(2, 4));
  });

  it('defaults the root to the working directory', () => {
    const r = run(['--check'], caseDir('check-all-valid'));
    assert.equal(r.code, 0);
    assert.equal(r.out, OK_LINE(2, 4));
  });

  it('fails on an invalid epic, names it, and says nothing about the valid one', () => {
    const r = run(['--check', '--root', caseDir('check-one-invalid')]);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, 'problem: epic-broken: plan-broken-b: plan not found (expected ../plans/plan-broken-b.md relative to the epic file)\n');
  });

  it('fails on a plan that claims an epic which does not exist', () => {
    const r = run(['--check', '--root', caseDir('reverse-absent-epic')]);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, 'problem: plan-orphan: "epic: epic-vanished" names an epic that does not exist\n');
  });

  it('fails on a plan that claims an epic which does not list it', () => {
    const r = run(['--check', '--root', caseDir('reverse-unlisted')]);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, 'problem: plan-stray: epic "epic-main" does not list this plan as a node\n');
  });

  it('fails on an "epic:" value that is not of the form epic-<kebab>, in plan file order', () => {
    const r = run(['--check', '--root', caseDir('reverse-bad-form')]);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, [
      'problem: plan-traversal: "epic: ../epics/epic-main" is not of the form epic-<kebab>',
      'problem: plan-weird: "epic: Not An Epic" is not of the form epic-<kebab>',
      '',
    ].join('\n'));
  });

  it('does not run the reverse check in single-epic mode', () => {
    // The epic itself is valid; the stray plan is only visible to --check.
    const r = run([epicFile('reverse-unlisted', 'epic-main')]);
    assert.equal(r.code, 0);
  });

  it('exits 0 for a root without docs/epics', () => {
    const r = run(['--check', '--root', caseDir('no-epics-dir')]);
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.equal(r.out, OK_LINE(0, 1));
  });

  describe('an empty root', () => {
    let dir;
    before(() => { dir = mkdtempSync(join(tmpdir(), 'epic-graph-empty-')); });
    after(() => { rmSync(dir, { recursive: true, force: true }); });

    it('exits 0 when there is neither docs/epics nor docs/plans', () => {
      const r = run(['--check', '--root', dir]);
      assert.equal(r.code, 0);
      assert.equal(r.err, '');
      assert.equal(r.out, OK_LINE(0, 0));
    });
  });
});

describe('a title inside a code fence is not a node (f)', () => {
  it('leaves the fenced title out of the diagram', () => {
    const r = run([epicFile('fenced-title', 'epic-fenced')]);
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.equal(r.out, [
      'epic: epic-fenced.md - 2 plans, 2 levels',
      '',
      'Level 1',
      '  * plan-alpha Foundation',
      '      |',
      '      v',
      'Level 2',
      '  * plan-beta Build   <- depends-on plan-alpha',
      '',
      'epic: converges (valid graph, single leaf).',
      '',
    ].join('\n'));
    assert.doesNotMatch(r.out, /ghost/);
  });

  it('leaves the fenced title out of the nodes, and raises no problem about it', () => {
    const j = json('fenced-title', 'epic-fenced');
    assert.equal(j.ok, true);
    assert.deepEqual(j.nodes.map((n) => n['id']), ['plan-alpha', 'plan-beta']);
    assert.deepEqual(j.problems, []);
    assert.deepEqual(j.levels, [['plan-alpha'], ['plan-beta']]);
    assert.doesNotMatch(JSON.stringify(j), /ghost/);
  });
});

describe('usage and unreadable input (g): exit 2, nothing on stdout', () => {
  const USAGE = [
    'usage: node scripts/epic-graph.mjs [--json] <epic.md>',
    '       node scripts/epic-graph.mjs --check [--root <dir>]',
    '',
  ].join('\n');

  it('prints the usage when no argument is given', () => {
    const r = run([]);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.equal(r.err, USAGE);
  });

  it('prints the usage for --fix: there is no writer', () => {
    const r = run(['--fix', epicFile('valid-linear', 'epic-linear')]);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.equal(r.err, USAGE);
  });

  it('prints the usage for any unknown option', () => {
    const r = run(['--bogus', epicFile('valid-linear', 'epic-linear')]);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.equal(r.err, USAGE);
  });

  it('prints the usage when only --json is given', () => {
    const r = run(['--json']);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.equal(r.err, USAGE);
  });

  it('prints the usage when several epic files are given', () => {
    const r = run([epicFile('valid-linear', 'epic-linear'), epicFile('valid-parallel', 'epic-fanout')]);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
  });

  it('prints the usage when --root has no value', () => {
    const r = run(['--check', '--root']);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.equal(r.err, USAGE);
  });

  describe('unreadable file', () => {
    let dir;
    before(() => { dir = mkdtempSync(join(tmpdir(), 'epic-graph-missing-')); });
    after(() => { rmSync(dir, { recursive: true, force: true }); });

    it('names the missing path and the error code', () => {
      const missing = join(dir, 'epic-nope.md');
      const r = run([missing]);
      assert.equal(r.code, 2);
      assert.equal(r.out, '');
      assert.equal(r.err, `cannot read ${missing}: ENOENT\n`);
    });

    it('exits 2 also with --json (not a JSON verdict)', () => {
      const r = run(['--json', join(dir, 'epic-nope.md')]);
      assert.equal(r.code, 2);
      assert.equal(r.out, '');
    });

    it('exits 2 when the path is a directory', () => {
      const r = run([dir]);
      assert.equal(r.code, 2);
      assert.equal(r.out, '');
      assert.equal(r.err, `cannot read ${dir}: EISDIR\n`);
    });
  });
});

// ─── Pinned edge cases: each block below fixes one behaviour that a mutation of the checker used
// to leave unnoticed. Expected texts are literal; fixtures are synthetic, one folder per case.

const TWO_LEVEL_DIAGRAM = (slug) => [
  `epic: ${slug}.md - 2 plans, 2 levels`,
  '',
  'Level 1',
  '  * plan-alpha Foundation',
  '      |',
  '      v',
  'Level 2',
  '  * plan-beta Build   <- depends-on plan-alpha',
  '',
  'epic: converges (valid graph, single leaf).',
  '',
].join('\n');

const NO_TABLE_LINE = 'problem: summary table missing or unrecognized (expected a "## Summary table" heading with columns | # | Plan | Status | Date |)\n';

describe('node headings: what is and is not a node', () => {
  it('ignores a title inside a ~~~ fence, like one inside a ``` fence', () => {
    const r = run([epicFile('tilde-fence', 'epic-tilde')]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.out, TWO_LEVEL_DIAGRAM('epic-tilde'));
  });

  it('reads only levels 2 to 4: a level 1 or level 5 "plan-x - title" heading is plain text', () => {
    const r = run([epicFile('heading-levels', 'epic-levels')]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.out, TWO_LEVEL_DIAGRAM('epic-levels'));
    assert.deepEqual(json('heading-levels', 'epic-levels').nodes.map((n) => n['id']), ['plan-alpha', 'plan-beta']);
  });

  it('keeps the first meta comment under a node and ignores the next ones', () => {
    // plan-beta carries "depends-on=plan-alpha" then "depends-on=none, parallel-group=late".
    const j = json('meta-first-wins', 'epic-meta');
    assert.equal(j.ok, true);
    assert.deepEqual(j.nodes[1]['dependsOn'], ['plan-alpha']);
    assert.equal(j.nodes[1]['group'], null);
    assert.deepEqual(j.levels, [['plan-alpha'], ['plan-beta']]);
  });

  it('reports a node listed twice once as "duplicate id" and judges its plan once', () => {
    const r = run([epicFile('node-duplicate', 'epic-dup-node')]);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, [
      'warning: plan-beta: the plan has no "status:" field, row not checked',
      'problem: plan-beta: duplicate id',
      'problem: plan-beta: the plan claims epic "epic-elsewhere" (expected "epic-dup-node")',
      '',
    ].join('\n'));
  });

  it('reports the missing plan of a node listed twice once', () => {
    const r = run([epicFile('node-duplicate-missing', 'epic-dup-missing')]);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, [
      'problem: plan-beta: duplicate id',
      'problem: plan-beta: plan not found (expected ../plans/plan-beta.md relative to the epic file)',
      '',
    ].join('\n'));
  });

  it('gives both occurrences of a duplicated node the same plan in --json', () => {
    const j = json('node-duplicate', 'epic-dup-node');
    assert.equal(j.ok, false);
    assert.deepEqual(j.nodes.map((n) => n['title']), ['Foundation', 'Build', 'Build again']);
    assert.deepEqual(j.nodes[1]['plan'], { exists: true, status: null, epic: 'epic-elsewhere' });
    assert.deepEqual(j.nodes[2]['plan'], { exists: true, status: null, epic: 'epic-elsewhere' });
    assert.deepEqual(j.problems, [
      'plan-beta: duplicate id',
      'plan-beta: the plan claims epic "epic-elsewhere" (expected "epic-dup-node")',
    ]);
  });
});

describe('the summary table: where it starts, where it stops', () => {
  it('flags a row repeated three times as duplicated once, not once per extra copy', () => {
    assert.equal(problemsOf('row-triplicate', 'epic-row-triple'), 'problem: summary table row "plan-beta": duplicated\n');
  });

  it('does not recognise a table without its "|---|" separator line', () => {
    assert.equal(problemsOf('table-no-separator', 'epic-no-sep'), NO_TABLE_LINE);
  });

  it('does not recognise a second line that has only pipes and spaces and no dash', () => {
    assert.equal(problemsOf('table-blank-separator', 'epic-blank-sep'), NO_TABLE_LINE);
  });

  it('stops the table at the next heading: a table of a later section is not a row', () => {
    // After "## Notes" a table lists plan-ghost (no node) and repeats plan-alpha: neither may count.
    const r = run([epicFile('table-later-section', 'epic-later-table')]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.out, TWO_LEVEL_DIAGRAM('epic-later-table'));
    assert.deepEqual(json('table-later-section', 'epic-later-table').progress, { total: 2, done: 1, inProgress: 0 });
  });

  it('reads the first "## Summary table" only: a second heading and its table are ignored', () => {
    const r = run([epicFile('table-second-heading', 'epic-two-tables')]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.out, TWO_LEVEL_DIAGRAM('epic-two-tables'));
  });
});

describe('plan frontmatter: what is read from a plan', () => {
  it('reads quoted values like unquoted ones (double or single quotes)', () => {
    const j = json('frontmatter-quotes', 'epic-quoted');
    assert.equal(j.ok, true);
    assert.deepEqual(j.problems, []);
    assert.deepEqual(j.nodes[0]['plan'], { exists: true, status: 'done', epic: 'epic-quoted' });
    assert.deepEqual(j.nodes[1]['plan'], { exists: true, status: 'in-progress', epic: 'epic-quoted' });
    assert.deepEqual(j.progress, { total: 2, done: 1, inProgress: 1 });
  });

  it('warns about a plan without "status:" and still exits 0, its row unchecked', () => {
    // The row of plan-beta says "done" while the plan has no status: nothing to compare it with.
    const r = run([epicFile('status-missing', 'epic-no-status')]);
    assert.equal(r.code, 0);
    assert.equal(r.err, 'warning: plan-beta: the plan has no "status:" field, row not checked\n');
    assert.equal(r.out, TWO_LEVEL_DIAGRAM('epic-no-status'));
  });

  it('reads the frontmatter only: "status:" and "epic:" lines in the body do not count', () => {
    // plan-alpha has "status: done" in its body (row says todo), plan-beta has "epic: epic-body" in its body.
    const r = run([epicFile('frontmatter-only', 'epic-body')]);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, [
      'warning: plan-alpha: the plan has no "status:" field, row not checked',
      'problem: plan-beta: the plan has no "epic:" field (expected "epic: epic-body")',
      '',
    ].join('\n'));
  });
});

describe('--check: which files of docs/epics and docs/plans are swept', () => {
  it('sweeps only epic-*.md and plan-*.md: a stray readme or notes file changes nothing', () => {
    // docs/epics holds epic-main.md next to a readme and a notes file that are not epics;
    // docs/plans holds two plans and a notes file whose "epic: epic-bogus" must not be read.
    const r = run(['--check', '--root', caseDir('check-stray-files')]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.out, 'check: OK - 1 epic(s) valid, 2 plan(s) checked for reverse reciprocity.\n');
  });
});

describe('--check: a root that cannot be read exits 2', () => {
  let dir;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'epic-graph-root-'));
    writeFileSync(join(dir, 'plain-file'), 'not a folder\n');
    mkdirSync(join(dir, 'bare-folder'));
  });
  after(() => { rmSync(dir, { recursive: true, force: true }); });

  it('names a root that does not exist, with ENOENT', () => {
    const root = join(dir, 'no-such-folder');
    const r = run(['--check', '--root', root]);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.equal(r.err, `cannot read ${root}: ENOENT\n`);
  });

  it('names a root that is a file, with ENOTDIR', () => {
    const root = join(dir, 'plain-file');
    const r = run(['--check', '--root', root]);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.equal(r.err, `cannot read ${root}: ENOTDIR\n`);
  });

  it('still accepts an existing folder that has no docs/epics', () => {
    const r = run(['--check', '--root', join(dir, 'bare-folder')]);
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.equal(r.out, 'check: OK - 0 epic(s) valid, 0 plan(s) checked for reverse reciprocity.\n');
  });
});

describe('usage: option combinations that are refused', () => {
  const USAGE_TEXT = [
    'usage: node scripts/epic-graph.mjs [--json] <epic.md>',
    '       node scripts/epic-graph.mjs --check [--root <dir>]',
    '',
  ].join('\n');
  const linear = () => epicFile('valid-linear', 'epic-linear');
  const refused = {
    '--check with --json': ['--check', '--json'],
    '--check with an epic file': ['--check', linear()],
    '--root without --check': ['--root', caseDir('valid-linear'), linear()],
    '--root whose value looks like an option': ['--check', '--root', '--json'],
  };
  for (const [label, args] of Object.entries(refused)) {
    it(`refuses ${label}`, () => {
      const r = run(args);
      assert.equal(r.code, 2);
      assert.equal(r.out, '');
      assert.equal(r.err, USAGE_TEXT);
    });
  }
});
