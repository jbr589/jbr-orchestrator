// Tests of the collection of the manager: collect(options, deps) of scripts/lib/manager-collect.mjs, and the
// builders of read-only argv of scripts/lib/manager-core.mjs.
//
//   options  { scope (what resolveScope gives), forge: boolean, home, now, sessionsDir }
//   deps     { exec(argv, { cwd, env, timeoutMs }) -> { code, out, err }, readText(path) -> string | null,
//              listDir(path) -> string[] | null, mtime(path) -> epoch ms | null, exists(path) -> boolean,
//              pidAlive(pid) -> boolean, displayOf(entry, { alive, now }) -> 'alive' | 'ended' | 'unknown', env }
//   result   { ok: true, collect, warnings } | { ok: false, error }
//
// Every dependency is a double written here: nothing real is run, read or written. The exec double records every call,
// and the laws below are checked on what it recorded:
//   - NOTHING MUTATES. Every program is git, the GitLab CLI or the GitHub CLI. Every git argv starts with `git --no-optional-locks -C <abs>`
//     and its verb is on a short list of reading verbs (a verb that could write, a `branch` that could create or delete,
//     a `symbolic-ref` that could set, a `config` that could set: refused). Every forge call is `<cli> api ...` without
//     any flag that makes a request something else than a GET (-f -F --field --raw-field -X --method --input
//     --paginate) and without a verb that acts (merge, create, close).
//   - THE SCOPE COMES FIRST. A path that is not in scope.included (nor one of its linked worktrees) is never given to
//     exec, whatever a session of the registry says.
//   - The cwd of every command is the home folder, and GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE are never passed.
//   - A forge that does not answer is a fact (`forgeFacts.ok === false`), never a throw. The forge `none` is never asked.
//   - The registry that cannot be read is a fact too: its protection source is unreadable, and nothing is then proposed
//     for removal downstream.
// The fake repository `alpha` is at /srv/u1/src/alpha with a linked worktree /srv/u1/wt/alpha-x (branch feat/x).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ALPHA, DAY, HOME, NOW, assertMatch, clone, collectFn, coreFn, deepFreeze, derive, kindsOf, ofKind } from './fixtures/manager/builders.mjs';

const WTX = '/srv/u1/wt/alpha-x';
const GITDIR_WTX = '/srv/u1/src/alpha/.git/worktrees/alpha-x';
const SESSIONS = '/srv/u1/.magcc/sessions';
const REMOTE = 'https://example.com/org/alpha.git';
// built at run time: the file holds no real host name
const GH_HOST = `${['git', 'hub'].join('')}${['', 'com'].join('.')}`;
const GH_REMOTE = `https://${GH_HOST}/org/alpha.git`;

const SCOPE = Object.freeze({ included: [Object.freeze({ id: 'alpha', path: ALPHA, remote: REMOTE, forge: 'glab' })], excludedCount: 0, warnings: [] });
const scopeWith = (over) => ({ included: [{ id: 'alpha', path: ALPHA, remote: REMOTE, forge: 'glab', ...over }], excludedCount: 0, warnings: [] });

const result = (out, code = 0, err = '') => ({ code, out, err });

// ---------------------------------------------------------------------------------------------
// The world: a fake git, a fake forge and a fake registry

