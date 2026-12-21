// Shared fixture for close-after-merge judges: a bare "forge" remote, a primary clone and a linked worktree on `topic`.
// Same shape as the one in test/close-after-merge.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, host, jsonLines, mr, mrPath, project, registryEvent, response, scripts, writeArgs } from './forge-watch/r3.mjs';

export const sessionId = 'c0ffee00-1111-4111-8111-111111111111';
export const otherId = 'c0ffee01-2222-4222-8222-222222222222';
export const branch = 'topic';

export function setup(t, { remoteBase = 'stable', baseBranch, target = baseBranch ?? remoteBase, state = 'merged' } = {}) {
  const f = fixture(t);
  const remote = join(f.root, 'upstream');
  const repo = join(f.root, 'primary');
  const worktree = join(f.root, 'linked');
  const forgeUrl = `https://${host}/${project}.git`;
  const gitEnv = {
    ...f.env, GIT_AUTHOR_NAME: 'Test Author', GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Test Author', GIT_COMMITTER_EMAIL: 'test@example.test',
  };
  function git(cwd, ...args) {
    const result = spawnSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  }
  mkdirSync(remote);
  git(remote, 'init', '-b', remoteBase);
  writeFileSync(join(remote, '.gitignore'), 'node_modules/\ndist/\ntarget/\n.turbo/\ntmp/\nlocal-cache/\n');
  git(remote, 'add', '.gitignore');
  git(remote, 'commit', '-m', 'Initial commit');
  const original = git(remote, 'rev-parse', 'HEAD');
  if (baseBranch && baseBranch !== remoteBase) git(remote, 'branch', baseBranch);
  git(f.root, 'clone', remote, repo);
  git(repo, 'config', `url.${remote}.insteadOf`, forgeUrl);
  git(repo, 'remote', 'set-url', 'origin', forgeUrl);
  if (baseBranch && baseBranch !== remoteBase) git(repo, 'switch', baseBranch);
  if (baseBranch) {
    const config = join(repo, '.orchestrator', 'repository.json');
    jsonLines(config, [{ schemaVersion: 1, baseBranch }]);
    // Keep the main checkout clean while making the repository policy available.
    git(repo, 'config', 'core.excludesFile', join(f.root, 'clone-excludes'));
    writeFileSync(join(f.root, 'clone-excludes'), '/.orchestrator/repository.json\n');
  }
  git(repo, 'worktree', 'add', '-b', branch, worktree);
  git(remote, 'switch', baseBranch ?? remoteBase);
  writeFileSync(join(remote, 'integrated.txt'), 'new on the base\n');
  git(remote, 'add', 'integrated.txt');
  git(remote, 'commit', '-m', 'Advance base');
  const upstream = git(remote, 'rev-parse', 'HEAD');
  const change = {
    id: 700, iid: 7, state, source_branch: branch, target_branch: target, source_project_id: 1, target_project_id: 1,
    sha: original, diff_refs: { head_sha: original }, merge_commit_sha: state === 'merged' ? upstream : null,
    merged_at: state === 'merged' ? '2026-01-02T03:04:05.000Z' : null,
  };
  f.routes({
    [mrPath]: [response(mr(null, change))],
    [`${mrPath.split('/').slice(0, -1).join('/')}?*`]: [response([mr(null, change)])],
  });
  const harness = join(f.bin, 'claude');
  writeFileSync(harness, `#!${process.execPath}\nprocess.stdout.write('[]\\n');\n`, { mode: 0o755 });
  const launch = (name = 'WORK', id = sessionId, extra = {}) => registryEvent('launched', name, {
    sessionId: id, ref: id.slice(0, 8), harness: 'claude-code', repo, worktree, branch, ...extra,
  });
  const closed = (name = 'WORK', id = sessionId) => registryEvent('closed', name, {
    sessionId: id, ref: id.slice(0, 8), state: 'closed',
  });
  function run({ explicit = true, env = {} } = {}) {
    return f.run(['close-after-merge', '--change', '7', ...(explicit ? ['--repo', repo] : [])], {
      script: join(scripts, 'sessions.mjs'), cwd: explicit ? f.root : worktree,
      env: { MAGCC_SESSIONS_HARNESS_BIN: harness, MAGCC_SESSIONS_TEST: '1', ...env },
    });
  }
  const record = (...entries) => jsonLines(f.registry, entries);
  const head = () => git(repo, 'rev-parse', 'HEAD');
  const stillLinked = () => git(repo, 'worktree', 'list', '--porcelain').includes(`worktree ${worktree}`);
  return { ...f, repo, worktree, original, upstream, git, launch, closed, run, record, head, stillLinked };
}

export function refused(f, pattern, options) {
  const before = existsSync(f.registry) ? readFileSync(f.registry, 'utf8') : null;
  const result = f.run(options);
  assert.match(`${result.err}\n${result.out}`, pattern);
  assert.equal(result.code, 1, result.err);
  assert.ok(f.stillLinked());
  assert.equal(f.head(), f.original);
  assert.equal(existsSync(f.registry) ? readFileSync(f.registry, 'utf8') : null, before);
  assert.deepEqual(f.calls().filter(writeArgs), []);
}
