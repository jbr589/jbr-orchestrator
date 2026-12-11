// Byte witness of scripts/plan-graph.mjs: for each of the plan fixtures, stdout, stderr and the exit
// code of the default mode and of --json, written out as literals. They were recorded on the script
// as it stood before the epic checker was added; the test pins them so that any later change to
// the plan graph (for instance a new option of `analyze`) must leave the output of plans identical
// to the byte. The existing tests of plan-graph.test.mjs match patterns, not whole outputs.
//
// Nothing machine dependent: the default mode prints the basename of the file, never a path.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/plan-graph.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

function run(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const WITNESS = {
  'bad-tier': {
    text: {
      code: 1,
      out: '',
      err: 'problem: phase-1: tier "turbo" is not one of fast|standard|deep|inherit\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"turbo","dependsOn":[],"group":null},{"id":"phase-2","title":"Build","agent":"engineer","tier":"standard","dependsOn":["phase-1"],"group":null}],"levels":[],"problems":["phase-1: tier \\"turbo\\" is not one of fast|standard|deep|inherit"]}\n',
      err: '',
    },
  },
  'cycle': {
    text: {
      code: 1,
      out: '',
      err: 'problem: cycle (phases on or behind it): phase-2, phase-3\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Chicken","agent":"engineer","tier":"standard","dependsOn":["phase-1","phase-3"],"group":null},{"id":"phase-3","title":"Egg","agent":"engineer","tier":"standard","dependsOn":["phase-2"],"group":null}],"levels":[],"problems":["cycle (phases on or behind it): phase-2, phase-3"]}\n',
      err: '',
    },
  },
  'duplicate-id': {
    text: {
      code: 1,
      out: '',
      err: 'problem: phase-2: duplicate id\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Build","agent":"engineer","tier":"standard","dependsOn":["phase-1"],"group":null},{"id":"phase-2","title":"Build again","agent":"engineer","tier":"standard","dependsOn":["phase-1"],"group":null},{"id":"phase-3","title":"Close","agent":"reviewer","tier":"standard","dependsOn":["phase-2"],"group":null}],"levels":[],"problems":["phase-2: duplicate id"]}\n',
      err: '',
    },
  },
  'fenced': {
    text: {
      code: 0,
      out: [
        'plan: fenced.agent.md - 2 phases, 2 levels',
        '',
        'Level 1',
        '  * phase-1 [scout, fast] Setup',
        '      |',
        '      v',
        'Level 2',
        '  * phase-2 [engineer, standard] Build   <- depends-on phase-1',
        '',
        'plan: converges (valid graph, single leaf).',
      ].join('\n') + '\n',
      err: '',
    },
    json: {
      code: 0,
      out: '{"ok":true,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Build","agent":"engineer","tier":"standard","dependsOn":["phase-1"],"group":null}],"levels":[["phase-1"],["phase-2"]],"problems":[]}\n',
      err: '',
    },
  },
  'inconsistent-group': {
    text: {
      code: 1,
      out: '',
      err: 'problem: parallel group g: members have different depends-on (phase-2, phase-3)\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Left","agent":"engineer","tier":"standard","dependsOn":["phase-1"],"group":"g"},{"id":"phase-3","title":"Right","agent":"engineer","tier":"standard","dependsOn":[],"group":"g"},{"id":"phase-4","title":"Merge","agent":"reviewer","tier":"standard","dependsOn":["phase-2","phase-3"],"group":null}],"levels":[],"problems":["parallel group g: members have different depends-on (phase-2, phase-3)"]}\n',
      err: '',
    },
  },
  'linear': {
    text: {
      code: 0,
      out: [
        'plan: linear.agent.md - 3 phases, 3 levels',
        '',
        'Level 1',
        '  * phase-1 [scout, fast] Setup',
        '      |',
        '      v',
        'Level 2',
        '  * phase-2 [engineer, standard] Build   <- depends-on phase-1',
        '      |',
        '      v',
        'Level 3',
        '  * phase-3 [reviewer, deep] Review   <- depends-on phase-2',
        '',
        'plan: converges (valid graph, single leaf).',
      ].join('\n') + '\n',
      err: '',
    },
    json: {
      code: 0,
      out: '{"ok":true,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Build","agent":"engineer","tier":"standard","dependsOn":["phase-1"],"group":null},{"id":"phase-3","title":"Review","agent":"reviewer","tier":"deep","dependsOn":["phase-2"],"group":null}],"levels":[["phase-1"],["phase-2"],["phase-3"]],"problems":[]}\n',
      err: '',
    },
  },
  'no-agent-line': {
    text: {
      code: 1,
      out: '',
      err: 'problem: phase-2: missing or malformed "**Agent** : <role> (tier <t>)" line\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Build","agent":null,"tier":null,"dependsOn":["phase-1"],"group":null}],"levels":[],"problems":["phase-2: missing or malformed \\"**Agent** : <role> (tier <t>)\\" line"]}\n',
      err: '',
    },
  },
  'no-depends-on': {
    text: {
      code: 1,
      out: '',
      err: 'problem: phase-1: missing depends-on in the meta comment\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null}],"levels":[],"problems":["phase-1: missing depends-on in the meta comment"]}\n',
      err: '',
    },
  },
  'no-meta': {
    text: {
      code: 1,
      out: '',
      err: [
        'problem: phase-2: missing meta comment',
        'problem: graph must converge to exactly one leaf, found 2: phase-1, phase-2',
      ].join('\n') + '\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Build","agent":"engineer","tier":"standard","dependsOn":[],"group":null}],"levels":[],"problems":["phase-2: missing meta comment","graph must converge to exactly one leaf, found 2: phase-1, phase-2"]}\n',
      err: '',
    },
  },
  'no-phase': {
    text: {
      code: 1,
      out: '',
      err: 'problem: no phase found (expected "## Phase <N> - <title>" headings)\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[],"levels":[],"problems":["no phase found (expected \\"## Phase <N> - <title>\\" headings)"]}\n',
      err: '',
    },
  },
  'parallel': {
    text: {
      code: 0,
      out: [
        'plan: parallel.agent.md - 4 phases, 3 levels',
        '',
        'Level 1',
        '  * phase-1 [scout, fast] Setup',
        '      |',
        '      v',
        'Level 2 (2 parallel phases)',
        '  * phase-2 [engineer, standard] Left   <- depends-on phase-1',
        '  * phase-3 [test, inherit] Right   <- depends-on phase-1',
        '      |',
        '      v',
        'Level 3',
        '  * phase-4 [reviewer, standard] Merge   <- depends-on phase-2, phase-3',
        '',
        'plan: converges (valid graph, single leaf).',
      ].join('\n') + '\n',
      err: '',
    },
    json: {
      code: 0,
      out: '{"ok":true,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Left","agent":"engineer","tier":"standard","dependsOn":["phase-1"],"group":"a"},{"id":"phase-3","title":"Right","agent":"test","tier":"inherit","dependsOn":["phase-1"],"group":"a"},{"id":"phase-4","title":"Merge","agent":"reviewer","tier":"standard","dependsOn":["phase-2","phase-3"],"group":null}],"levels":[["phase-1"],["phase-2","phase-3"],["phase-4"]],"problems":[]}\n',
      err: '',
    },
  },
  'self-dependency': {
    text: {
      code: 1,
      out: '',
      err: 'problem: phase-2: self-dependency\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Build","agent":"engineer","tier":"standard","dependsOn":["phase-1","phase-2"],"group":null}],"levels":[],"problems":["phase-2: self-dependency"]}\n',
      err: '',
    },
  },
  'two-leaves': {
    text: {
      code: 1,
      out: '',
      err: 'problem: graph must converge to exactly one leaf, found 2: phase-2, phase-3\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Left","agent":"engineer","tier":"standard","dependsOn":["phase-1"],"group":null},{"id":"phase-3","title":"Right","agent":"engineer","tier":"standard","dependsOn":["phase-1"],"group":null}],"levels":[],"problems":["graph must converge to exactly one leaf, found 2: phase-2, phase-3"]}\n',
      err: '',
    },
  },
  'unknown-dependency': {
    text: {
      code: 1,
      out: '',
      err: 'problem: phase-2: unknown dependency phase-7\n',
    },
    json: {
      code: 0,
      out: '{"ok":false,"phases":[{"id":"phase-1","title":"Setup","agent":"scout","tier":"fast","dependsOn":[],"group":null},{"id":"phase-2","title":"Build","agent":"engineer","tier":"standard","dependsOn":["phase-1","phase-7"],"group":null}],"levels":[],"problems":["phase-2: unknown dependency phase-7"]}\n',
      err: '',
    },
  },
};

describe('plan-graph output, byte for byte', () => {
  it('covers every plan fixture of the folder, no more and no fewer', () => {
    const onDisk = readdirSync(FIXTURES).filter((f) => f.endsWith('.agent.md')).map((f) => f.replace('.agent.md', '')).sort();
    assert.deepEqual(Object.keys(WITNESS).sort(), onDisk);
    assert.equal(onDisk.length, 14);
  });

  for (const [name, expected] of Object.entries(WITNESS)) {
    it(`${name}: default mode`, () => {
      assert.deepEqual(run([`${FIXTURES}${name}.agent.md`]), expected.text);
    });
    it(`${name}: --json`, () => {
      assert.deepEqual(run(['--json', `${FIXTURES}${name}.agent.md`]), expected.json);
    });
  }
});
