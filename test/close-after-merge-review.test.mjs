// Judges added after an adversarial review of close-after-merge. Each one names the guard that it protects; it must
// turn red when that guard is removed.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { afterMergeDirtyPath } from '../scripts/lib/sessions-core.mjs';
import { refused, setup } from './fixtures/close-after-merge.mjs';

const hasBranch = (f, name) => f.git(f.repo, 'branch', '--list', name) !== '';

// Guard: the session tip must be an ancestor of the fetched base (merge-base --is-ancestor).
test('close-after-merge refuses a worktree tip that is not an ancestor of the base, keeping worktree and branch', (t) => {
  const f = setup(t);
  f.record(f.launch(), f.closed());
  writeFileSync(join(f.worktree, 'unintegrated.txt'), 'work that never reached the base\n');
  f.git(f.worktree, 'add', 'unintegrated.txt');
  f.git(f.worktree, 'commit', '-m', 'Unintegrated work');
  const tip = f.git(f.worktree, 'rev-parse', 'HEAD');
  const result = f.run();
  assert.match(`${result.err}\n${result.out}`, /not-integrated|facts-unreadable/);
  assert.equal(result.code, 1, result.err);
  assert.ok(f.stillLinked(), 'the worktree must stay');
  assert.ok(existsSync(join(f.worktree, 'unintegrated.txt')));
  assert.equal(f.git(f.worktree, 'rev-parse', 'HEAD'), tip);
  assert.ok(hasBranch(f, 'topic'), 'the branch must stay');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.original, 'the base checkout is untouched');
});

// Guard: the clean base checkout is only fast-forwarded (--ff-only), never merged.
test('close-after-merge leaves a diverged clean base checkout alone: no merge commit', (t) => {
  const f = setup(t);
  f.record(f.launch(), f.closed());
  f.git(f.repo, 'config', 'user.name', 'Test Author');
  f.git(f.repo, 'config', 'user.email', 'test@example.test');
  f.git(f.repo, 'commit', '--allow-empty', '-m', 'Local work that diverges from the remote base');
  const local = f.head();
  assert.equal(f.git(f.repo, 'status', '--porcelain'), '', 'the base checkout is clean');
  assert.equal(f.git(f.repo, 'branch', '--show-current'), 'stable');
  const result = f.run();
  assert.equal(result.code, 0, `${result.err}\n${result.out}`);
  assert.equal(f.stillLinked(), false, 'the cleaning itself went through');
  assert.equal(f.head(), local, 'the diverged base was not moved');
  assert.equal(f.git(f.repo, 'rev-list', '--merges', '--count', 'HEAD'), '0', 'no merge commit was created');
  assert.equal(f.git(f.repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 2, 'HEAD still has one parent');
  assert.match(result.err, /not be fast-forwarded|fast-forward/i, 'the skipped update is reported');
});

// Guard: the session branch is deleted unforced (`branch -d`). The tip is integrated into origin/stable, but the
// primary checkout sits on an unrelated orphan branch, so Git does not consider `topic` merged into HEAD.
test('close-after-merge never force-deletes a branch that Git considers unmerged', (t) => {
  const f = setup(t);
  f.record(f.launch(), f.closed());
  f.git(f.repo, 'config', 'user.name', 'Test Author');
  f.git(f.repo, 'config', 'user.email', 'test@example.test');
  f.git(f.repo, 'switch', '--orphan', 'unrelated');
  f.git(f.repo, 'commit', '--allow-empty', '-m', 'Unrelated root');
  assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
  const result = f.run();
  assert.equal(result.code, 1, `${result.err}\n${result.out}`);
  assert.match(`${result.err}\n${result.out}`, /partial-cleanup/);
  assert.equal(f.stillLinked(), false, 'the worktree removal itself went through');
  assert.ok(hasBranch(f, 'topic'), 'the branch is left in place: it is not deleted with -D');
  assert.equal(f.git(f.repo, 'branch', '--show-current'), 'unrelated');
});

// Guard: only the Git-reported trailing slash marks an ignored DIRECTORY; an ignored file with the same name is data.
test('close-after-merge refuses an ignored file named dist (no trailing slash)', (t) => {
  const f = setup(t);
  f.record(f.launch(), f.closed());
  writeFileSync(join(f.repo, '.git', 'info', 'exclude'), 'dist\n');
  writeFileSync(join(f.worktree, 'dist'), 'a file, not a build folder\n');
  assert.match(f.git(f.worktree, 'status', '--porcelain', '--ignored=matching'), /^!! dist$/m, 'the fixture ignores the file');
  refused(f, /worktree-dirty: dist/);
  assert.ok(existsSync(join(f.worktree, 'dist')));
});

test('afterMergeDirtyPath tolerates ignored reconstructible folders only, with the trailing slash', () => {
  const nul = (...entries) => `${entries.join('\0')}\0`;
  assert.equal(afterMergeDirtyPath(nul('!! dist/', '!! node_modules/', '!! target/', '!! .turbo/', '!! pkg/dist/', '!! tmp/')), null);
  assert.equal(afterMergeDirtyPath(''), null);
  for (const [entry, path] of [
    ['!! dist', 'dist'],
    ['!! node_modules', 'node_modules'],
    ['!! target', 'target'],
    ['!! .turbo', '.turbo'],
    ['!! pkg/dist', 'pkg/dist'],
    ['!! distx/', 'distx/'],
    ['!! mydist/', 'mydist/'],
    ['?? dist/', 'dist/'],
    [' M src/index.mjs', 'src/index.mjs'],
  ]) {
    assert.equal(afterMergeDirtyPath(nul('!! dist/', entry)), path, entry);
  }
});
