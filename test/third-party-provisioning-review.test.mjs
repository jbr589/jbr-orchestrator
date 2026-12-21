// Judges added after the review of the provisioning of a third-party worktree (see third-party-provisioning.test.mjs).
//
//   P1  a file that git tracks but that the worktree does not have (deleted, sparse checkout, skip-worktree) is never written
//       back with the bytes of the tool: it is skipped, with a warning that names it
//   S   the repository of the tool itself is never provisioned: it carries its commands and hooks already

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { disposeWorlds, launchArgs, makeLaunchWorld, pictureOf, said } from './fixtures/third-party/world.mjs';

after(disposeWorlds);

const COMMAND = '.claude/commands/ask-can-close.md';

describe('third-party repository: provisioning leaves what git tracks alone', () => {
  it('P1: a tracked file that is absent from the worktree is not written back, and a warning names it', () => {
    const w = makeLaunchWorld({ extra: { [COMMAND]: 'The team has its own ask-can-close.\n' } });
    rmSync(join(w.wt, COMMAND));
    assert.equal(w.status(w.wt), 'D .claude/commands/ask-can-close.md', 'fixture: the tracked file is deleted in the worktree');
    const r = w.run(launchArgs(w, { confirm: true }));
    assert.equal(r.code, 0, said(r));
    assert.ok(!existsSync(join(w.wt, COMMAND)), 'the tracked file was written back with the bytes of the tool');
    assert.equal(w.status(w.wt), 'D .claude/commands/ask-can-close.md', 'the worktree shows nothing more than the deletion');
    const warned = said(r).split('\n').filter((line) => line.startsWith('warning:') && line.includes('ask-can-close.md'));
    assert.ok(warned.length > 0, `no warning names the tracked file: ${said(r)}`);
    assert.ok(existsSync(join(w.wt, '.claude', 'commands', 'plan-run.md')), 'the other files are still provisioned');
    assert.ok(!(w.excludeText() ?? '').includes('ask-can-close.md'), 'no exclusion line for the skipped file');
  });
});

describe('third-party repository: the repository of the tool is never provisioned', () => {
  it('S: launch --confirm on a linked worktree of the tool repository writes nothing and prints no provisioning line', () => {
    const w = makeLaunchWorld({ asTool: true });
    const before = { picture: pictureOf(w.wt), exclude: w.excludeText(), status: w.status(w.wt) };
    const r = w.run(launchArgs(w, { confirm: true }));
    assert.equal(r.code, 0, said(r));
    assert.deepEqual(pictureOf(w.wt), before.picture, 'the worktree is as it was');
    assert.equal(w.excludeText(), before.exclude, 'the exclusion file is as it was');
    assert.equal(w.status(w.wt), before.status);
    assert.ok(!/would provision|provisioned|warning:/.test(said(r)), `a provisioning line was printed: ${said(r)}`);
  });
});
