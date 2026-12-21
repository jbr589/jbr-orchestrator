// Judges of the provisioning of one worktree by launches that run at the same moment.
//
// Two launches inspect the worktree, both see a target absent, both plan to write it: the second write meets the file of the
// first. That is not an error when the file has the bytes we would write; a file with other bytes is never overwritten, and a
// reader never sees a file that is only half written. The disk layer is judged directly (the plan is data), with the
// concurrent launch played by a write between the inspection and the application.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { planProvision } from '../scripts/lib/provision-core.mjs';
import { applyPlan, inspectTargets } from '../scripts/lib/provision-io.mjs';

const PATH = '.claude/agents/architect.md';
const OTHER = '.claude/commands/ask.md';
const WANT = new Map([[PATH, Buffer.from('the tool agent\n')], [OTHER, Buffer.from('the tool command\n')]]);

const world = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'provision-race-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, 'wt');
  const exclude = { file: join(root, 'common', 'info', 'exclude'), text: null };
  mkdirSync(worktree, { recursive: true });
  return { worktree, exclude };
};
const plan = (worktree, exclude) => planProvision({
  files: [...WANT.keys()].sort(), facts: inspectTargets(worktree, [...WANT.keys()].sort(), WANT, new Set()), excludeText: exclude.text,
});
const concurrentWrite = (worktree, path, text) => {
  mkdirSync(join(worktree, path, '..'), { recursive: true });
  writeFileSync(join(worktree, path), text);
};
const leftovers = (worktree) => readdirSync(join(worktree, '.claude'), { recursive: true }).filter((name) => name.endsWith('.tmp'));

describe('provisioning: launches on the same worktree at the same moment', () => {
  it('treats a target that a concurrent launch created with the same bytes as done, not as an error', (t) => {
    const { worktree, exclude } = world(t);
    const planned = plan(worktree, exclude);
    assert.deepEqual(planned.writes.sort(), [OTHER, PATH].sort());
    concurrentWrite(worktree, PATH, WANT.get(PATH));
    const result = applyPlan({ worktree, plan: planned, want: WANT, exclude });
    assert.deepEqual([result.written, result.same, result.differing], [[OTHER], [PATH], []]);
    assert.equal(readFileSync(join(worktree, PATH), 'utf8'), 'the tool agent\n');
    assert.equal(readFileSync(join(worktree, OTHER), 'utf8'), 'the tool command\n');
    assert.deepEqual(leftovers(worktree), [], 'no staging file is left behind');
  });

  it('never overwrites a target that a concurrent launch created with other bytes, and says which one', (t) => {
    const { worktree, exclude } = world(t);
    const planned = plan(worktree, exclude);
    concurrentWrite(worktree, PATH, 'a team file\n');
    const result = applyPlan({ worktree, plan: planned, want: WANT, exclude });
    assert.deepEqual([result.written, result.same, result.differing], [[OTHER], [], [PATH]]);
    assert.equal(readFileSync(join(worktree, PATH), 'utf8'), 'a team file\n');
    assert.deepEqual(leftovers(worktree), []);
  });

  it('never writes through a symbolic link that a concurrent launch put at the target: the link is left alone and named', (t) => {
    const { worktree, exclude } = world(t);
    const planned = plan(worktree, exclude);
    mkdirSync(join(worktree, '.claude', 'agents'), { recursive: true });
    symlinkSync(join(worktree, 'elsewhere.md'), join(worktree, PATH));
    const result = applyPlan({ worktree, plan: planned, want: WANT, exclude });
    assert.deepEqual([result.written, result.same, result.differing], [[OTHER], [], [PATH]]);
    assert.equal(existsSync(join(worktree, 'elsewhere.md')), false, 'nothing was written through the link');
  });

  it('still creates every target of a plain run, with the bytes of the tool, and a second application finds them all the same', (t) => {
    const { worktree, exclude } = world(t);
    const planned = plan(worktree, exclude);
    const first = applyPlan({ worktree, plan: planned, want: WANT, exclude });
    assert.deepEqual(first.written.sort(), [OTHER, PATH].sort());
    const second = applyPlan({ worktree, plan: planned, want: WANT, exclude });
    assert.deepEqual([second.written, second.same.sort()], [[], [OTHER, PATH].sort()]);
  });

  it('adds an exclusion line once when a concurrent launch added it since the plan was made', (t) => {
    const { worktree, exclude } = world(t);
    const planned = plan(worktree, exclude);
    applyPlan({ worktree, plan: planned, want: WANT, exclude });
    applyPlan({ worktree, plan: planned, want: WANT, exclude });
    const lines = readFileSync(exclude.file, 'utf8').split('\n').filter(Boolean);
    assert.equal(new Set(lines).size, lines.length, `no duplicated line: ${JSON.stringify(lines)}`);
  });
});
