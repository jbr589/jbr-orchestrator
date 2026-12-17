// Tests of the command line of the manager: scripts/manager.mjs
//
//   node scripts/manager.mjs [--json] [--forge] [--config <path>]
//
// The command is SPAWNED, on throw-away git repositories made in a folder of os.tmpdir(), with a registry of
// sessions of its own and fake `git`, `glab` and `gh` first on the PATH that log their argv (the fake git then runs
// the real one). Nothing else is touched.
//
// Contract fixed here:
//   configuration   --config <path>, else MAGCC_MANAGER_CONFIG, else <git root of the working folder>/.orchestrator/manager.json
//   no file at all  the scope is the current repository alone, with a warning that says so (exit 0)
//   refused (exit 1) a file that is designated but absent, unreadable, not JSON, without schemaVersion 1, or whose
//                   scope block is refused: nothing is collected, the message repeats no value read
//   usage (exit 2)  an unknown flag, a flag without its value, and --out (there is no way to write a file)
//   report (exit 0) the report, even with findings: JSON with --json (schemaVersion 1), text otherwise, on stdout;
//                   warnings on stderr, as `warning: manager: ...` lines
//   registry        MAGCC_SESSIONS_DIR, else ~/.magcc/sessions
//   no write        the repositories, the registry and the folder are the same after a run, byte for byte and time for time
//   scope           a repository that is excluded is named in no output and receives no command

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { SCRIPT_FILE, assertMatch } from './fixtures/manager/builders.mjs';

let root;
let repos;
let aux;
let bin;
let realGit;
let baseEnv;

const FORBIDDEN_VERBS = ['push', 'pull', 'fetch', 'commit', 'merge', 'checkout', 'switch', 'reset', 'rebase', 'add', 'rm', 'clean', 'gc', 'prune', 'tag', 'stash', 'update-ref', 'remove'];

function sh(command, args, cwd) {
  const outcome = spawnSync(command, args, { cwd, env: baseEnv, encoding: 'utf8' });
  assert.equal(outcome.status, 0, `${command} ${args.join(' ')}: ${outcome.stderr}`);
  return outcome.stdout;
}

function makeRepo(name) {
  const dir = join(repos, name);
  mkdirSync(dir, { recursive: true });
  sh(realGit, ['init', '-q', '-b', 'main'], dir);
  writeFileSync(join(dir, 'README.txt'), `${name}\n`);
  sh(realGit, ['add', 'README.txt'], dir);
  sh(realGit, ['commit', '-q', '-m', 'first'], dir);
  return dir;
}