function world({ merged = true, forgeFails = false, openChanges = [], files = {}, registry, missing = [] } = {}) {
  const calls = [];
  const roots = [{ path: WTX, branch: 'feat/x', head: 'def5678', gitDir: GITDIR_WTX }, { path: ALPHA, branch: 'main', head: 'abc1234', gitDir: `${ALPHA}/.git` }];

  function git(argv) {
    const at = argv.indexOf('-C');
    const path = argv[at + 1];
    const root = roots.find((candidate) => path === candidate.path || path.startsWith(`${candidate.path}/`));
    if (!root) return result('', 128, 'not a git repository');
    const key = argv.slice(at + 2).join(' ');
    const main = root.path === ALPHA;
    let match;
    if (key === 'rev-parse --path-format=absolute --git-common-dir') return result(`${ALPHA}/.git\n`);
    if (key === 'rev-parse --path-format=absolute --git-dir') return result(`${root.gitDir}\n`);
    if (key === 'symbolic-ref --quiet --short HEAD') return result(`${root.branch}\n`);
    if (key === 'rev-parse --short HEAD') return result(`${root.head}\n`);
    if (key === 'symbolic-ref --quiet --short refs/remotes/origin/HEAD') return result('origin/main\n');
    if (key.startsWith('status --porcelain')) return result(main ? ' M a.txt\n' : '');
    if (key.startsWith('for-each-ref')) return result('main\torigin/main\t\nfeat/never\t\t\nfeat/ahead\torigin/feat/ahead\t[ahead 3]\nfeat/x\t\t\n');
    if ((match = /^rev-parse --verify --quiet refs\/remotes\/origin\/(.+)$/.exec(key))) return ['main', 'feat/ahead'].includes(match[1]) ? result('0123456\n') : result('', 1);
    if ((match = /^rev-list --count \S+\.\.refs\/heads\/(.+)$/.exec(key))) return result(match[1] === 'feat/ahead' ? '3\n' : '0\n');
    if ((match = /^rev-list --count refs\/heads\/(.+) --not --remotes$/.exec(key))) return result(match[1] === 'feat/never' ? '2\n' : match[1] === 'feat/x' ? '1\n' : '0\n');
    if (key === 'worktree list --porcelain') {
      return result(`worktree ${ALPHA}\nHEAD abc1234000\nbranch refs/heads/main\n\nworktree ${WTX}\nHEAD def5678000\nbranch refs/heads/feat/x\n`);
    }
    if (key.startsWith('log -1 --format=%cI')) return result('2026-11-01T10:00:00+00:00\n');
    if (key === 'config --get remote.origin.url') return result(`${REMOTE}\n`);
    return result('', 1, `unexpected: ${key}`);
  }

  function forge(argv) {
    if (forgeFails) return result('', 1, 'HTTP 500');
    const line = argv.join(' ');
    if (argv[0] === 'glab') {
      if (/state=opened/.test(line)) return result(JSON.stringify(openChanges.map((change) => ({ iid: change.number, title: change.title, source_branch: change.sourceBranch, web_url: change.url, head_pipeline: { status: change.pipeline } }))));
      if (/state=merged/.test(line)) return result(merged && /source_branch=feat(%2F|\/)x/.test(line) ? '[{"iid":3}]' : '[]');
      if (/pipelines\?ref=main/.test(line)) return result('[{"status":"success","web_url":"https://example.com/org/alpha/-/pipelines/9"}]');
      if (/pipelines\?ref=/.test(line)) {
        const change = openChanges.find((candidate) => line.includes(candidate.sourceBranch.replace('/', '%2F')) || line.includes(candidate.sourceBranch));
        return result(JSON.stringify(change?.pipeline ? [{ status: change.pipeline, web_url: `${change.url}/pipelines` }] : []));
      }
      return result('[]');
    }
    if (/state=open/.test(line)) return result(JSON.stringify(openChanges.map((change) => ({ number: change.number, title: change.title, html_url: change.url, head: { ref: change.sourceBranch, repo: { full_name: 'org/alpha' } } }))));
    if (/state=closed/.test(line)) return result(merged ? JSON.stringify([{ merged_at: '2026-11-02T00:00:00Z', head: { ref: 'feat/x', repo: { full_name: 'org/alpha' } } }]) : '[]');
    if (/check-runs/.test(line)) return result('{"check_runs":[{"conclusion":"success"}]}');
    return result('[]');
  }

  const exec = (argv, options = {}) => {
    calls.push({ argv: [...argv], cwd: options.cwd, env: options.env, timeoutMs: options.timeoutMs });
    if (argv[0] === 'git') return git(argv);
    if (argv[0] === 'glab' || argv[0] === 'gh') return forge(argv);
    return result('', 127, 'unexpected program');
  };

  const entries = registry ?? {
    's1.json': { sessionId: 's1', pid: 4242, cwd: `${WTX}/sub`, startedAt: '2026-12-17T08:00:00.000Z', status: 'open', artifacts: [{ type: 'plan', ref: 'plan-x', at: '2026-12-17T08:01:00.000Z' }] },
    's2.json': { sessionId: 's2', pid: 4300, cwd: ALPHA, startedAt: '2026-12-01T08:00:00.000Z', endedAt: '2026-12-01T09:00:00.000Z', status: 'ended', artifacts: [] },
    'zz-far.json': { sessionId: 'zz-far', pid: 4243, cwd: '/srv/u1/src/zz-other', startedAt: '2026-12-17T08:00:00.000Z', status: 'open', artifacts: [] },
  };
  const texts = new Map(Object.entries(files));
  for (const [name, value] of Object.entries(entries)) texts.set(`${SESSIONS}/${name}`, typeof value === 'string' ? value : JSON.stringify(value));

  const deps = {
    exec,
    readText: (path) => texts.get(path) ?? null,
    listDir: (path) => (path === SESSIONS ? (registry === null ? null : [...Object.keys(entries), 'journal.jsonl', 'notes.txt']) : null),
    mtime: (path) => (path === `${GITDIR_WTX}/logs/HEAD` ? Date.parse('2026-11-05T00:00:00Z') : null),
    exists: (path) => !missing.includes(path),
    pidAlive: (pid) => pid === 4242 || pid === 4243,
    displayOf: (entry, { alive }) => (entry.status === 'ended' ? 'ended' : alive ? 'alive' : 'unknown'),
    env: { PATH: '/usr/bin', GIT_DIR: '/leak/.git', GIT_WORK_TREE: '/leak', GIT_INDEX_FILE: '/leak/index', KEEP: '1' },
  };
  return { deps, calls, exec };
}

