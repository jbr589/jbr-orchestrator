// Tests of scripts/plan-graph.mjs, driven through its command line (the public contract):
// exit codes, stdout/stderr, and the shape of the --json object.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/plan-graph.mjs', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}.agent.md`, import.meta.url));

function run(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Run with --json on a fixture; the exit code must be 0 whatever `ok` says. */
function json(name) {
  const r = run('--json', fixture(name));
  assert.equal(r.code, 0, `--json must exit 0, stderr: ${r.err}`);
  assert.equal(r.err, '', '--json writes nothing on stderr');
  return JSON.parse(r.out);
}

describe('valid plans', () => {
  it('prints a linear plan as one phase per level, exit 0', () => {
    const r = run(fixture('linear'));
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.match(r.out, /3 phases, 3 levels/);
    assert.match(r.out, /Level 1\n {2}\* phase-1 \[scout, fast\] Setup/);
    assert.match(r.out, /Level 3\n {2}\* phase-3 \[reviewer, deep\] Review {3}<- depends-on phase-2/);
    assert.match(r.out, /converges/);
  });

  it('computes the levels of a linear plan', () => {
    const j = json('linear');
    assert.equal(j.ok, true);
    assert.deepEqual(j.levels, [['phase-1'], ['phase-2'], ['phase-3']]);
    assert.deepEqual(j.problems, []);
  });

  it('puts two phases with the same dependencies on the same level', () => {
    const j = json('parallel');
    assert.equal(j.ok, true);
    assert.deepEqual(j.levels, [['phase-1'], ['phase-2', 'phase-3'], ['phase-4']]);
    const r = run(fixture('parallel'));
    assert.match(r.out, /Level 2 \(2 parallel phases\)/);
  });

  it('reads a comma list of dependencies as several ids, not as a key', () => {
    const merge = json('parallel').phases.find((p) => p.id === 'phase-4');
    assert.deepEqual(merge.dependsOn, ['phase-2', 'phase-3']);
  });

  it('exposes every phase in file order with the documented fields', () => {
    const j = json('parallel');
    assert.deepEqual(Object.keys(j).sort(), ['levels', 'ok', 'phases', 'problems']);
    assert.deepEqual(j.phases.map((p) => p.id), ['phase-1', 'phase-2', 'phase-3', 'phase-4']);
    assert.deepEqual(j.phases[0], {
      id: 'phase-1', title: 'Setup', agent: 'scout', tier: 'fast', dependsOn: [], group: null,
    });
    assert.deepEqual(j.phases[2], {
      id: 'phase-3', title: 'Right', agent: 'test', tier: 'inherit', dependsOn: ['phase-1'], group: 'a',
    });
  });

  it('accepts hyphen, en dash and em dash in the heading', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-graph-dash-'));
    try {
      const phase = (n, dash, deps) =>
        `## Phase ${n} ${dash} Title ${n}\n<!-- meta: parallel-group=none, depends-on=${deps} -->\n**Agent** : engineer (tier standard).\n\n`;
      const file = join(dir, 'dashes.agent.md');
      writeFileSync(file, phase(1, '\u2014', 'none') + phase(2, '\u2013', 'phase-1') + phase(3, '-', 'phase-2'));
      const j = JSON.parse(run('--json', file).out);
      assert.equal(j.ok, true);
      assert.deepEqual(j.phases.map((p) => p.title), ['Title 1', 'Title 2', 'Title 3']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('also reads a file whose lines end with a lone carriage return', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-graph-cr-'));
    try {
      const file = join(dir, 'cr.agent.md');
      writeFileSync(file, readFileSync(fixture('linear'), 'utf8').replace(/\n/g, '\r'));
      const j = JSON.parse(run('--json', file).out);
      assert.equal(j.ok, true);
      assert.deepEqual(j.levels, [['phase-1'], ['phase-2'], ['phase-3']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores headings, meta comments and agent lines inside code fences', () => {
    const j = json('fenced');
    assert.equal(j.ok, true);
    assert.deepEqual(j.phases.map((p) => p.id), ['phase-1', 'phase-2']);
    assert.deepEqual(j.levels, [['phase-1'], ['phase-2']]);
  });

  it('gives the same result for a file with CRLF line endings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-graph-crlf-'));
    try {
      const lf = readFileSync(fixture('parallel'), 'utf8');
      assert.ok(!lf.includes('\r'), 'the fixture itself is LF');
      const file = join(dir, 'crlf.agent.md');
      writeFileSync(file, lf.replace(/\n/g, '\r\n'));
      const r = run('--json', file);
      assert.equal(r.code, 0);
      const j = JSON.parse(r.out);
      assert.equal(j.ok, true);
      assert.deepEqual(j.levels, [['phase-1'], ['phase-2', 'phase-3'], ['phase-4']]);
      assert.deepEqual(j.phases, json('parallel').phases, 'no stray carriage return in titles or ids');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('invalid plans (default mode)', () => {
  it('reports problems on stderr only, one "problem:" line each, exit 1', () => {
    const r = run(fixture('cycle'));
    assert.equal(r.code, 1);
    assert.equal(r.out, '', 'nothing on stdout when the plan is invalid');
    const lines = r.err.trim().split('\n');
    assert.ok(lines.length >= 1);
    for (const line of lines) assert.match(line, /^problem: /);
  });

  it('detects a cycle and names the phases on it', () => {
    const j = json('cycle');
    assert.equal(j.ok, false);
    assert.deepEqual(j.levels, [], 'no levels for an invalid plan');
    const cycle = j.problems.filter((p) => p.startsWith('cycle'));
    assert.equal(cycle.length, 1);
    assert.match(cycle[0], /phase-2/);
    assert.match(cycle[0], /phase-3/);
    assert.doesNotMatch(cycle[0], /phase-1/, 'a phase outside the cycle is not blamed');
  });

  it('detects a dependency on an unknown phase', () => {
    const j = json('unknown-dependency');
    assert.equal(j.ok, false);
    assert.deepEqual(j.problems, ['phase-2: unknown dependency phase-7']);
  });

  it('detects a self-dependency without calling it a cycle', () => {
    const j = json('self-dependency');
    assert.equal(j.ok, false);
    assert.deepEqual(j.problems, ['phase-2: self-dependency']);
  });

  it('detects a duplicated phase id and keeps both phases in the listing', () => {
    const j = json('duplicate-id');
    assert.equal(j.ok, false);
    assert.ok(j.problems.includes('phase-2: duplicate id'));
    assert.equal(j.phases.filter((p) => p.id === 'phase-2').length, 2);
  });

  it('detects a phase without meta comment', () => {
    const j = json('no-meta');
    assert.equal(j.ok, false);
    assert.ok(j.problems.some((p) => p.startsWith('phase-2:') && /missing meta comment/.test(p)));
  });

  it('detects a meta comment without depends-on', () => {
    const j = json('no-depends-on');
    assert.equal(j.ok, false);
    assert.ok(j.problems.some((p) => p.startsWith('phase-1:') && /missing depends-on/.test(p)));
  });

  it('detects a plan without any phase', () => {
    const j = json('no-phase');
    assert.equal(j.ok, false);
    assert.deepEqual(j.phases, []);
    assert.equal(j.problems.length, 1);
    assert.match(j.problems[0], /no phase found/);
  });

  it('detects a graph with two leaves', () => {
    const j = json('two-leaves');
    assert.equal(j.ok, false);
    assert.equal(j.problems.length, 1);
    assert.match(j.problems[0], /exactly one leaf, found 2: phase-2, phase-3/);
  });

  it('detects a parallel group whose members have different dependencies', () => {
    const j = json('inconsistent-group');
    assert.equal(j.ok, false);
    assert.equal(j.problems.length, 1);
    assert.match(j.problems[0], /parallel group g: members have different depends-on \(phase-2, phase-3\)/);
  });

  it('detects a missing Agent line and exposes agent and tier as null', () => {
    const j = json('no-agent-line');
    assert.equal(j.ok, false);
    assert.ok(j.problems.some((p) => p.startsWith('phase-2:') && /Agent/.test(p)));
    const phase2 = j.phases.find((p) => p.id === 'phase-2');
    assert.equal(phase2.agent, null);
    assert.equal(phase2.tier, null);
  });

  it('rejects a tier outside the closed vocabulary', () => {
    const j = json('bad-tier');
    assert.equal(j.ok, false);
    assert.equal(j.problems.length, 1);
    assert.match(j.problems[0], /^phase-1: tier "turbo" is not one of fast\|standard\|deep\|inherit$/);
  });
});

describe('--json', () => {
  it('exits 0 and prints exactly one JSON line even when the plan is invalid', () => {
    const r = run('--json', fixture('cycle'));
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.equal(r.out.trim().split('\n').length, 1);
    assert.equal(JSON.parse(r.out).ok, false);
  });

  it('has an empty problems list if and only if ok is true', () => {
    for (const name of ['linear', 'parallel', 'fenced']) {
      const j = json(name);
      assert.equal(j.ok, true, name);
      assert.deepEqual(j.problems, [], name);
      assert.ok(j.levels.length > 0, name);
    }
    for (const name of ['cycle', 'self-dependency', 'two-leaves', 'bad-tier', 'no-phase']) {
      const j = json(name);
      assert.equal(j.ok, false, name);
      assert.ok(j.problems.length > 0, name);
      assert.deepEqual(j.levels, [], name);
    }
  });

  it('accepts the flag after the file name as well', () => {
    const r = run(fixture('linear'), '--json');
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.out).ok, true);
  });
});

describe('usage and unreadable input (exit 2)', () => {
  it('fails with a usage message when no file is given', () => {
    const r = run();
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.match(r.err, /usage:/);
  });

  it('fails when only the --json flag is given', () => {
    const r = run('--json');
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
  });

  it('fails on an unknown option', () => {
    const r = run('--bogus', fixture('linear'));
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    assert.match(r.err, /usage:/);
  });

  it('fails when several files are given', () => {
    const r = run(fixture('linear'), fixture('parallel'));
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
  });

  describe('missing file', () => {
    let dir;
    before(() => { dir = mkdtempSync(join(tmpdir(), 'plan-graph-missing-')); });
    after(() => { rmSync(dir, { recursive: true, force: true }); });

    it('exits 2 with the path on stderr and nothing on stdout', () => {
      const missing = join(dir, 'nope.agent.md');
      const r = run(missing);
      assert.equal(r.code, 2);
      assert.equal(r.out, '');
      assert.ok(r.err.includes(missing));
    });

    it('exits 2 also with --json (not a JSON verdict)', () => {
      const r = run('--json', join(dir, 'nope.agent.md'));
      assert.equal(r.code, 2);
      assert.equal(r.out, '');
    });

    it('exits 2 when the path is a directory', () => {
      const r = run(dir);
      assert.equal(r.code, 2);
      assert.equal(r.out, '');
    });
  });
});