function fingerprint(dir) {
  const lines = [`${dir}|${statSync(dir).mtimeMs}`];
  const walk = (folder) => {
    for (const name of readdirSync(folder).sort()) {
      const full = join(folder, name);
      const stat = lstatSync(full);
      lines.push(`${full}|${stat.isDirectory() ? 'dir' : stat.size}|${stat.mtimeMs}`);
      if (stat.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return lines.join('\n');
}

const gitLog = () => (existsSync(join(aux, 'git.log')) ? readFileSync(join(aux, 'git.log'), 'utf8').split('\n').filter(Boolean) : []);
const forgeLog = (name) => (existsSync(join(aux, `${name}.log`)) ? readFileSync(join(aux, `${name}.log`), 'utf8').split('\n').filter(Boolean) : []);
function resetLogs() {
  for (const name of ['git', 'glab', 'gh']) rmSync(join(aux, `${name}.log`), { force: true });
}

function writeConfig(name, value) {
  const file = join(aux, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  return file;
}

function writeSession(dir, sessionId, over = {}) {
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(dir, `${sessionId}.json`), JSON.stringify({ sessionId, pid: process.pid, cwd: join(repos, 'alpha'), startedAt: now, status: 'open', artifacts: [], ...over }));
}

/** Runs the command. `sessions` is the registry folder (an empty one by default). */
function run(args, { cwd = join(repos, 'alpha'), env = {}, sessions = join(aux, 'sessions-empty') } = {}) {
  assert.ok(existsSync(SCRIPT_FILE), `${SCRIPT_FILE} is absent`);
  resetLogs();
  const outcome = spawnSync(process.execPath, [SCRIPT_FILE, ...args], {
    cwd,
    env: { ...baseEnv, MAGCC_SESSIONS_DIR: sessions, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: outcome.status, stdout: outcome.stdout, stderr: outcome.stderr, signal: outcome.signal };
}

const json = (outcome) => JSON.parse(outcome.stdout);
const looksLikeCrash = (text) => /\n\s+at .*:\d+:\d+/.test(text) || /Cannot find module|ERR_[A-Z_]+/.test(text);

function assertRefused(outcome, label) {
  assert.equal(outcome.code, 1, `${label}: exit code (stderr: ${outcome.stderr})`);
  assert.equal(outcome.stdout, '', `${label}: nothing on stdout`);
  assert.notEqual(outcome.stderr.trim(), '', `${label}: a message on stderr`);
  assert.ok(!looksLikeCrash(outcome.stderr), `${label}: a message, not a crash:\n${outcome.stderr}`);
  const collecting = gitLog().filter((line) => /for-each-ref|worktree list|status/.test(line));
  assert.deepEqual(collecting, [], `${label}: nothing is collected from a refused configuration`);
}

const CONFIG = (extra = {}) => ({
  schemaVersion: 1,
  scope: { include: [{ id: 'alpha', path: join(repos, 'alpha'), remote: 'https://example.com/org/alpha.git' }], exclude: [] },
  ...extra,
});

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'manager-cli-')));
  repos = join(root, 'repos');
  aux = join(root, 'aux');
  bin = join(aux, 'bin');
  mkdirSync(repos, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(aux, 'sessions-empty'));
  const which = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  realGit = which.stdout.trim() || '/usr/bin/git';
  baseEnv = {
    PATH: [bin, dirname(realGit), '/usr/bin', '/bin'].join(delimiter),
    HOME: root,
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: ['test', 'example.com'].join('@'),
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: ['test', 'example.com'].join('@'),
    FAKE_LOG_DIR: aux,
    REAL_GIT: realGit,
  };

  // the repository `alpha`: origin is a bare repository, main is pushed, feat/x is not, a file is untracked
  const alpha = makeRepo('alpha');
  sh(realGit, ['init', '-q', '--bare', join(root, 'origin.git')], root);
  sh(realGit, ['remote', 'add', 'origin', join(root, 'origin.git')], alpha);
  sh(realGit, ['push', '-q', '-u', 'origin', 'main'], alpha);
  sh(realGit, ['remote', 'set-head', 'origin', 'main'], alpha);
  sh(realGit, ['checkout', '-q', '-b', 'feat/x'], alpha);
  writeFileSync(join(alpha, 'x.txt'), 'x\n');
  sh(realGit, ['add', 'x.txt'], alpha);
  sh(realGit, ['commit', '-q', '-m', 'x'], alpha);
  sh(realGit, ['checkout', '-q', 'main'], alpha);
  writeFileSync(join(alpha, 'scratch.txt'), 'untracked\n');
  makeRepo('zz-hidden-repo');
  makeRepo('gamma');

  // the fakes: each logs its argv, git then runs the real one, the forge CLIs answer an empty list
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$FAKE_LOG_DIR/git.log"\nexec "$REAL_GIT" "$@"\n');
  for (const name of ['glab', 'gh']) writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$FAKE_LOG_DIR/${name}.log"\necho '[]'\n`);
  for (const name of ['git', 'glab', 'gh']) chmodSync(join(bin, name), 0o755);
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
describe('manager command: the report', () => {
  it('prints the report as JSON with exit 0 even when there are findings, paths abbreviated to ~', () => {
    const outcome = run(['--json', '--config', writeConfig('ok.json', CONFIG())]);
    assert.equal(outcome.code, 0, outcome.stderr);
    const report = json(outcome);
    assertMatch(report, { schemaVersion: 1, forge: false, scope: { included: ['alpha'] }, protections: { readable: true } });
    const finding = (kind) => report.findings.find((candidate) => candidate.kind === kind);
    assertMatch(finding('branch-never-pushed'), { role: 'hygiene', severity: 'attention', repo: 'alpha', params: { branch: 'feat/x', unpushed: 1 } });
    assertMatch(finding('uncommitted'), { role: 'hygiene', severity: 'info', repo: 'alpha', source: { path: '~/repos/alpha', origin: 'repo' } });
    assert.equal(finding('checkout-off-default'), undefined, 'alpha is on its default branch');
    assert.ok(!outcome.stdout.includes(root), 'the home folder is abbreviated in the whole output');
    assert.ok(!looksLikeCrash(outcome.stderr));
  });

  it('prints text, not JSON, without --json', () => {
    const outcome = run(['--config', writeConfig('ok.json', CONFIG())]);
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.notEqual(outcome.stdout.trim(), '');
    assert.throws(() => JSON.parse(outcome.stdout));
    assert.ok(outcome.stdout.includes('feat/x'), 'the text names the branch that was never pushed');
  });

  it('leaves a detector out when the configuration disables it', () => {
    const outcome = run(['--json', '--config', writeConfig('disable.json', CONFIG({ detectors: { disable: ['uncommitted'] } }))]);
    assert.equal(outcome.code, 0, outcome.stderr);
    const kinds = json(outcome).findings.map((finding) => finding.kind);
    assert.ok(!kinds.includes('uncommitted') && kinds.includes('branch-never-pushed'), kinds.join(','));
  });

  it('reports the sessions of the registry: a stale one, and two alive on the same plan, with the session ids sorted', () => {
    const sessions = join(aux, 'sessions-live');
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const plan = [{ type: 'plan', ref: 'plan-x', at: new Date().toISOString() }];
    writeSession(sessions, 'sess-b', { artifacts: plan });
    writeSession(sessions, 'sess-a', { artifacts: plan });
    writeSession(sessions, 'sess-dead', { pid: dead, startedAt: '2026-12-01T08:00:00.000Z' });
    const outcome = run(['--json', '--config', writeConfig('ok.json', CONFIG())], { sessions });
    assert.equal(outcome.code, 0, outcome.stderr);
    const report = json(outcome);
    const samePlan = report.findings.filter((finding) => finding.kind === 'same-plan');
    assert.equal(samePlan.length, 1);
    assert.deepEqual(samePlan[0].params.sessionIds, ['sess-a', 'sess-b']);
    const stale = report.findings.filter((finding) => finding.kind === 'session-stale');
    assert.equal(stale.length, 1);
    assert.equal(stale[0].params.sessionId, 'sess-dead');
    assert.equal(stale[0].source.path, '~/repos/alpha');
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager command: the configuration', () => {
  it('refuses a configuration without schemaVersion, with exit 1 and nothing collected', () => {
    assertRefused(run(['--json', '--config', writeConfig('no-version.json', { scope: { include: [] } })]), 'no schemaVersion');
    assertRefused(run(['--json', '--config', writeConfig('v2.json', { schemaVersion: 2, scope: { include: [] } })]), 'schemaVersion 2');
  });

  it('refuses a scope with an unknown key and a text that is not JSON, and repeats no value of the file', () => {
    const leaky = run(['--json', '--config', writeConfig('typo.json', { schemaVersion: 1, scope: { include: [], exlcude: ['zz-hidden-repo'] } })]);
    assertRefused(leaky, 'unknown key in scope');
    assert.ok(!leaky.stderr.includes('zz-hidden-repo'), 'the refusal repeats a value read from the file');
    const broken = run(['--json', '--config', writeConfig('broken.json', '{ "schemaVersion": 1, zz-marker-7731')]);
    assertRefused(broken, 'not JSON');
    assert.ok(!broken.stderr.includes('zz-marker-7731'));
  });

  it('refuses a configuration that is designated and does not exist', () => {
    assertRefused(run(['--json', '--config', join(aux, 'does-not-exist.json')]), 'absent file');
    assertRefused(run(['--json'], { env: { MAGCC_MANAGER_CONFIG: join(aux, 'does-not-exist.json') } }), 'absent file by the environment');
  });

  it('takes the file of --config before the one of MAGCC_MANAGER_CONFIG, which is taken before the default place', () => {
    const bad = writeConfig('env-bad.json', { scope: { include: [] } });
    const flagged = run(['--json', '--config', writeConfig('flag.json', CONFIG())], { env: { MAGCC_MANAGER_CONFIG: bad } });
    assert.equal(flagged.code, 0, flagged.stderr);
    assertRefused(run(['--json'], { env: { MAGCC_MANAGER_CONFIG: bad } }), 'the environment designates a bad file');
    const named = CONFIG();
    named.scope.include[0].id = 'from-env';
    const fromEnv = run(['--json'], { env: { MAGCC_MANAGER_CONFIG: writeConfig('env-good.json', named) } });
    assert.equal(fromEnv.code, 0, fromEnv.stderr);
    assert.deepEqual(json(fromEnv).scope.included, ['from-env']);
  });

  it('reads <git root>/.orchestrator/manager.json from a sub-folder, and limits the scope to the current repository, with a warning, without it', () => {
    const gamma = join(repos, 'gamma');
    const implicit = run(['--json'], { cwd: gamma });
    assert.equal(implicit.code, 0, implicit.stderr);
    assert.deepEqual(json(implicit).scope.included, ['gamma']);
    assert.ok(implicit.stderr.split('\n').some((line) => line.startsWith('warning: manager: ')), `a warning says the scope is implicit: ${implicit.stderr}`);
    assert.ok(!implicit.stdout.includes('zz-hidden-repo') && !implicit.stdout.includes('alpha'));

    mkdirSync(join(gamma, '.orchestrator'), { recursive: true });
    mkdirSync(join(gamma, 'sub'), { recursive: true });
    writeFileSync(join(gamma, '.orchestrator', 'manager.json'), JSON.stringify({ schemaVersion: 1, scope: { include: [{ id: 'custom-id', path: gamma }] } }));
    const configured = run(['--json'], { cwd: join(gamma, 'sub') });
    assert.equal(configured.code, 0, configured.stderr);
    assert.deepEqual(json(configured).scope.included, ['custom-id']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager command: the scope is fail-closed', () => {
  const config = () => CONFIG({ scope: { include: [{ id: 'alpha', path: join(repos, 'alpha') }, { id: 'zz-hidden-repo', path: join(repos, 'zz-hidden-repo') }], exclude: ['zz-hidden-repo'] } });

  it('names an excluded repository in no output and runs no command in it', () => {
    const sessions = join(aux, 'sessions-hidden');
    writeSession(sessions, 'sess-hidden', { cwd: join(repos, 'zz-hidden-repo') });
    const outcome = run(['--json', '--config', writeConfig('exclude.json', config())], { sessions });
    assert.equal(outcome.code, 0, outcome.stderr);
    for (const text of [outcome.stdout, outcome.stderr]) {
      assert.ok(!text.includes('zz-hidden-repo'), 'an excluded repository is named');
      assert.ok(!text.includes('sess-hidden'), 'a session of an excluded repository is named');
    }
    assert.deepEqual(json(outcome).scope.included, ['alpha']);
    assert.ok(gitLog().length > 0 && gitLog().every((line) => !line.includes('zz-hidden-repo')), 'a command ran in an excluded repository');
  });

  it('counts a live session of a repository that is not in the scope, without naming it', () => {
    const sessions = join(aux, 'sessions-unlisted');
    writeSession(sessions, 'sess-unlisted', { cwd: join(repos, 'gamma') });
    const outcome = run(['--json', '--config', writeConfig('ok.json', CONFIG())], { sessions });
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.ok(!outcome.stdout.includes('sess-unlisted') && !outcome.stdout.includes('gamma'));
    assert.ok(json(outcome).scope.outOfScope >= 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager command: nothing is written and nothing mutates', () => {
  it('leaves the repositories, the registry and the folder exactly as they were, with and without --forge', () => {
    const sessions = join(aux, 'sessions-registry');
    writeSession(sessions, 'sess-one');
    const watched = [repos, join(root, 'origin.git'), sessions];
    const snapshot = watched.map(fingerprint);
    const config = writeConfig('forge.json', CONFIG());
    for (const args of [['--json', '--config', config], ['--json', '--forge', '--config', config], ['--config', config]]) {
      const outcome = run(args, { sessions });
      assert.equal(outcome.code, 0, `${args.join(' ')}: ${outcome.stderr}`);
      assert.deepEqual(watched.map(fingerprint), snapshot, `${args.join(' ')} changed something`);
    }
  });

  it('runs no git command that could write', () => {
    run(['--json', '--forge', '--config', writeConfig('ok.json', CONFIG())]);
    const lines = gitLog();
    assert.ok(lines.length >= 8, 'the repository must have been read');
    for (const line of lines) {
      const words = line.split(' ');
      for (const verb of FORBIDDEN_VERBS) assert.ok(!words.includes(verb), `git ${line}`);
      assert.ok(!words.some((word) => /^-[dDmMfu]$/.test(word) && words.includes('branch')), `git ${line}`);
    }
  });

  it('refuses to write a file: --out is not a flag, and the usage errors are exit 2 with nothing on stdout', () => {
    const target = join(aux, 'snapshot.json');
    const withOut = run(['--json', '--out', target, '--config', writeConfig('ok.json', CONFIG())]);
    assert.equal(withOut.code, 2, withOut.stderr);
    assert.equal(withOut.stdout, '');
    assert.ok(!existsSync(target), 'a file was written');
    assert.ok(!looksLikeCrash(withOut.stderr));
    for (const args of [['--nope'], ['--config'], ['--json', 'stray']]) {
      const outcome = run(args);
      assert.equal(outcome.code, 2, `${args.join(' ')}: ${outcome.stderr}`);
      assert.equal(outcome.stdout, '');
      assert.notEqual(outcome.stderr.trim(), '');
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('manager command: the forge', () => {
  const config = () => writeConfig('forge.json', CONFIG());

  it('asks no forge without --forge', () => {
    const outcome = run(['--json', '--config', config()]);
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.deepEqual(forgeLog('glab'), []);
    assert.deepEqual(forgeLog('gh'), []);
    assert.equal(json(outcome).forge, false);
  });

  it('asks the forge of the remote with --forge, by GET requests only, and no other', () => {
    const outcome = run(['--json', '--forge', '--config', config()]);
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(json(outcome).forge, true);
    const asked = forgeLog('glab');
    assert.ok(asked.length >= 2, 'the forge must have been asked');
    assert.deepEqual(forgeLog('gh'), [], 'the forge of an example.com remote is not gh');
    for (const line of asked) {
      assert.ok(line.startsWith('api --hostname example.com '), line);
      for (const flag of ['-f', '-F', '--field', '--raw-field', '-X', '--method', '--input', '--paginate']) assert.ok(!line.split(' ').includes(flag), `${flag} in ${line}`);
    }
  });

  it('never asks a forge that the configuration sets to none', () => {
    const none = CONFIG();
    none.scope.include[0].forge = 'none';
    const outcome = run(['--json', '--forge', '--config', writeConfig('none.json', none)]);
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.deepEqual(forgeLog('glab'), []);
    assert.deepEqual(forgeLog('gh'), []);
  });
});
