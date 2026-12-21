import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { caller, fixture, host, jsonLines, mr, mrPath, project, registryEvent, response, scripts, writeArgs } from './fixtures/forge-watch/r3.mjs';

const sessionId = 'c0ffee00-1111-4111-8111-111111111111';
const otherId = 'c0ffee01-2222-4222-8222-222222222222';
const branch = 'topic';

function setup(t, { remoteBase = 'stable', baseBranch, target = baseBranch ?? remoteBase, state = 'merged' } = {}) {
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

function refused(f, pattern, options) {
  const before = existsSync(f.registry) ? readFileSync(f.registry, 'utf8') : null;
  const result = f.run(options);
  assert.match(`${result.err}\n${result.out}`, pattern);
  assert.equal(result.code, 1, result.err);
  assert.ok(f.stillLinked());
  assert.equal(f.head(), f.original);
  assert.equal(existsSync(f.registry) ? readFileSync(f.registry, 'utf8') : null, before);
  assert.deepEqual(f.calls().filter(writeArgs), []);
}

test('close-after-merge refuses an open change even though the worktree tip is integrated', (t) => {
  const f = setup(t, { state: 'opened' });
  f.record(f.launch(), f.closed());
  refused(f, /not[- ]merged|change[- ]open/i);
});

for (const [label, config] of [
  ['configured baseBranch', { baseBranch: 'release/stable', target: 'stable' }],
  ['remote HEAD', { remoteBase: 'stable', target: 'main' }],
]) {
  test(`close-after-merge refuses a merge to another branch than ${label}`, (t) => {
    const f = setup(t, config);
    f.record(f.launch(), f.closed());
    refused(f, /target|base branch|base-branch/i);
  });
}

test('close-after-merge returns nothing closed without cleaning if no session matches', (t) => {
  const f = setup(t);
  const result = f.run();
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /nothing closed/i);
  assert.ok(f.stillLinked());
  assert.equal(f.head(), f.original);
  assert.equal(existsSync(f.registry), false);
  assert.deepEqual(f.calls().filter(writeArgs), []);
});

test('close-after-merge refuses ambiguous sessions on the same source branch', (t) => {
  const f = setup(t);
  f.record(f.launch(), f.launch('OTHER', otherId));
  refused(f, /ambigu/i);
});

test('close-after-merge refuses a worktree used by a different open session', (t) => {
  const f = setup(t);
  f.record(f.launch(), f.closed(), f.launch('OTHER', otherId, { branch: 'another-task' }));
  refused(f, /worktree[- ]shared|worktree.*(?:used|open|another)/i);
});

for (const [label, identity] of [['the current session', 'caller'], ['the orchestrator session', 'orchestrator']]) {
  test(`close-after-merge refuses ${label}, even when recorded closed`, (t) => {
    const f = setup(t);
    f.record(f.launch('WORK', caller), f.closed('WORK', caller),
      ...(identity === 'orchestrator' ? [registryEvent('orchestrator', 'WORK', { sessionId: caller })] : []));
    refused(f, /\bself\b|current session|orchestrat/i, identity === 'caller' ? { env: { CLAUDE_CODE_SESSION_ID: caller } } : {});
  });
}

function createFile(worktree, relative) {
  const file = join(worktree, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'fixture\n');
}

test('close-after-merge tolerates reconstructible ignored folders and updates a clean base checkout by fast-forward', (t) => {
  const f = setup(t, { baseBranch: 'release/stable' });
  f.record(f.launch(), f.closed());
  for (const dir of ['node_modules', 'dist', 'target', '.turbo']) {
    createFile(f.worktree, `${dir}/data`);
    createFile(f.worktree, `nested/deeper/${dir}/data`);
  }
  createFile(f.worktree, 'tmp/cache/data');
  const result = f.run();
  assert.equal(result.code, 0, `${result.err}\n${result.out}`);
  assert.equal(f.stillLinked(), false);
  assert.equal(existsSync(f.worktree), false);
  assert.equal(f.head(), f.upstream, 'the checked-out base fast-forwarded to the remote tip');
  assert.equal(f.git(f.repo, 'branch', '--show-current'), 'release/stable');
});

for (const dir of ['nested/tmp', 'local-cache']) {
  test(`close-after-merge refuses unapproved ignored data under ${dir}`, (t) => {
    const f = setup(t);
    f.record(f.launch(), f.closed());
    createFile(f.worktree, `${dir}/data`);
    refused(f, new RegExp(dir.replace('/', '\\/')));
    assert.equal(readFileSync(join(f.worktree, dir, 'data'), 'utf8'), 'fixture\n');
  });
}

for (const [label, prepare] of [
  ['dirty base checkout', (f) => createFile(f.repo, 'local-notes.txt')],
  ['clean checkout on another branch', (f) => f.git(f.repo, 'switch', '-c', 'other')],
]) {
  test(`close-after-merge cleans a closed linked session without pulling a ${label}`, (t) => {
    const f = setup(t);
    f.record(f.launch(), f.closed());
    prepare(f);
    const before = f.git(f.repo, 'status', '--porcelain', '--branch').split('\n').filter((line) => !line.startsWith('## '));
    const beforeBranch = f.git(f.repo, 'branch', '--show-current');
    const result = f.run();
    assert.equal(result.code, 0, `${result.err}\n${result.out}`);
    assert.equal(f.stillLinked(), false);
    assert.equal(f.head(), f.original);
    assert.equal(f.git(f.repo, 'branch', '--show-current'), beforeBranch);
    assert.deepEqual(f.git(f.repo, 'status', '--porcelain', '--branch').split('\n').filter((line) => !line.startsWith('## ')), before);
  });
}

test('close-after-merge infers the repository from the linked checkout when --repo is absent', (t) => {
  const f = setup(t);
  const result = f.run({ explicit: false });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /nothing closed/i);
  assert.ok(f.calls().some((args) => args.includes(mrPath)));
});