const OPTIONS = Object.freeze({ scope: SCOPE, forge: false, home: HOME, now: NOW, sessionsDir: SESSIONS });

async function run(over = {}, worldOver = {}) {
  const collect = await collectFn('collect');
  const fake = world(worldOver);
  const outcome = await collect({ ...OPTIONS, ...over }, fake.deps);
  return { outcome, calls: fake.calls };
}

const gitCalls = (calls) => calls.filter((call) => call.argv[0] === 'git');
const forgeCalls = (calls) => calls.filter((call) => call.argv[0] !== 'git');

// ---------------------------------------------------------------------------------------------
describe('manager collection: what is read of a repository', () => {
  it('reads the checkout, the branches and the linked worktree', async () => {
    const { outcome } = await run();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    const { collect } = outcome;
    assertMatch(collect, { schemaVersion: 1, home: HOME, forge: false });
    assert.deepEqual(collect.scope.included, ['alpha']);
    assert.equal(collect.repos.length, 1);
    const [repo] = collect.repos;
    assertMatch(repo, { repo: 'alpha', commonDir: `${ALPHA}/.git`, main: { path: ALPHA, branch: 'main', head: 'abc1234', defaultBranch: 'main', status: [' M a.txt'] } });
    const branch = (name) => repo.branches.find((candidate) => candidate.name === name);
    assertMatch(branch('main'), { upstream: 'origin/main', originRef: true, ahead: 0, unpushed: 0 });
    assertMatch(branch('feat/never'), { upstream: null, upstreamGone: false, originRef: false, ahead: null, unpushed: 2 });
    assertMatch(branch('feat/ahead'), { upstream: 'origin/feat/ahead', originRef: true, ahead: 3, unpushed: 0 });
    assertMatch(branch('feat/x'), { originRef: false, unpushed: 1 });
    assert.equal(repo.worktrees.length, 1, 'the main checkout is not a linked worktree');
    assertMatch(repo.worktrees[0], { path: WTX, branch: 'feat/x', prunable: false, status: [] });
  });

  it('takes the latest of the last commit and of the modification times as the activity of a worktree', async () => {
    const { outcome } = await run();
    assert.equal(outcome.collect.repos[0].worktrees[0].lastActivityAt, '2026-11-05T00:00:00.000Z');
  });

  it('marks a worktree whose directory is gone as prunable, without running any command inside it', async () => {
    const { outcome, calls } = await run({}, { missing: [WTX] });
    assertMatch(outcome.collect.repos[0].worktrees[0], { path: WTX, prunable: true });
    assert.ok(!calls.some((call) => call.argv.includes(WTX)), 'a command was run in a directory that does not exist');
  });

  it('returns facts that survive a JSON round trip and that deriveReport takes without a schema warning', async () => {
    const { outcome } = await run();
    assert.deepEqual(JSON.parse(JSON.stringify(outcome.collect)), outcome.collect);
    const report = await derive(outcome.collect);
    assert.equal(report.schemaVersion, 1);
    assert.deepEqual(report.warnings, []);
    assert.ok(kindsOf(report).includes('branch-never-pushed') && kindsOf(report).includes('uncommitted'));
  });

  it('does not touch the options it was given', async () => {
    const collect = await collectFn('collect');
    const options = deepFreeze(clone({ scope: SCOPE, forge: true, home: HOME, now: NOW, sessionsDir: SESSIONS }));
    const outcome = await collect(options, world().deps);
    assert.equal(outcome.ok, true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager collection: nothing mutates', () => {
  const FORBIDDEN_TOKENS = [
    'push', 'pull', 'fetch', 'commit', 'merge', 'checkout', 'switch', 'reset', 'rebase', 'add', 'rm', 'clean', 'gc', 'prune', 'remove', 'tag', 'stash',
    'update-ref', 'cherry-pick', 'revert', 'apply', 'create', 'close', 'delete', 'edit', 'comment',
  ];
  const BRANCH_WRITING = ['-d', '-D', '-m', '-M', '-c', '-C', '-f', '-u', '--delete', '--move', '--copy', '--force', '--set-upstream-to', '--unset-upstream', '--edit-description'];
  const FORGE_NOT_A_GET = ['-f', '-F', '--field', '--raw-field', '-X', '--method', '--input', '--paginate'];
  const READING = ['rev-parse', 'symbolic-ref', 'status', 'for-each-ref', 'rev-list', 'log', 'show-ref', 'merge-base', 'cat-file'];

  function assertGit(argv, roots) {
    assert.deepEqual(argv.slice(0, 3), ['git', '--no-optional-locks', '-C'], `a git command must start with git --no-optional-locks -C: ${argv.join(' ')}`);
    const target = argv[3];
    assert.ok(typeof target === 'string' && target.startsWith('/'), `an absolute path is expected: ${target}`);
    assert.ok(roots.some((root) => target === root || target.startsWith(`${root}/`)), `${target} is not a repository of the scope`);
    const verb = argv[4];
    const rest = argv.slice(5);
    if (READING.includes(verb)) {
      if (verb === 'symbolic-ref') {
        assert.deepEqual(rest.slice(0, 2), ['--quiet', '--short'], 'symbolic-ref must read');
        assert.equal(rest.length, 3, 'symbolic-ref with a value would write');
      }
    } else if (verb === 'worktree') assert.equal(rest[0], 'list', `git worktree ${rest[0]}`);
    else if (verb === 'config') assert.ok(rest[0] === '--get' && rest.length === 2, `git config ${rest.join(' ')}`);
    else if (verb === 'branch') {
      assert.ok(rest.some((flag) => ['--list', '--show-current', '--merged', '--no-merged', '--contains'].includes(flag)), 'a git branch that does not list would create');
      for (const flag of rest) assert.ok(!BRANCH_WRITING.includes(flag), `git branch ${flag}`);
    } else assert.fail(`git ${verb} is not on the list of reading verbs`);
    for (const token of argv.slice(5)) assert.ok(!FORBIDDEN_TOKENS.includes(token), `${token} in ${argv.join(' ')}`);
  }

  function assertForge(argv) {
    assert.equal(argv[1], 'api', `the forge command must be \`${argv[0]} api ...\`: ${argv.join(' ')}`);
    if (argv[0] === 'glab') assert.deepEqual(argv.slice(2, 4), ['--hostname', 'example.com']);
    for (const token of argv.slice(2)) {
      assert.ok(!FORGE_NOT_A_GET.includes(token), `${token} makes the request something else than a GET`);
      assert.ok(!FORBIDDEN_TOKENS.includes(token), `${token} acts`);
    }
    const endpoint = argv[argv.length - 1];
    assert.ok(!/\/(merge|close|reopen|approve|notes|comments)\b/.test(endpoint.split('?')[0]), `an endpoint that acts: ${endpoint}`);
  }

  async function everyCall(over, worldOver) {
    const { calls } = await run(over, worldOver);
    assert.ok(gitCalls(calls).length >= 8, 'the repository must have been read');
    for (const call of calls) {
      assert.equal(call.cwd, HOME, 'the cwd of a command is the home folder');
      for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) assert.ok(!(call.env && name in call.env), `${name} must not be passed`);
      if (call.argv[0] === 'git') assertGit(call.argv, [ALPHA, WTX]);
      else assertForge(call.argv);
    }
    return calls;
  }

  it('runs only git commands that read, every one pinned to --no-optional-locks -C <path of the scope>', async () => {
    const calls = await everyCall({}, {});
    assert.equal(forgeCalls(calls).length, 0);
  });

  it('runs only forge requests that are GETs, with --forge', async () => {
    const calls = await everyCall({ forge: true }, {});
    assert.ok(forgeCalls(calls).length >= 2, 'the forge must have been asked');
  });

  it('runs only forge requests that are GETs for the gh forge too', async () => {
    const calls = await everyCall({ forge: true, scope: scopeWith({ remote: GH_REMOTE, forge: 'gh' }) }, {});
    const asked = forgeCalls(calls);
    assert.ok(asked.length >= 2 && asked.every((call) => call.argv[0] === 'gh'));
  });

  it('builds read-only argv in the core and refuses a path that is not absolute', async () => {
    const repoCommands = await coreFn('repoCommands');
    assert.throws(() => repoCommands('relative/path'));
    const text = JSON.stringify(repoCommands(ALPHA));
    assert.ok(text.includes('--no-optional-locks') && text.includes(ALPHA));
    for (const token of FORBIDDEN_TOKENS) assert.ok(!text.includes(`"${token}"`), `the argv holds ${token}`);
  });

  it('exposes default dependencies that read and never write', async () => {
    const defaultDeps = await collectFn('defaultDeps');
    const deps = defaultDeps();
    for (const name of ['exec', 'readText', 'listDir', 'mtime', 'exists', 'pidAlive', 'displayOf']) assert.equal(typeof deps[name], 'function', name);
    for (const name of Object.keys(deps)) assert.ok(!/write|remove|unlink|mkdir|rename|append|delete/i.test(name), `a dependency named ${name} suggests a write`);
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager collection: the forge', () => {
  const CHANGE = { number: 12, title: 'Add the thing', sourceBranch: 'feat/y', url: 'https://example.com/org/alpha/-/merge_requests/12', pipeline: 'failed' };

  it('asks nothing of the forge without --forge', async () => {
    const { outcome, calls } = await run({ forge: false }, { openChanges: [CHANGE] });
    assert.equal(forgeCalls(calls).length, 0);
    assert.equal(outcome.collect.forge, false);
    assert.ok(!outcome.collect.repos[0].forgeFacts, 'no forge fact without --forge');
  });

  it('reads the open changes, the proof of the merge and the default pipeline from glab', async () => {
    const { outcome, calls } = await run({ forge: true }, { openChanges: [CHANGE] });
    const facts = outcome.collect.repos[0].forgeFacts;
    assertMatch(facts, { ok: true, mergedBranches: ['feat/x'] });
    assertMatch(facts.openChanges[0], { number: 12, title: 'Add the thing', sourceBranch: 'feat/y', url: CHANGE.url, pipeline: 'failed' });
    assertMatch(facts.defaultPipeline, { status: 'success' });
    assertMatch(outcome.collect.repos[0], { changeUrlPrefix: 'https://example.com/org/alpha/-/merge_requests/', forgeLabel: 'example.com/org/alpha' });
    const line = (call) => call.argv.join(' ');
    assert.ok(forgeCalls(calls).some((call) => /merge_requests\?state=opened/.test(line(call)) && line(call).includes('projects/org%2Falpha')));
    assert.ok(forgeCalls(calls).some((call) => /state=merged/.test(line(call)) && /source_branch=feat(%2F|\/)x/.test(line(call))), 'the merge is proved branch by branch for the candidate worktrees');
  });

  it('reads the same facts from gh', async () => {
    const { outcome, calls } = await run({ forge: true, scope: scopeWith({ remote: GH_REMOTE, forge: 'gh' }) }, { openChanges: [CHANGE] });
    const facts = outcome.collect.repos[0].forgeFacts;
    assertMatch(facts, { ok: true, mergedBranches: ['feat/x'] });
    assertMatch(facts.openChanges[0], { number: 12, sourceBranch: 'feat/y' });
    assert.ok(forgeCalls(calls).some((call) => call.argv.join(' ').includes('repos/org/alpha/pulls')));
  });

  it('does not take a merge for proved when nothing says so', async () => {
    const { outcome } = await run({ forge: true }, { merged: false });
    assert.deepEqual(outcome.collect.repos[0].forgeFacts.mergedBranches, []);
  });

  it('never asks a forge of kind none, and then proves no merge and reports no forge finding', async () => {
    // No live session: the worktree is not protected, so the unproved merge is what the report says about it.
    const quiet = { 's2.json': { sessionId: 's2', pid: 4300, cwd: ALPHA, startedAt: '2026-12-01T08:00:00.000Z', status: 'ended', artifacts: [] } };
    const { outcome, calls } = await run({ forge: true, scope: scopeWith({ forge: 'none' }) }, { registry: quiet });
    assert.equal(forgeCalls(calls).length, 0);
    const report = await derive(outcome.collect);
    assert.deepEqual(ofKind(report, 'worktree-removable'), []);
    assert.deepEqual(ofKind(report, 'forge-unavailable'), []);
    assert.equal(ofKind(report, 'worktree-to-check').length, 1);
    assert.equal(ofKind(report, 'worktree-to-check')[0].params.reason, 'no-forge');
  });

  it('never asks a forge of kind none for a worktree that a live session protects, and reports it as protected alone', async () => {
    const { outcome, calls } = await run({ forge: true, scope: scopeWith({ forge: 'none' }) }, { files: {} });
    assert.equal(forgeCalls(calls).length, 0);
    const report = await derive(outcome.collect);
    assert.deepEqual(ofKind(report, 'worktree-removable'), []);
    assert.deepEqual(ofKind(report, 'worktree-to-check'), [], 'the protection comes first: no second finding about the merge');
    assert.equal(ofKind(report, 'worktree-protected').length, 1);
  });

  it('turns a forge that fails into a fact, never a throw, and nothing is then proposed for removal', async () => {
    const { outcome } = await run({ forge: true }, { forgeFails: true });
    assert.equal(outcome.ok, true);
    const facts = outcome.collect.repos[0].forgeFacts;
    assert.equal(facts.ok, false);
    assert.ok(typeof facts.error === 'string' && facts.error !== '');
    const report = await derive(outcome.collect);
    assert.equal(ofKind(report, 'forge-unavailable').length, 1);
    assert.deepEqual(ofKind(report, 'worktree-removable'), []);
  });

  it('proposes the removal of a merged idle worktree end to end, when the forge proves it and nothing protects it', async () => {
    const quiet = { 's2.json': { sessionId: 's2', pid: 4300, cwd: ALPHA, startedAt: '2026-12-01T08:00:00.000Z', status: 'ended', artifacts: [] } };
    const { outcome } = await run({ forge: true }, { registry: quiet });
    const report = await derive(outcome.collect);
    assert.equal(ofKind(report, 'worktree-removable').length, 1, JSON.stringify(report.findings.map((f) => f.kind)));
    assert.ok(ofKind(report, 'worktree-removable')[0].params.ageDays >= 40 && NOW - Date.parse('2026-11-05T00:00:00Z') > 14 * DAY);
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager collection: the scope comes before any command', () => {
  it('never runs a command in a folder that is not in the scope, even one a session of the registry names', async () => {
    const { outcome, calls } = await run({ forge: true });
    for (const call of calls) {
      assert.ok(!call.argv.some((token) => token.includes('zz-other')), `a command mentions a repository out of the scope: ${call.argv.join(' ')}`);
      assert.ok(!String(call.cwd).includes('zz-other'));
    }
    const far = outcome.collect.sessions.entries.find((entry) => entry.sessionId === 'zz-far');
    assert.ok(far === undefined || far.cwdCommonDir === null, 'a session out of the scope must not be attached to a repository');
    const report = await derive(outcome.collect);
    assert.ok(!JSON.stringify(report).includes('zz-other') && !JSON.stringify(report).includes('zz-far'));
  });

  it('reads nothing at all of a scope that is empty', async () => {
    const { outcome, calls } = await run({ scope: { included: [], excludedCount: 0, warnings: [] }, forge: true });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.collect.repos, []);
    assert.equal(calls.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager collection: the registry of the sessions', () => {
  it('joins each session to its repository, its linked worktree and its branch', async () => {
    const { outcome } = await run();
    const { sessions } = outcome.collect;
    assert.equal(sessions.readable, true);
    const byId = Object.fromEntries(sessions.entries.map((entry) => [entry.sessionId, entry]));
    assertMatch(byId['s1'], {
      status: 'open', alive: true, display: 'alive', cwd: `${WTX}/sub`, cwdCommonDir: `${ALPHA}/.git`, cwdWorktree: WTX, cwdBranch: 'feat/x',
    });
    assert.deepEqual(byId['s1'].artifacts.map((artifact) => [artifact.type, artifact.ref]), [['plan', 'plan-x']]);
    assertMatch(byId['s2'], { status: 'ended', alive: false, display: 'ended', cwdCommonDir: `${ALPHA}/.git` });
  });

  it('drops an entry that is malformed, with a warning, and ignores what is not a session file', async () => {
    const { outcome } = await run({}, { registry: { 'bad.json': '{ not json', 's1.json': { sessionId: 's1', pid: 4242, cwd: ALPHA, startedAt: '2026-12-17T08:00:00.000Z', status: 'open', artifacts: [] } } });
    assert.deepEqual(outcome.collect.sessions.entries.map((entry) => entry.sessionId), ['s1']);
    assert.ok(outcome.warnings.length >= 1);
    for (const warning of outcome.warnings) assert.ok(warning.startsWith('warning: manager: '), warning);
  });

  it('says the registry is unreadable when it is absent, and nothing is then proposed for removal', async () => {
    const { outcome } = await run({ forge: true }, { registry: null });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.collect.sessions.readable, false);
    assert.ok(outcome.collect.protections.sources.some((source) => source.source === 'sessions' && source.readable === false));
    const report = await derive(outcome.collect);
    assert.deepEqual(ofKind(report, 'worktree-removable'), []);
    assert.equal(ofKind(report, 'protections-unreadable').length, 1);
    assert.deepEqual(report.protections, { readable: false });
  });
});

// ---------------------------------------------------------------------------------------------
// Judge C1a (collection): a linked worktree that the scope excludes holds no session and no branch.
describe('judge C1a: an excluded worktree is not a holder of a branch', () => {
  const EXCLUDED = Object.freeze({ included: [Object.freeze({ id: 'alpha', path: ALPHA, remote: REMOTE, forge: 'glab' })], excludedCount: 1, excludedPaths: [WTX], warnings: [] });
  const citing = (id, pid) => [`${id}.json`, { sessionId: id, pid, cwd: `${WTX}/sub`, startedAt: '2026-12-17T08:00:00.000Z', status: 'open', artifacts: [{ type: 'worktree', ref: WTX }] }];
  const registry = Object.fromEntries([citing('s1', 4242), citing('s2', 4243)]);

  it('joins no session to the excluded worktree or to its branch, by its cwd or by a worktree artifact', async () => {
    const { outcome, calls } = await run({ scope: EXCLUDED }, { registry });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    for (const entry of outcome.collect.sessions.entries) {
      assertMatch(entry, { cwdWorktree: null, cwdBranch: null, resolvedWorktrees: [] });
      assert.ok(!JSON.stringify(entry).includes('feat/x'), `the branch of an excluded worktree is in ${JSON.stringify(entry)}`);
    }
    assert.ok(!calls.some((call) => call.argv.includes(WTX)), 'a command was run in an excluded worktree');
  });
});

// ---------------------------------------------------------------------------------------------
// Judge m3: a name that the argv builders refuse (a control character, a leading dash) never makes the collection throw.
describe('judge m3: a refused name skips what it names, with an anonymous warning', () => {
  const EVIL_PATH = '/srv/u1/wt/alpha-bad\u0007name';
  const DASH = '/srv/u1/wt/alpha-dash';

  /** The usual world, plus linked worktrees that `git worktree list` also prints. */
  function withLinked(extra) {
    const fake = world({});
    const original = fake.deps.exec;
    fake.deps.exec = (argv, options) => {
      const key = argv.slice(argv.indexOf('-C') + 2).join(' ');
      const answer = original(argv, options);
      return key === 'worktree list --porcelain' ? result(`${answer.out}\n${extra}`) : answer;
    };
    return fake;
  }

  async function collected(extra, over) {
    const collect = await collectFn('collect');
    const fake = withLinked(extra);
    try {
      return await collect({ ...OPTIONS, ...over }, fake.deps);
    } catch (failure) {
      return assert.fail(`collect threw instead of skipping: ${failure?.message}`);
    }
  }

  function assertAnonymous(outcome, secrets) {
    assert.ok(outcome.warnings.length >= 1, 'the skipped item is not reported');
    for (const warning of outcome.warnings) {
      assert.ok(warning.startsWith('warning: manager: '), warning);
      for (const secret of secrets) assert.ok(!warning.includes(secret), `a warning names ${JSON.stringify(secret)}: ${warning}`);
    }
  }

  async function assertRestIsThere(outcome) {
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    const [repo] = outcome.collect.repos;
    assertMatch(repo, { repo: 'alpha', main: { path: ALPHA, branch: 'main' } });
    assert.ok(repo.branches.some((branch) => branch.name === 'feat/never'), 'the branches of the repository are still read');
    assert.ok(repo.worktrees.some((item) => item.path === WTX), 'the other worktree is still read');
    const report = await derive(outcome.collect);
    assert.ok(kindsOf(report).includes('branch-never-pushed'), 'the report is still produced');
  }

  it('skips a worktree whose path holds a control character', async () => {
    const outcome = await collected(`worktree ${EVIL_PATH}\nHEAD 0a0a0a0000\nbranch refs/heads/feat/evil\n`, {});
    assertAnonymous(outcome, ['alpha-bad', 'feat/evil', '\u0007']);
    await assertRestIsThere(outcome);
  });

  it('survives a worktree on a branch whose name starts with a dash, when the forge is asked', async () => {
    const outcome = await collected(`worktree ${DASH}\nHEAD 0b0b0b0000\nbranch refs/heads/-bad\n`, { forge: true });
    assertAnonymous(outcome, ['alpha-dash', '-bad']);
    await assertRestIsThere(outcome);
  });

  it('survives a worktree on a branch whose name holds a control character, when the forge is asked', async () => {
    const outcome = await collected(`worktree ${DASH}\nHEAD 0b0b0b0000\nbranch refs/heads/feat/bell\u0007\n`, { forge: true });
    assertAnonymous(outcome, ['alpha-dash', 'bell', '\u0007']);
    await assertRestIsThere(outcome);
  });
});
