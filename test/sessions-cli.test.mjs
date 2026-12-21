// Tests of the command line of the session tooling: scripts/sessions.mjs
//
//   launch        --name N --plan P --worktree W --tier fast|standard|deep --prompt-file F
//                 [--add-dir D]... [--permission-mode M] [--harness H] [--confirm] [--json]
//   orchestrator  [--json]  |  --set --name N
//   verdict       --name N --closable | --remaining
//   status        [--json]
//   close         <name> [--session-id S] [--check] [--json] [--base B] [--forge gh|glab|none]
//   list          (see sessions.test.mjs)
// Every subcommand takes --dir <folder> as `list` does (else MAGCC_SESSIONS_DIR, else <home>/.magcc/sessions).
// Exit codes: 0 done, 1 refused or failed, 2 usage error.
//
// The command is spawned. Nothing real is ever run: the harness is a fake binary (MAGCC_SESSIONS_HARNESS_BIN)
// that logs its argv and answers from files; `gh` and `glab` are fakes written first on the PATH; the
// registry folder, the home folder and the git repositories are throw-away. The repositories are REAL git
// repositories whose remote is a local bare repository, so `git fetch`, `status`, `rev-list` and the
// worktrees are the real ones. For the cases that need an https remote (gh and glab), the `git` of the PATH
// is a thin wrapper that answers `fetch` with success and fails every other network verb, and runs the real
// git for the rest: the remote-tracking branches were fetched from the local bare repository before the URL
// was changed, so the network is never touched, whatever the URL says.
//
// Texts fixed here (the contract of the command line):
//   launch, no --confirm   one line on stdout:  cd <worktree> && <the command>   (arguments quoted for a shell)
//   launch --confirm       Launched PLAN-T (1234abcd). Follow it with "status"; close it with "close PLAN-T".
//   refusal                stderr:  Refused (<code>): <message>      exit 1, nothing on stdout, nothing written
//   orchestrator --set     Orchestrator address set: ORCH-MAIN (0f0f0f0f).
//   orchestrator           ORCH-MAIN (0f0f0f0f)       --json: { name, ref, sessionId, pid, setAt }
//   verdict                Verdict recorded: closable (PLAN-T).
//   status                 Orchestrator: ORCH-MAIN (0f0f0f0f)   then one line per session
//   close, refused         stderr:  Close refused for "PLAN-T":   then   "  - <reason>" lines
//   close --check --json   { "closable": true|false, "reasons": [...] }, two-space indented
//   close, done            Closed "PLAN-T" (the conversation is kept).
//
// Test overrides (MAGCC_SESSIONS_HARNESS_BIN, MAGCC_SESSIONS_SETTINGS) are honoured by launch, close and
// the other subcommands only with MAGCC_SESSIONS_TEST=1; without it launch --confirm prints the command and
// exits 1, and close stops nothing.
//
// The journal lines that the command appends are compared field by field; the time of a line is only
// checked to be an ISO time close to the clock of the moment.

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Replay: MAGCC_JUDGE_SESSIONS_SCRIPT=<file> judges another implementation of the command (a throw-away reference, for instance;
// its tool root, two folders up, must hold setup/model-policy.toml).
const SCRIPT = process.env['MAGCC_JUDGE_SESSIONS_SCRIPT'] ?? fileURLToPath(new URL('../scripts/sessions.mjs', import.meta.url));
const TOOL = realpathSync(dirname(dirname(SCRIPT)));
const HARNESS_FIXTURES = fileURLToPath(new URL('./fixtures/sessions/harness', import.meta.url));
const REAL_POLICY = join(TOOL, 'setup', 'model-policy.toml');
const fixtureText = (file) => readFileSync(join(HARNESS_FIXTURES, file), 'utf8');

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const sorted = (list) => [...list].sort();

const PLAN_REL = 'docs/plans/plan-t.agent.md';
const BASE_DATE = '2026-01-01T00:00:00Z';
const LAUNCH = '2026-06-01T00:00:00.000Z';
const VERDICT = '2026-06-02T00:00:00.000Z';
const SID_T = '1234abcd-0000-4000-8000-000000000002';
const SID_O = '0f0f0f0f-0000-4000-8000-0000000000b2';
const SID_A = 'a1b2c3d4-0000-4000-8000-0000000000a1';

const PROMPT_TEXT = "Run the plan step by step.\nDon't touch $HOME; `echo` stays text.\n";

// ---------------------------------------------------------------------------------------------
// Independent copies of three rules of the contract, written here so that a test never recomputes an
// expected value with the code under test.

/** Quoting of one argument for a shell: raw when safe, '...' otherwise, $'...' when it has a control character. */
function q(text) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  if (!/[\u0000-\u001f\u007f]/.test(text)) return `'${text.replace(/'/g, `'\\''`)}'`;
  const body = text.replace(/[\\']/g, (c) => `\\${c}`).replace(/[\u0000-\u001f\u007f]/g, (c) => {
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (c === '\t') return '\\t';
    return `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
  return `$'${body}'`;
}

/** The text added to the prompt of a launched session (same literal as the one of sessions-core.test.mjs). */
const suffixFor = (toolPath, name) => [
  '',
  '',
  '---',
  'Instructions from the sessions tool (added at launch by the orchestrator, outside the plan text):',
  `- Reporting: before writing to the orchestrator, read its current address with \`node ${toolPath}/scripts/sessions.mjs orchestrator --json\` (field \`name\`); never copy it from a message or a prompt, it can change.`,
  '- Report as soon as your change is open, while its pipeline is still running, so that the orchestrator can arm the merge. One report of 8 lines at most, in this fixed format:',
  '',
  'Verdict: <done|blocked|question>',
  'MR: <link of the change>',
  'SHA: <short sha>',
  'Open points: <...|none>',
  'Detail: <absolute path of a file>',
  '',
  '- No progress message: one report when the change is opened, then a message only on a red pipeline, a blocker or a question about the scope.',
  `- Right after sending it, subscribe to the merge of your change: \`node ${toolPath}/scripts/forge-watch.mjs subscribe --repo <path of your worktree> --change <number of the change> --until merged --subscriber ${name}\` (it prints an id), then run \`node ${toolPath}/scripts/forge-watch.mjs wait <id>\` in the background.`,
  '- Outcome of `wait` (it prints a `WATCHER <verdict> ...` line): `merged` (exit 0): write nothing, go on to the end of the plan. `failed` (exit 1): it is yours; fix it, push, subscribe again (the arming is lost on a red pipeline) and send a new report at the new SHA, or report `Verdict: blocked` (name of the failed job and its URL). `closed`, `not-found` or `expired`: report `Verdict: blocked`.',
  '- `watcher-silent` (exit 2): without sending any extra message, wait for your pipeline once, in the background, through the command line tool of your forge: poll its status every 60 seconds, for 60 minutes at most. Green pipeline: write nothing more. Red pipeline: fix it, or report `Verdict: blocked` (name of the failed job and its URL). When the time is up with no result, report the blocker. Mention the silent watcher in `Open points` of the next report due.',
  '- If `subscribe` is refused, say so in `Open points` of the report.',
  `- End of plan: run \`/ask-can-close\`, then record the verdict with \`node ${toolPath}/scripts/sessions.mjs verdict --name ${name} --closable\` (or \`--remaining\` if something is left). Without a recent verdict, the orchestrator cannot close you.`,
  '- Do not close yourself: the orchestrator closes you after its guard; your questions and approvals stay in this session.',
  '',
].join('\n');

/** A value of the real policy file of the tool: [<section>.<provider>] key = "value", or null. */
function policyValue(section, provider, key) {
  const block = readFileSync(REAL_POLICY, 'utf8').split(/^\[/m).find((b) => b.startsWith(`${section}.${provider}]`));
  const found = new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, 'm').exec(block ?? '');
  return found ? found[1] : null;
}

// ---------------------------------------------------------------------------------------------
// The scratch space: one folder for the whole file, reset between the tests.

let tmp;
let home;
let registry;
let stateFolder;
let harnessDir;
let fakeBin;
let nonetBin;
let settings;
let caseCount = 0;

/** A fake program written in node: it logs its argv, then answers from files that sit next to it. */
function writeFake(file, body) {
  writeFileSync(file, `#!${process.execPath}\n${body}\n`);
  chmodSync(file, 0o755);
}

const FAKE_HARNESS = `
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const argv = process.argv.slice(2);
const read = (file) => { try { return fs.readFileSync(path.join(dir, file), 'utf8'); } catch { return null; } };
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify({ argv, cwd: process.cwd() }) + '\\n');
if (argv[0] === 'agents') {
  if (read('agents-fail') !== null) process.exit(1);
  const after = fs.existsSync(path.join(dir, 'launched')) ? read('agents-after.json') : null;
  process.stdout.write(after ?? read('agents.json') ?? '[]');
  process.exit(0);
}
if (argv[0] === '--bg') {
  if (Number(read('launch-exit') ?? 0) !== 0) process.exit(Number(read('launch-exit')));
  fs.writeFileSync(path.join(dir, 'launched'), '');
  process.stdout.write(read('launch-output') ?? 'backgrounded \\u00b7 1234abcd\\n');
  process.exit(0);
}
if (argv[0] === 'stop') process.exit(Number(read('stop-exit') ?? 0));
process.exit(1);
`;

const FAKE_FORGE = (name) => `
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => { try { return fs.readFileSync(path.join(__dirname, file), 'utf8'); } catch { return null; } };
fs.appendFileSync(path.join(__dirname, ${JSON.stringify(`${name}.log`)}), JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(read(${JSON.stringify(`${name}-output`)}) ?? '[]');
process.exit(Number(read(${JSON.stringify(`${name}-exit`)}) ?? 0));
`;

const realGit = () => spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

const FAKE_GIT = (real) => `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, 'git-calls.log'), JSON.stringify(argv) + '\\n');
if (argv.includes('fetch')) process.exit(0);
if (argv.some((word) => ['ls-remote', 'pull', 'push', 'clone'].includes(word))) process.exit(1);
const r = spawnSync(${JSON.stringify(real)}, argv, { stdio: 'inherit' });
process.exit(r.status ?? 1);
`;

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'magcc-cli-')));
  home = join(tmp, 'home');
  registry = join(tmp, 'registry');
  stateFolder = join(tmp, 'state');
  harnessDir = join(tmp, 'harness');
  fakeBin = join(tmp, 'bin-faux');
  nonetBin = join(tmp, 'bin-nonet');
  settings = join(tmp, 'settings.json');
  for (const folder of [home, harnessDir, fakeBin, nonetBin, join(tmp, 'cases')]) mkdirSync(folder, { recursive: true });
  writeFake(join(harnessDir, 'claude'), FAKE_HARNESS);
  writeFake(join(fakeBin, 'gh'), FAKE_FORGE('gh'));
  writeFake(join(fakeBin, 'glab'), FAKE_FORGE('glab'));
  writeFake(join(nonetBin, 'git'), FAKE_GIT(realGit()));
  writeFileSync(settings, JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }));
});

after(() => rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => {
  rmSync(registry, { recursive: true, force: true });
  rmSync(stateFolder, { recursive: true, force: true });
  for (const file of readdirSync(harnessDir)) if (file !== 'claude') rmSync(join(harnessDir, file), { force: true });
  for (const file of readdirSync(fakeBin)) if (file !== 'gh' && file !== 'glab') rmSync(join(fakeBin, file), { force: true });
  rmSync(join(nonetBin, 'git-calls.log'), { force: true });
});

const HARNESS_BIN = () => join(harnessDir, 'claude');

/** Spawn the command line. `env` entries set to undefined are removed; `nonet` puts the git wrapper first on the PATH. */
function run(args, { env = {}, nonet = false, cwd = tmp } = {}) {
  const full = { ...process.env };
  for (const key of Object.keys(full)) if (key.startsWith('MAGCC_SESSIONS_') || key === 'MAGCC_STATE_DIR' || key === 'CLAUDE_CODE_SESSION_ID') delete full[key];
  Object.assign(full, {
    HOME: home,
    USERPROFILE: home,
    MAGCC_STATE_DIR: stateFolder,
    MAGCC_SESSIONS_DIR: registry,
    MAGCC_SESSIONS_HARNESS_BIN: HARNESS_BIN(),
    MAGCC_SESSIONS_SETTINGS: settings,
    MAGCC_SESSIONS_TEST: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    PATH: `${nonet ? `${nonetBin}:` : ''}${fakeBin}:${process.env.PATH}`,
    ...env,
  });
  for (const [key, value] of Object.entries(full)) if (value === undefined) delete full[key];
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: full, cwd, timeout: 120000 });
  return { code: r.status, out: r.stdout, err: r.stderr, error: r.error };
}

// --- the fake harness, from the test's point of view
const setAgents = (list) => writeFileSync(join(harnessDir, 'agents.json'), JSON.stringify(list));
const setAgentsAfter = (list) => writeFileSync(join(harnessDir, 'agents-after.json'), JSON.stringify(list));
const harnessCalls = () => {
  const file = join(harnessDir, 'calls.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const callsTo = (verb) => harnessCalls().filter((call) => call['argv'][0] === verb);
const forgeCalls = (tool) => {
  const file = join(fakeBin, `${tool}.log`);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const setForge = (tool, output, code = 0) => {
  writeFileSync(join(fakeBin, `${tool}-output`), output);
  writeFileSync(join(fakeBin, `${tool}-exit`), String(code));
};
const gitCalls = () => {
  const file = join(nonetBin, 'git-calls.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};

// --- the journal, from the test's point of view
const journalFile = () => join(registry, 'journal.jsonl');
const journalText = () => (existsSync(journalFile()) ? readFileSync(journalFile(), 'utf8') : null);
const journalLines = () => (journalText() ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const writeJournal = (lines) => {
  mkdirSync(registry, { recursive: true });
  writeFileSync(journalFile(), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
};
/** A real close may first record that the state of the session changed (as `status` does); that line is not what a test looks at. */
const otherThanState = (lines) => lines.filter((line) => line['event'] !== 'state');
const withoutTs = (line) => {
  assert.match(line['ts'], ISO, 'every line is stamped');
  assert.ok(Math.abs(Date.parse(line['ts']) - new Date().getTime()) < 120_000, 'with the clock of the moment');
  const { ts: _ts, ...rest } = line;
  return rest;
};

// --- git, from the test's point of view
function git(cwd, args, { date = BASE_DATE, allowFail = false } = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'tester', GIT_AUTHOR_EMAIL: 'tester', GIT_COMMITTER_NAME: 'tester', GIT_COMMITTER_EMAIL: 'tester',
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    },
  });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}

const planText = (status) => `---\nstatus: ${status}\ncreated: 2026-12-01\n---\n# Plan T\n`;

/**
 * A real repository with a local bare remote and a linked worktree on its own branch, and the registry and
 * the fake harness that describe the session PLAN-T launched in that worktree.
 *   repo      main worktree, branch main        wt        launch worktree, branch feat/t (pushed)
 *   bare      the remote                         the plan on origin/main has the status `planStatus`
 */
function makeCase({
  planStatus = 'done', launchTs = LAUNCH, verdictTs = VERDICT, verdict = 'closable', agentState = 'done', listed = true, remote = 'local', journal = true,
} = {}) {
  caseCount += 1;
  const root = join(tmp, 'cases', `c${caseCount}`);
  const bare = join(root, 'origin.git');
  const repo = join(root, 'repo');
  const wt = join(root, 'wt-t');
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q', '--bare', '-b', 'main', bare]);
  git(root, ['init', '-q', '-b', 'main', repo]);
  mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
  writeFileSync(join(repo, PLAN_REL), planText(planStatus));
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'plan']);
  git(repo, ['remote', 'add', 'origin', bare]);
  git(repo, ['push', '-q', 'origin', 'main']);
  git(repo, ['fetch', '-q', 'origin']);
  git(repo, ['worktree', 'add', '-q', '--no-track', '-b', 'feat/t', wt, 'main']);
  git(wt, ['push', '-q', 'origin', 'feat/t']);
  if (remote === 'github') git(repo, ['remote', 'set-url', 'origin', 'https://github.com/o/r']);
  if (remote === 'gitlab') git(repo, ['remote', 'set-url', 'origin', 'https://git.example.com/team/tool.git']);
  if (remote === 'garbage') git(repo, ['remote', 'set-url', 'origin', 'garbage']);
  const lines = [{
    schema: 1, ts: launchTs, event: 'launched', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, pid: 41001,
    plan: join(wt, PLAN_REL), repo, worktree: wt, state: 'working',
  }];
  if (verdict) lines.push({ schema: 1, ts: verdictTs, event: 'verdict', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, verdict });
  if (journal) writeJournal(lines);
  setAgents(listed ? [{
    id: '1234abcd', cwd: wt, kind: 'background', startedAt: 1, sessionId: SID_T, name: 'PLAN-T', state: agentState, ...(agentState === 'working' ? { pid: 41001 } : {}),
  }] : []);
  return { root, bare, repo, wt, nonet: remote === 'github' || remote === 'gitlab' };
}

/** Same as run(), for the case: the git wrapper is first on the PATH when the remote is an https URL. */
const runCase = (c, args, options = {}) => run(args, { nonet: c.nonet, ...options });

/** A commit that is on no worktree: a new branch `branch` at the commit time `date` (plumbing, nothing is checked out). */
function branchAt(c, branch, date) {
  const tree = git(c.repo, ['rev-parse', 'main^{tree}']);
  const sha = git(c.repo, ['commit-tree', tree, '-p', 'main', '-m', branch], { date });
  git(c.repo, ['branch', branch, sha]);
}

/** A second linked worktree of the repository on its own pushed branch, created now. */
function strayWorktree(c, name) {
  const path = join(c.root, name);
  git(c.repo, ['worktree', 'add', '-q', '--no-track', '-b', `feat/${name}`, path, 'main']);
  git(path, ['push', '-q', 'origin', `feat/${name}`]);
  return path;
}

// ---------------------------------------------------------------------------------------------
describe('this file: the fixtures describe what they say they describe', () => {
  it('builds a clean, pushed launch worktree whose plan is done on origin/main, with a real local remote', () => {
    const c = makeCase();
    assert.equal(git(c.wt, ['status', '--porcelain']), '');
    assert.equal(git(c.wt, ['rev-list', '--count', 'refs/remotes/origin/feat/t..refs/heads/feat/t']), '0');
    assert.match(git(c.wt, ['show', `origin/main:${PLAN_REL}`]), /^---\nstatus: done\n/);
    assert.equal(git(c.repo, ['config', '--get', 'remote.origin.url']), c.bare);
    assert.equal(git(c.wt, ['branch', '--show-current']), 'feat/t');
    assert.equal(journalLines().map((line) => line['event']).join(), 'launched,verdict');
  });

  it('answers `agents --json --all` from a file and records the call, as the fake harness does', () => {
    setAgents([{ sessionId: SID_T, name: 'PLAN-T' }]);
    const r = spawnSync(HARNESS_BIN(), ['agents', '--json', '--all'], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.deepEqual(JSON.parse(r.stdout), [{ sessionId: SID_T, name: 'PLAN-T' }]);
    assert.deepEqual(harnessCalls().map((call) => call['argv']), [['agents', '--json', '--all']]);
  });

  it('builds the dirty, unpushed, late-branch and stray-worktree cases that the close tests rely on, with the facts git itself gives', () => {
    const c = makeCase();
    writeFileSync(join(c.wt, 'scratch.txt'), 'x');
    assert.equal(git(c.wt, ['status', '--porcelain']), '?? scratch.txt');
    writeFileSync(join(c.wt, 'work.txt'), 'x');
    git(c.wt, ['add', 'work.txt']);
    git(c.wt, ['commit', '-q', '-m', 'work'], { date: '2026-01-02T00:00:00Z' });
    assert.equal(git(c.wt, ['rev-list', '--count', 'refs/remotes/origin/feat/t..refs/heads/feat/t']), '1');
    branchAt(c, 'feat/extra', '2026-06-01T01:00:00Z');
    // git 2.45 and later print UTC as "Z" in iso-strict, older versions as "+00:00": compare the instant.
    const extraLine = git(c.repo, ['for-each-ref', '--format=%(committerdate:iso-strict)%09%(refname)', 'refs/heads']).split('\n').find((line) => line.endsWith('\trefs/heads/feat/extra'));
    assert.ok(extraLine, 'feat/extra is listed');
    assert.equal(new Date(extraLine.split('\t')[0]).toISOString(), '2026-06-01T01:00:00.000Z');
    assert.equal(spawnSync('git', ['-C', c.repo, 'rev-list', '--count', 'refs/remotes/origin/feat/extra..refs/heads/feat/extra']).status, 128, 'never pushed: no remote-tracking branch');
    const stray = strayWorktree(c, 'wt-stray');
    assert.ok(git(c.repo, ['worktree', 'list', '--porcelain']).split('\n').includes(`worktree ${stray}`));
    assert.equal(git(stray, ['rev-list', '--count', 'refs/remotes/origin/feat/wt-stray..refs/heads/feat/wt-stray']), '0');
    const born = statSync(join(stray, '.git')).birthtimeMs;
    assert.ok(born > Date.parse(LAUNCH) && born < new Date().getTime() + 60_000, 'made after the 2026 launch of the cases, before the 24 hours later of the others');
  });

  it('puts a wrapper in front of git that answers fetch and refuses the other network verbs', () => {
    const c = makeCase({ remote: 'github' });
    const env = { ...process.env, PATH: `${nonetBin}:${process.env.PATH}` };
    assert.equal(spawnSync('git', ['-C', c.repo, 'fetch', '--quiet', 'origin'], { env }).status, 0);
    assert.equal(spawnSync('git', ['-C', c.repo, 'ls-remote', 'origin'], { env }).status, 1);
    assert.equal(spawnSync('git', ['-C', c.repo, 'config', '--get', 'remote.origin.url'], { env, encoding: 'utf8' }).stdout.trim(), 'https://github.com/o/r');
    assert.equal(git(c.repo, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/feat/t']).length, 40, 'the tracking branches were fetched before the URL changed');
  });
});

// ---------------------------------------------------------------------------------------------
describe('usage errors', () => {
  const usage = (args, label) => {
    const r = run(args);
    assert.equal(r.code, 2, label);
    assert.equal(r.out, '', label);
    assert.notEqual(r.err.trim(), '', `${label}: the usage is explained on stderr`);
    assert.equal(r.err.includes('unknown command'), false, `${label}: the subcommand exists, only its arguments are wrong`);
    assert.equal(existsSync(registry), false, `${label}: nothing was written`);
    assert.deepEqual(harnessCalls().filter((call) => call['argv'][0] !== 'agents'), [], `${label}: nothing was run`);
  };

  it('lists every subcommand in the usage, and exits 2 for an unknown one', () => {
    const r = run(['frobnicate']);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    for (const verb of ['launch', 'orchestrator', 'verdict', 'status', 'close', 'list']) assert.ok(r.err.includes(verb), `${verb}: ${r.err}`);
  });

  it('exits 2 for an unknown option of any subcommand', () => {
    for (const command of ['launch', 'orchestrator', 'verdict', 'status', 'close']) usage([command, '--bogus'], `${command} --bogus`);
  });

  it('exits 2 when launch lacks a required option', () => {
    const base = ['--name', 'PLAN-T', '--plan', PLAN_REL, '--worktree', tmp, '--tier', 'fast', '--prompt-file', join(tmp, 'p.txt')];
    usage(['launch'], 'launch alone');
    for (let skipped = 0; skipped < base.length; skipped += 2) {
      usage(['launch', ...base.slice(0, skipped), ...base.slice(skipped + 2)], `launch without ${base[skipped]}`);
    }
  });

  it('exits 2 for orchestrator --set without --name, verdict without exactly one of --closable and --remaining, close without a name', () => {
    usage(['orchestrator', '--set'], 'orchestrator --set');
    usage(['verdict', '--name', 'PLAN-T'], 'verdict without a verdict');
    usage(['verdict', '--name', 'PLAN-T', '--closable', '--remaining'], 'verdict with both');
    usage(['verdict', '--closable'], 'verdict without a name');
    usage(['close'], 'close without a name');
    usage(['close', 'A', 'B'], 'close with two names');
  });

  it('exits 2 for --forge outside gh, glab and none, and for status with an extra argument', () => {
    usage(['close', 'PLAN-T', '--forge', 'bitbucket'], 'close --forge bitbucket');
    usage(['status', 'extra'], 'status extra');
  });
});

// ---------------------------------------------------------------------------------------------
describe('launch: the command that is printed (no --confirm)', () => {
  let c;
  let promptFile;
  before(() => {
    c = makeCase({ journal: false });
    promptFile = join(c.root, 'prompt.txt');
    writeFileSync(promptFile, PROMPT_TEXT);
  });

  const args = (extra = [], over = {}) => [
    'launch', '--name', over['name'] ?? 'PLAN-T', '--plan', over['plan'] ?? PLAN_REL, '--worktree', over['worktree'] ?? c.wt,
    '--tier', over['tier'] ?? 'fast', '--prompt-file', over['promptFile'] ?? promptFile, ...extra,
  ];
  const expectedPrompt = (name = 'PLAN-T') => `${PROMPT_TEXT.trimEnd()}${suffixFor(TOOL, name)}`;
  /** The words of the command: the harness binary, then its arguments. */
  const expectedWords = ({ model, effort = null, mode = null, addDirs = [], prompt = expectedPrompt() }) => {
    const words = [HARNESS_BIN(), '--bg', '-n', 'PLAN-T', '--model', model];
    if (effort) words.push('--effort', effort);
    if (mode) words.push('--permission-mode', mode);
    for (const dir of addDirs) words.push('--add-dir', dir);
    if (addDirs.length > 0 || prompt.startsWith('-')) words.push('--');
    words.push(prompt);
    return words;
  };
  const commandLine = (words) => `cd ${q(c.wt)} && ${words.map(q).join(' ')}`;

  it('prints exactly one line: cd <worktree> && the command, the prompt carrying the fixed instructions, and writes and runs nothing', () => {
    const r = run(args());
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${commandLine(expectedWords({ model: policyValue('tiers', 'anthropic', 'fast') }))}\n`);
    assert.equal(r.out.split('\n').length, 2, 'one line, ended by a newline');
    // The dry run also says what the launch would provision in a worktree of a third-party repository.
    for (const line of r.err.split('\n').filter(Boolean)) assert.match(line, /^(?:warning|would provision|would exclude): /);
    assert.equal(existsSync(registry), false, 'no journal, no folder');
    assert.deepEqual(callsTo('--bg'), []);
  });

  it('quotes the prompt as one word, whatever it holds: a quote, a dollar sign, backticks and line breaks', () => {
    const r = run(args());
    assert.ok(r.out.includes("Don\\'t touch $HOME; `echo` stays text."), r.out);
    assert.ok(r.out.includes("$'Run the plan step by step.\\n"), r.out);
  });

  it('resolves the tier to the model of the policy file of the tool, and adds the effort of that tier when it has one', () => {
    const standard = run(args([], { tier: 'standard' }));
    assert.equal(standard.out, `${commandLine(expectedWords({ model: policyValue('tiers', 'anthropic', 'standard'), effort: policyValue('efforts', 'anthropic', 'standard') }))}\n`);
    assert.equal(policyValue('efforts', 'anthropic', 'fast'), null, 'the policy gives no effort to fast: the command has no --effort');
    assert.equal(run(args()).out.includes('--effort'), false);
    assert.equal(run(args([], { tier: 'deep' })).code, 0, 'deep resolves too');
  });

  it('inherits the permission mode when none is asked, and passes an allowed one on', () => {
    assert.equal(run(args()).out.includes('--permission-mode'), false);
    const r = run(args(['--permission-mode', 'plan']));
    assert.equal(r.out, `${commandLine(expectedWords({ model: policyValue('tiers', 'anthropic', 'fast'), mode: 'plan' }))}\n`);
    const same = run(args(['--permission-mode', 'acceptEdits']));
    assert.equal(same.code, 0, 'the mode of the reference itself is allowed');
  });

  it('puts every --add-dir before -- and the prompt, as real paths, when each is inside a worktree of the same repository', () => {
    const other = strayWorktree(c, 'wt-b');
    mkdirSync(join(c.wt, 'docs', 'sub'), { recursive: true });
    const r = run(args(['--add-dir', other, '--add-dir', join(c.wt, 'docs', 'sub')]));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${commandLine(expectedWords({ model: policyValue('tiers', 'anthropic', 'fast'), addDirs: [other, join(c.wt, 'docs', 'sub')] }))}\n`);
  });

  it('prints the same line from another working folder', () => {
    const here = run(args(), { cwd: tmp });
    const there = run(args(), { cwd: c.root });
    assert.equal(here.code, 0, here.err);
    assert.notEqual(here.out, '');
    assert.equal(here.out, there.out);
  });

  it('prints the command, writes nothing and exits 1 when --confirm meets a test override without MAGCC_SESSIONS_TEST=1', () => {
    const r = run(args(['--confirm']), { env: { MAGCC_SESSIONS_TEST: undefined } });
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.ok(r.err.includes('MAGCC_SESSIONS_TEST=1'), r.err);
    assert.ok(r.err.includes(commandLine(expectedWords({ model: policyValue('tiers', 'anthropic', 'fast') }))), 'the command is still given, to run by hand');
    assert.deepEqual(callsTo('--bg'), []);
    assert.equal(existsSync(registry), false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('launch: what it refuses', () => {
  let c;
  let promptFile;
  before(() => {
    c = makeCase({ journal: false });
    promptFile = join(c.root, 'prompt.txt');
    writeFileSync(promptFile, PROMPT_TEXT);
  });

  const launchArgs = (over = {}, extra = []) => [
    'launch', `--name=${over['name'] ?? 'PLAN-T'}`, '--plan', over['plan'] ?? PLAN_REL, '--worktree', over['worktree'] ?? c.wt,
    '--tier', over['tier'] ?? 'fast', '--prompt-file', over['promptFile'] ?? promptFile, ...extra,
  ];
  const refused = (r, code, label) => {
    assert.equal(r.code, 1, `${label}: ${r.err}`);
    assert.equal(r.out, '', label);
    assert.match(r.err, new RegExp(`^Refused \\(${code}\\): `, 'm'), `${label}: ${r.err}`);
    assert.deepEqual(callsTo('--bg'), [], `${label}: nothing was launched`);
    assert.equal(existsSync(registry), false, `${label}: nothing was written`);
  };
  const promptWith = (name, bytes) => {
    const file = join(c.root, name);
    writeFileSync(file, bytes);
    return file;
  };

  it('refuses a name that is not 1 to 64 characters of letters, digits, dot, dash and underscore, starting with a letter or a digit', () => {
    for (const name of ['bad name', '-lead', '.lead', 'x'.repeat(65), 'a/b', 'a;b']) refused(run(launchArgs({ name })), 'invalid-name', name);
    assert.equal(run(launchArgs({ name: 'x'.repeat(64) })).code, 0, '64 characters are fine');
    assert.equal(run(launchArgs({ name: 'A.b_c-1' })).code, 0);
  });

  it('refuses a name that the harness already lists, or that the journal already holds for a session that is not closed', () => {
    setAgents([{ id: '99999999', cwd: '/work', kind: 'background', startedAt: 1, sessionId: '99999999-0000-4000-8000-000000000009', name: 'PLAN-T', state: 'working', pid: 41009 }]);
    refused(run(launchArgs()), 'name-taken', 'listed by the harness');
    setAgents([]);
    writeJournal([{ schema: 1, ts: LAUNCH, event: 'launched', name: 'PLAN-T', ref: '99999999', sessionId: '99999999-0000-4000-8000-000000000009' }]);
    const r = run(launchArgs());
    assert.equal(r.code, 1);
    assert.match(r.err, /^Refused \(name-taken\): /m);
    rmSync(registry, { recursive: true, force: true });
    writeJournal([
      { schema: 1, ts: LAUNCH, event: 'launched', name: 'PLAN-T', ref: '99999999', sessionId: '99999999-0000-4000-8000-000000000009' },
      { schema: 1, ts: VERDICT, event: 'closed', name: 'PLAN-T', ref: '99999999', sessionId: '99999999-0000-4000-8000-000000000009' },
    ]);
    assert.equal(run(launchArgs()).code, 0, 'the name of a closed session is free again');
  });

  it('refuses a worktree that is relative, missing, not a git worktree, or the main worktree of the repository', () => {
    const plain = join(c.root, 'plain');
    mkdirSync(plain);
    for (const [label, worktree] of [['relative', 'wt-t'], ['missing', join(c.root, 'missing')], ['not git', plain], ['the main worktree', c.repo]]) {
      refused(run(launchArgs({ worktree })), 'invalid-worktree', label);
    }
  });

  it('refuses a plan that is outside the worktree, not a .agent.md file, or not there', () => {
    writeFileSync(join(c.wt, 'notes.md'), 'x');
    for (const [label, plan] of [
      ['in the main worktree', join(c.repo, PLAN_REL)], ['not .agent.md', 'notes.md'], ['missing', 'docs/plans/missing.agent.md'], ['above the worktree', '../repo/docs/plans/plan-t.agent.md'],
    ]) {
      refused(run(launchArgs({ plan })), 'invalid-plan', label);
    }
    assert.equal(run(launchArgs({ plan: join(c.wt, PLAN_REL) })).code, 0, 'an absolute path inside the worktree is fine');
  });

  it('refuses an empty prompt, a prompt with a NUL byte, and a prompt that is too long once the instructions are added', () => {
    refused(run(launchArgs({ promptFile: promptWith('empty.txt', ' \n\t\n') })), 'prompt-empty', 'empty');
    refused(run(launchArgs({ promptFile: promptWith('nul.txt', Buffer.from('before\0after')) })), 'prompt-invalid', 'NUL');
    refused(run(launchArgs({ promptFile: promptWith('big.txt', 'x'.repeat(120 * 1024)) })), 'prompt-too-long', 'at the limit before the instructions are added');
    refused(run(launchArgs({ promptFile: join(c.root, 'missing.txt') })), 'prompt-unreadable', 'missing file');
  });

  it('refuses a permission mode above the one of the caller, bypassPermissions and dontAsk, a mode outside the table', () => {
    for (const mode of ['auto', 'bypassPermissions', 'dontAsk', 'yolo', 'AUTO']) {
      refused(run(launchArgs({}, ['--permission-mode', mode])), 'permission-refused', mode);
    }
    const kept = readFileSync(settings, 'utf8');
    try {
      writeFileSync(settings, JSON.stringify({ permissions: { defaultMode: 'auto' } }));
      assert.equal(run(launchArgs({}, ['--permission-mode', 'auto'])).code, 0, 'a caller in auto may ask for auto');
      refused(run(launchArgs({}, ['--permission-mode', 'bypassPermissions'])), 'permission-refused', 'bypassPermissions even from auto');
      rmSync(settings);
      refused(run(launchArgs({}, ['--permission-mode', 'plan'])), 'permission-refused', 'reference that cannot be read');
      assert.equal(run(launchArgs()).code, 0, 'inheriting needs no reference');
    } finally {
      writeFileSync(settings, kept);
    }
  });

  it('refuses unknown tiers and apex without a policy entry', () => {
    for (const tier of ['inherit', 'FAST', 'bogus']) refused(run(launchArgs({ tier })), 'invalid-tier', tier);
    // R2 admits apex only when the selected policy defines it.
    const apex = run(launchArgs({ tier: 'apex' }));
    assert.equal(apex.code, 1);
    assert.equal(apex.out, '');
    assert.deepEqual(callsTo('--bg'), []);
    assert.equal(existsSync(registry), false);
  });

  it('refuses a directory that is outside every worktree of the repository, missing, or reached through a link', () => {
    const outside = join(c.root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(c.wt, 'link-out'));
    const unrelated = makeCase({ journal: false });
    for (const [label, dir] of [
      ['outside', outside], ['the parent of the worktrees', c.root], ['missing', join(c.wt, 'missing')], ['a link that leaves the worktree', join(c.wt, 'link-out')],
      ['a worktree of another repository', unrelated.wt], ['relative', 'docs'],
    ]) {
      refused(run(launchArgs({}, ['--add-dir', dir])), 'add-dir-refused', label);
    }
    refused(run(launchArgs({}, ['--add-dir', join(c.wt, 'docs'), '--add-dir', outside])), 'add-dir-refused', 'one bad directory refuses them all');
  });

  it('says there is no adapter for a harness other than claude-code and opencode, and runs nothing', () => {
    // R2: opencode now has an adapter; pi and nonsense keep the refusal.
    for (const harness of ['pi', 'nonsense']) {
      const r = run(launchArgs({}, ['--harness', harness]));
      assert.equal(r.code, 1, harness);
      assert.equal(r.out, '', harness);
      assert.ok(r.err.includes('no adapter'), `${harness}: ${r.err}`);
      assert.match(r.err, /^Refused \(no-adapter\): /m);
    }
    const confirmed = run(launchArgs({}, ['--harness', 'pi', '--confirm']));
    assert.equal(confirmed.code, 1);
    assert.ok(confirmed.err.includes('no adapter'));
    assert.deepEqual(harnessCalls(), [], 'the harness was never run');
    assert.equal(existsSync(registry), false);
  });

  it('does not refuse the opencode harness for lack of an adapter', () => {
    // R2: opencode is in the closed registry. What else launch does for it without configuration is not asserted here.
    const r = run(launchArgs({}, ['--harness', 'opencode']));
    assert.doesNotMatch(r.err, /no-adapter|no adapter/);
  });

  it('exits 1 on --confirm when no address of the orchestrator was set, and launches nothing', () => {
    setAgents([]);
    refused(run(launchArgs({}, ['--confirm'])), 'orchestrator-not-set', 'no address');
  });
});

// ---------------------------------------------------------------------------------------------
describe('orchestrator: the address that the sessions report to', () => {
  const ORCH = { pid: 41002, cwd: '/work/main', kind: 'interactive', startedAt: 1796925264950, sessionId: SID_O, name: 'ORCH-MAIN', status: 'busy' };
  const SECOND = { ...ORCH, pid: 41003, sessionId: '0f0f0f0f-0000-4000-8000-0000000000b3', name: 'ORCH-SECOND' };

  it('sets the address by the exact, unique name that the harness lists, and writes one orchestrator line', () => {
    setAgents([ORCH, SECOND]);
    const r = run(['orchestrator', '--set', '--name', 'ORCH-MAIN']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, 'Orchestrator address set: ORCH-MAIN (0f0f0f0f).\n');
    const lines = journalLines();
    assert.equal(lines.length, 1);
    const line = withoutTs(lines[0]);
    for (const [key, value] of Object.entries({ schema: 1, event: 'orchestrator', name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_O, pid: 41002 })) {
      assert.equal(line[key], value, key);
    }
    assert.deepEqual(readdirSync(registry), ['journal.jsonl']);
  });

  it('refuses a name that is not listed, or that two sessions carry, and writes nothing', () => {
    setAgents([ORCH, { ...SECOND, name: 'ORCH-MAIN' }]);
    for (const [name, code] of [['ORCH-MAIN', 'name-ambiguous'], ['orch-main', 'name-not-found'], ['ORCH', 'name-not-found'], ['NOBODY', 'name-not-found']]) {
      const r = run(['orchestrator', '--set', '--name', name]);
      assert.equal(r.code, 1, name);
      assert.match(r.err, new RegExp(`^Refused \\(${code}\\): `, 'm'));
      assert.equal(existsSync(registry), false, name);
    }
  });

  it('refuses when the harness cannot be read: an address that cannot be checked is not posted', () => {
    writeFileSync(join(harnessDir, 'agents-fail'), '');
    const r = run(['orchestrator', '--set', '--name', 'ORCH-MAIN']);
    assert.equal(r.code, 1);
    assert.equal(existsSync(registry), false);
  });

  it('reads the address back, as text and as JSON; the last one set wins', () => {
    setAgents([ORCH, SECOND]);
    assert.equal(run(['orchestrator', '--set', '--name', 'ORCH-MAIN']).code, 0);
    const text = run(['orchestrator']);
    assert.equal(text.code, 0);
    assert.equal(text.out, 'ORCH-MAIN (0f0f0f0f)\n');
    const json = run(['orchestrator', '--json']);
    assert.equal(json.code, 0);
    const [posted] = journalLines();
    assert.deepEqual(JSON.parse(json.out), { name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_O, pid: 41002, setAt: posted['ts'] });
    assert.equal(json.out, `${JSON.stringify(JSON.parse(json.out), null, 2)}\n`, 'two-space indented');
    assert.equal(run(['orchestrator', '--set', '--name', 'ORCH-SECOND']).code, 0);
    assert.equal(run(['orchestrator']).out, 'ORCH-SECOND (0f0f0f0f)\n');
    assert.equal(JSON.parse(run(['orchestrator', '--json']).out)['name'], 'ORCH-SECOND');
    assert.equal(journalLines().length, 2, 'the first line is kept: the journal only grows');
  });

  it('exits 1 with a message on stderr, and nothing on stdout, when no address was set', () => {
    for (const args of [['orchestrator'], ['orchestrator', '--json']]) {
      const r = run(args);
      assert.equal(r.code, 1);
      assert.equal(r.out, '');
      assert.equal(r.err, 'No orchestrator address set: run "orchestrator --set --name <name>" first.\n');
    }
  });

  it('never reads the address from a launched line, only from an orchestrator line', () => {
    writeJournal([{ schema: 1, ts: LAUNCH, event: 'launched', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T }]);
    assert.equal(run(['orchestrator']).code, 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('launch --confirm: the session is launched in the background and recorded', () => {
  const ORCH = { pid: 41002, cwd: '/work/main', kind: 'interactive', startedAt: 1796925264950, sessionId: SID_O, name: 'ORCH-MAIN', status: 'busy' };

  it('runs the harness once with the expected arguments in the worktree, and appends a launched line', () => {
    const c = makeCase({ journal: false });
    const promptFile = join(c.root, 'prompt.txt');
    writeFileSync(promptFile, PROMPT_TEXT);
    setAgents([ORCH]);
    assert.equal(run(['orchestrator', '--set', '--name', 'ORCH-MAIN']).code, 0);
    setAgentsAfter([ORCH, { id: '1234abcd', pid: 100002, cwd: c.wt, kind: 'background', startedAt: 2, sessionId: SID_T, name: 'PLAN-T', status: 'busy', state: 'working' }]);

    const r = run(['launch', '--name', 'PLAN-T', '--plan', PLAN_REL, '--worktree', c.wt, '--tier', 'fast', '--prompt-file', promptFile, '--confirm']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, 'Launched PLAN-T (1234abcd). Follow it with "status"; close it with "close PLAN-T".\n');

    const launches = callsTo('--bg');
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0]['argv'], [
      '--bg', '-n', 'PLAN-T', '--model', policyValue('tiers', 'anthropic', 'fast'), `${PROMPT_TEXT.trimEnd()}${suffixFor(TOOL, 'PLAN-T')}`,
    ]);
    assert.equal(realpathSync(launches[0]['cwd']), c.wt, 'the session starts in its worktree');

    const lines = journalLines();
    assert.deepEqual(lines.map((line) => line['event']), ['orchestrator', 'launched']);
    assert.deepEqual(withoutTs(lines[1]), {
      schema: 1, event: 'launched', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, pid: 100002, plan: join(c.wt, PLAN_REL), repo: c.repo, worktree: c.wt, state: 'working',
      harness: 'claude-code', sessionNumber: 1,
    });
    assert.deepEqual(readdirSync(registry), ['journal.jsonl'], 'no entry file: the hooks write those');
  });

  it('writes no launched line when the harness fails to launch', () => {
    const c = makeCase({ journal: false });
    const promptFile = join(c.root, 'prompt.txt');
    writeFileSync(promptFile, PROMPT_TEXT);
    setAgents([ORCH]);
    assert.equal(run(['orchestrator', '--set', '--name', 'ORCH-MAIN']).code, 0);
    const before = journalText();
    writeFileSync(join(harnessDir, 'launch-exit'), '1');
    const r = run(['launch', '--name', 'PLAN-T', '--plan', PLAN_REL, '--worktree', c.wt, '--tier', 'fast', '--prompt-file', promptFile, '--confirm']);
    assert.equal(r.code, 1);
    assert.equal(journalText(), before);
  });
});

// ---------------------------------------------------------------------------------------------
describe('verdict', () => {
  it('refuses a session that the tool did not launch, and writes nothing', () => {
    const r = run(['verdict', '--name', 'UNKNOWN', '--closable']);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.match(r.err, /^Refused \(not-registered\): /m);
    assert.equal(existsSync(registry), false);
  });

  it('refuses a session that is alive in the harness but was not launched by the tool', () => {
    setAgents([{ id: '99999999', cwd: '/work', kind: 'background', startedAt: 1, sessionId: '99999999-0000-4000-8000-000000000009', name: 'STRANGER', state: 'working', pid: 41009 }]);
    const r = run(['verdict', '--name', 'STRANGER', '--closable']);
    assert.equal(r.code, 1);
    assert.match(r.err, /^Refused \(not-registered\): /m);
    assert.equal(existsSync(registry), false);
  });

  it('records the verdict of a launched session, with its name, short id and session id', () => {
    makeCase({ verdict: null });
    const before = journalLines();
    const closable = run(['verdict', '--name', 'PLAN-T', '--closable']);
    assert.equal(closable.code, 0, closable.err);
    assert.equal(closable.out, 'Verdict recorded: closable (PLAN-T).\n');
    const remaining = run(['verdict', '--name', 'PLAN-T', '--remaining']);
    assert.equal(remaining.code, 0);
    assert.equal(remaining.out, 'Verdict recorded: remaining (PLAN-T).\n');
    const added = journalLines().slice(before.length).map(withoutTs);
    assert.deepEqual(added, [
      { schema: 1, event: 'verdict', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, verdict: 'closable' },
      { schema: 1, event: 'verdict', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, verdict: 'remaining' },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('status', () => {
  const ALPHA_PLAN = '/work/alpha/plan.agent.md';
  const ORCH_TS = '2026-12-10T19:00:00.000Z';
  const ALPHA_TS = '2026-12-10T19:17:00.000Z';
  const ARTIFACTS = [{ type: 'branch', ref: 'feat/x', at: '2026-12-10T19:30:00.000Z' }];

  function seed() {
    writeJournal([
      { schema: 1, ts: ORCH_TS, event: 'orchestrator', name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_O, pid: 41002, state: 'working' },
      {
        schema: 1, ts: ALPHA_TS, event: 'launched', name: 'PLAN-ALPHA', ref: 'a1b2c3d4', sessionId: SID_A, pid: 41001, plan: ALPHA_PLAN, repo: '/work/repo', worktree: '/work/alpha', state: 'working',
      },
    ]);
    writeFileSync(join(registry, `${SID_A}.json`), JSON.stringify({ sessionId: SID_A, pid: 344535, cwd: '/work/alpha', status: 'open', artifacts: ARTIFACTS }));
    writeFileSync(join(harnessDir, 'agents.json'), fixtureText('agents-working.json'));
  }

  it('reads adr and board artifacts without warning', () => {
    seed();
    const artifacts = [
      { type: 'adr', ref: 'docs/ADR-test.md', at: ALPHA_TS },
      { type: 'board', ref: 'docs/test-board.md', at: ALPHA_TS },
    ];
    writeFileSync(join(registry, `${SID_A}.json`), JSON.stringify({
      sessionId: SID_A, cwd: '/work/alpha', status: 'open', artifacts,
    }));
    const r = run(['list', '--json']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out).sessions.find((session) => session.sessionId === SID_A)?.artifacts, artifacts, 'the public reader keeps both artifact types');
    assert.doesNotMatch(r.err, /warn(?:ing)?/i);
  });

  it('prints the address of the orchestrator, then one line per session; sessions not launched by the tool are marked unmanaged', () => {
    seed();
    const r = run(['status']);
    assert.equal(r.code, 0, r.err);
    const lines = r.out.split('\n');
    assert.equal(lines.pop(), '', 'ends with a newline');
    assert.equal(lines[0], 'Orchestrator: ORCH-MAIN (0f0f0f0f)');
    assert.deepEqual(sorted(lines.slice(1)), sorted([
      'working  0f0f0f0f  ORCH-MAIN',
      'working  a1b2c3d4  PLAN-ALPHA - plan.agent.md',
      'done     deadbeef  PLAN-FINISHED [unmanaged - never closable]',
    ]));
  });

  it('says so when no address was set and no session is there', () => {
    const empty = run(['status']);
    assert.equal(empty.code, 0);
    assert.equal(empty.out, 'Orchestrator: address not set\n(no session)\n');
    setAgents([{ id: 'deadbeef', cwd: '/work/main', kind: 'background', startedAt: 1, sessionId: 'deadbeef-0000-4000-8000-0000000000c3', name: 'PLAN-FINISHED', state: 'done' }]);
    assert.equal(run(['status']).out, 'Orchestrator: address not set\ndone     deadbeef  PLAN-FINISHED [unmanaged - never closable]\n');
  });

  it('--json prints the snapshot, two-space indented: schema, time, address, and the sessions with their fields', () => {
    seed();
    const r = run(['status', '--json']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${JSON.stringify(JSON.parse(r.out), null, 2)}\n`);
    const snap = JSON.parse(r.out);
    assert.deepEqual(sorted(Object.keys(snap)), ['generatedAt', 'orchestrator', 'schema', 'sessions']);
    assert.equal(snap['schema'], 1);
    assert.match(snap['generatedAt'], ISO);
    assert.deepEqual(snap['orchestrator'], { name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_O, pid: 41002, setAt: ORCH_TS });
    const byName = (wanted) => snap['sessions'].find((x) => x['name'] === wanted);
    assert.deepEqual(byName('PLAN-ALPHA'), {
      name: 'PLAN-ALPHA', ref: 'a1b2c3d4', sessionId: SID_A, pid: 41001, plan: ALPHA_PLAN, repo: '/work/repo', worktree: '/work/alpha', state: 'working',
      launchedAt: ALPHA_TS, closedAt: null, lastEvent: 'launched', artifacts: ARTIFACTS, unmanaged: false,
    });
    assert.equal(byName('PLAN-FINISHED')['unmanaged'], true);
    assert.equal(byName('PLAN-FINISHED')['state'], 'done');
    assert.equal(byName('PLAN-FINISHED')['plan'], null);
    assert.equal(snap['sessions'].length, 3);
  });

  it('writes a state line only when the state of a launched session changed since the last line that recorded it', () => {
    seed();
    const initial = journalText();
    assert.equal(run(['status']).code, 0);
    assert.equal(run(['status', '--json']).code, 0);
    assert.equal(journalText(), initial, 'same states as recorded: nothing is written, however often it is asked');

    const agents = JSON.parse(fixtureText('agents-working.json'));
    agents.find((a) => a['name'] === 'PLAN-ALPHA')['state'] = 'done';
    setAgents(agents);
    assert.equal(run(['status']).code, 0);
    assert.equal(run(['status']).code, 0);
    const added = journalLines().slice(2);
    assert.equal(added.length, 1, 'one change, one line, not one per call');
    assert.deepEqual(withoutTs(added[0]), { schema: 1, event: 'state', name: 'PLAN-ALPHA', ref: 'a1b2c3d4', sessionId: SID_A, state: 'done' });

    agents.find((a) => a['name'] === 'PLAN-ALPHA')['state'] = 'working';
    setAgents(agents);
    assert.equal(run(['status']).code, 0);
    assert.deepEqual(journalLines().slice(3).map((line) => line['state']), ['working']);
  });

  it('never records the state of a session it did not launch', () => {
    seed();
    const agents = JSON.parse(fixtureText('agents-working.json'));
    agents.find((a) => a['name'] === 'PLAN-FINISHED')['state'] = 'failed';
    setAgents(agents);
    const before = journalText();
    assert.equal(run(['status']).code, 0);
    assert.equal(journalText(), before);
  });

  it('records nothing when the harness cannot be read', () => {
    seed();
    writeFileSync(join(harnessDir, 'agents-fail'), '');
    const before = journalText();
    const r = run(['status']);
    assert.notEqual(r.code, 2);
    assert.equal(journalText(), before);
  });

  it('creates no entry file: only the hooks write those', () => {
    seed();
    const before = readdirSync(registry).sort();
    assert.equal(run(['status']).code, 0);
    assert.deepEqual(readdirSync(registry).sort(), before);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close: refused, reason by reason (a real repository, a real local remote)', () => {
  /** `close --check --json` on the case: the answer and what it left behind. */
  function check(c, args = []) {
    const before = journalText();
    const r = runCase(c, ['close', 'PLAN-T', '--check', '--json', ...args]);
    assert.equal(journalText(), before, '--check writes nothing');
    assert.deepEqual(callsTo('stop'), [], '--check stops nothing');
    return r;
  }
  const expectRefusedWith = (r, reasons) => {
    assert.equal(r.code, 1, `${r.out}${r.err}`);
    const body = JSON.parse(r.out);
    assert.deepEqual(sorted(Object.keys(body)), ['closable', 'reasons']);
    assert.equal(body['closable'], false);
    assert.deepEqual(sorted(body['reasons']), sorted(reasons));
  };

  it('SY-14: refuses to close when the artifact history is incomplete', () => {
    const c = makeCase();
    writeFileSync(join(registry, `${SID_T}.json`), JSON.stringify({
      sessionId: SID_T, status: 'open', cwd: c.wt, artifactsIncomplete: true, artifacts: [],
    }));
    expectRefusedWith(check(c), ['facts-unreadable']);
  });

  const SCENARIOS = [
    ['session-active', ['session-active'], () => makeCase({ agentState: 'working' })],
    ['verdict-missing', ['verdict-missing'], () => makeCase({ verdict: null })],
    ['verdict-remaining', ['verdict-remaining'], () => makeCase({ verdict: 'remaining' })],
    ['verdict-stale: a commit is later than the verdict', ['verdict-stale'], () => makeCase({ verdictTs: '2025-12-31T00:00:00.000Z' })],
    ['plan-not-done: the plan is not done on origin/main', ['plan-not-done'], () => makeCase({ planStatus: 'in-progress' })],
    ['state-unreadable: the harness no longer lists the session', ['state-unreadable'], () => makeCase({ listed: false })],
    ['worktree-dirty: an untracked file in the launch worktree', ['worktree-dirty'], () => {
      const c = makeCase();
      writeFileSync(join(c.wt, 'scratch.txt'), 'x');
      return c;
    }],
    ['worktree-dirty: a tracked file changed in the launch worktree', ['worktree-dirty'], () => {
      const c = makeCase();
      writeFileSync(join(c.wt, PLAN_REL), planText('in-progress'));
      return c;
    }],
    ['unpushed-commits: a commit on the launch branch that was not pushed', ['unpushed-commits'], () => {
      const c = makeCase();
      writeFileSync(join(c.wt, 'work.txt'), 'x');
      git(c.wt, ['add', 'work.txt']);
      git(c.wt, ['commit', '-q', '-m', 'work'], { date: '2026-01-02T00:00:00Z' });
      return c;
    }],
    ['unpushed-commits: a branch made after the launch, on no worktree, never pushed', ['unpushed-commits'], () => {
      const c = makeCase();
      branchAt(c, 'feat/extra', '2026-06-01T01:00:00Z');
      return c;
    }],
    ['worktree-dirty: a worktree made after the launch, dirty', ['worktree-dirty'], () => {
      const c = makeCase();
      writeFileSync(join(strayWorktree(c, 'wt-stray'), 'scratch.txt'), 'x');
      return c;
    }],
    ['unknown-branch: the launch worktree is on a detached head', ['unknown-branch'], () => {
      const c = makeCase();
      git(c.wt, ['checkout', '-q', '--detach']);
      return c;
    }],
  ];
  for (const [label, reasons, build] of SCENARIOS) {
    it(`refuses with ${label}`, () => {
      const c = build();
      expectRefusedWith(check(c), reasons);
    });
  }

  it('refuses with every reason that applies, not only the first', () => {
    const c = makeCase({ planStatus: 'in-progress', verdict: null, agentState: 'working' });
    writeFileSync(join(c.wt, 'scratch.txt'), 'x');
    expectRefusedWith(check(c), ['session-active', 'plan-not-done', 'worktree-dirty', 'verdict-missing']);
  });

  it('refuses with facts-unreadable when the remote cannot be read', () => {
    const c = makeCase({ remote: 'garbage' });
    const r = check(c);
    assert.equal(r.code, 1);
    assert.ok(JSON.parse(r.out)['reasons'].includes('facts-unreadable'), r.out);
  });

  it('refuses a session that is not registered, with that reason alone, and writes nothing', () => {
    const c = makeCase();
    const before = otherThanState(journalLines());
    const r = runCase(c, ['close', 'UNKNOWN', '--json']);
    assert.equal(r.code, 1);
    const body = JSON.parse(r.out);
    assert.equal(body['ok'], false);
    assert.deepEqual(body['reasons'], ['not-registered']);
    assert.deepEqual(otherThanState(journalLines()), before, 'nothing to say about a session the tool does not know');
    assert.deepEqual(callsTo('stop'), []);
  });

  it('refuses a session that the harness lists but the tool did not launch', () => {
    const c = makeCase();
    setAgents([{ id: '99999999', cwd: c.wt, kind: 'background', startedAt: 1, sessionId: '99999999-0000-4000-8000-000000000009', name: 'STRANGER', state: 'done' }]);
    const r = runCase(c, ['close', 'STRANGER', '--check', '--json']);
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.out), { closable: false, reasons: ['not-registered'] });
    assert.deepEqual(callsTo('stop'), []);
  });

  it('records a close-refused line with the reasons when it refuses for real, and says them as text on stderr', () => {
    const c = makeCase({ planStatus: 'in-progress', verdict: null });
    const before = journalLines().length;
    const r = runCase(c, ['close', 'PLAN-T']);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    const lines = r.err.split('\n').filter(Boolean);
    assert.equal(lines[0], 'Close refused for "PLAN-T":');
    assert.deepEqual(sorted(lines.slice(1).map((line) => /^ {2}- ([a-z-]+)\b/.exec(line)?.[1])), ['plan-not-done', 'verdict-missing']);
    const added = journalLines().slice(before).filter((line) => line['event'] === 'close-refused').map(withoutTs);
    assert.equal(added.length, 1);
    const { state: _state, ...refusedLine } = added[0];
    assert.deepEqual({ ...refusedLine, reasons: sorted(refusedLine['reasons']) }, {
      schema: 1, event: 'close-refused', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, reasons: ['plan-not-done', 'verdict-missing'],
    });
    assert.deepEqual(callsTo('stop'), []);
  });

  it('with --json, prints { ok: false, reasons } and still records the refusal', () => {
    const c = makeCase({ verdict: null });
    const r = runCase(c, ['close', 'PLAN-T', '--json']);
    assert.equal(r.code, 1);
    const body = JSON.parse(r.out);
    assert.equal(body['ok'], false);
    assert.deepEqual(body['reasons'], ['verdict-missing']);
    assert.equal(journalLines().filter((line) => line['event'] === 'close-refused').length, 1);
  });

  it('closes nothing when the harness cannot be read', () => {
    const c = makeCase();
    writeFileSync(join(harnessDir, 'agents-fail'), '');
    const r = runCase(c, ['close', 'PLAN-T']);
    assert.equal(r.code, 1);
    assert.deepEqual(callsTo('stop'), []);
    assert.equal(journalLines().some((line) => line['event'] === 'closed'), false);
  });

  it('closes nothing when a test override is set without MAGCC_SESSIONS_TEST=1', () => {
    const c = makeCase();
    const before = journalText();
    const r = runCase(c, ['close', 'PLAN-T'], { env: { MAGCC_SESSIONS_TEST: undefined } });
    assert.equal(r.code, 1);
    assert.deepEqual(callsTo('stop'), []);
    assert.equal(journalText(), before);
  });

  it('designates the session by --session-id strictly: an id that is not the one of a recorded session of that name is refused', () => {
    const c = makeCase();
    const r = runCase(c, ['close', 'PLAN-T', '--session-id', '99999999-0000-4000-8000-000000000009']);
    assert.equal(r.code, 1);
    assert.match(r.err, /^Refused \(ambiguous-target\): /m);
    assert.deepEqual(callsTo('stop'), []);
    const ok = runCase(c, ['close', 'PLAN-T', '--session-id', SID_T, '--check', '--json']);
    assert.equal(ok.code, 0, ok.err);
    assert.deepEqual(JSON.parse(ok.out), { closable: true, reasons: [] });
  });
});

// ---------------------------------------------------------------------------------------------
describe('close: which worktrees and branches are checked', () => {
  const closable = (c, args = []) => {
    const r = runCase(c, ['close', 'PLAN-T', '--check', '--json', ...args]);
    return { code: r.code, body: JSON.parse(r.out) };
  };
  const FUTURE = (hours) => new Date(new Date().getTime() + hours * 3600_000).toISOString();

  it('lets a session close when everything is clean, pushed, merged-or-absent and approved', () => {
    const c = makeCase();
    assert.deepEqual(closable(c), { code: 0, body: { closable: true, reasons: [] } });
  });

  it('does not look at the main worktree: a dirty one, or one with unpushed work, is not the session\'s', () => {
    const c = makeCase();
    writeFileSync(join(c.repo, 'mine.txt'), 'someone else is working here');
    assert.deepEqual(closable(c), { code: 0, body: { closable: true, reasons: [] } });
  });

  it('does not look at a branch that is older than the launch, even with commits that were never pushed', () => {
    const c = makeCase();
    branchAt(c, 'feat/old', '2026-01-02T00:00:00Z');
    assert.deepEqual(closable(c), { code: 0, body: { closable: true, reasons: [] } });
  });

  it('looks at a branch that is older than the launch when an artifact of the session names it', () => {
    const c = makeCase();
    branchAt(c, 'feat/old', '2026-01-02T00:00:00Z');
    writeFileSync(join(registry, `${SID_T}.json`), JSON.stringify({
      sessionId: SID_T, status: 'open', cwd: c.wt, artifacts: [{ type: 'branch', ref: 'feat/old', at: '2026-06-01T01:00:00.000Z' }],
    }));
    assert.deepEqual(closable(c), { code: 1, body: { closable: false, reasons: ['unpushed-commits'] } });
  });

  it('lets a worktree made after the launch close when it is clean and its branch is pushed', () => {
    const c = makeCase();
    strayWorktree(c, 'wt-stray');
    assert.deepEqual(closable(c), { code: 0, body: { closable: true, reasons: [] } });
  });

  it('does not look at a worktree that existed before the launch, dirty or not', () => {
    const c = makeCase({ launchTs: FUTURE(24), verdictTs: FUTURE(48) });
    writeFileSync(join(strayWorktree(c, 'wt-stray'), 'scratch.txt'), 'x');
    assert.deepEqual(closable(c), { code: 0, body: { closable: true, reasons: [] } });
  });

  it('looks at a worktree that existed before the launch when an artifact of the session names it', () => {
    const c = makeCase({ launchTs: FUTURE(24), verdictTs: FUTURE(48) });
    const stray = strayWorktree(c, 'wt-stray');
    writeFileSync(join(stray, 'scratch.txt'), 'x');
    writeFileSync(join(registry, `${SID_T}.json`), JSON.stringify({
      sessionId: SID_T, status: 'open', cwd: c.wt, artifacts: [{ type: 'worktree', ref: stray, at: '2026-06-01T01:00:00.000Z' }],
    }));
    assert.deepEqual(closable(c), { code: 1, body: { closable: false, reasons: ['worktree-dirty'] } });
  });

  it('looks at a worktree that existed before the launch when it is the folder the hook saw the session work in', () => {
    const c = makeCase({ launchTs: FUTURE(24), verdictTs: FUTURE(48) });
    const stray = strayWorktree(c, 'wt-stray');
    writeFileSync(join(stray, 'scratch.txt'), 'x');
    writeFileSync(join(registry, `${SID_T}.json`), JSON.stringify({ sessionId: SID_T, status: 'open', cwd: stray, artifacts: [] }));
    assert.deepEqual(closable(c), { code: 1, body: { closable: false, reasons: ['worktree-dirty'] } });
  });

  it('always looks at the launch worktree, even one that existed before the launch', () => {
    const c = makeCase({ launchTs: FUTURE(24), verdictTs: FUTURE(48) });
    writeFileSync(join(c.wt, 'scratch.txt'), 'x');
    assert.deepEqual(closable(c), { code: 1, body: { closable: false, reasons: ['worktree-dirty'] } });
  });

  it('fetches before it reads the plan: a plan marked done on the remote after the last fetch counts', () => {
    const c = makeCase({ planStatus: 'in-progress' });
    const clone = join(c.root, 'clone');
    git(c.root, ['clone', '-q', c.bare, clone]);
    writeFileSync(join(clone, PLAN_REL), planText('done'));
    git(clone, ['commit', '-q', '-am', 'done'], { date: '2026-01-02T00:00:00Z' });
    git(clone, ['push', '-q', 'origin', 'HEAD:main']);
    assert.match(git(c.repo, ['show', `origin/main:${PLAN_REL}`]), /status: in-progress/, 'before: the local view is stale');
    assert.deepEqual(closable(c), { code: 0, body: { closable: true, reasons: [] } });
  });

  it('reads the plan on the branch that --base names', () => {
    const c = makeCase();
    const clone = join(c.root, 'clone');
    git(c.root, ['clone', '-q', c.bare, clone]);
    writeFileSync(join(clone, PLAN_REL), planText('in-progress'));
    git(clone, ['commit', '-q', '-am', 'reopened'], { date: '2026-01-02T00:00:00Z' });
    git(clone, ['push', '-q', 'origin', 'HEAD:trunk']);
    assert.equal(closable(c).code, 0, 'main says done');
    assert.deepEqual(closable(c, ['--base', 'trunk']), { code: 1, body: { closable: false, reasons: ['plan-not-done'] } });
  });
});

// ---------------------------------------------------------------------------------------------
describe('close: accepted', () => {
  it('stops the session by its short id, records a closed line, and says so; the conversation is kept', () => {
    const c = makeCase();
    const before = journalLines().length;
    const r = runCase(c, ['close', 'PLAN-T']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.out.split('\n'), ['Closed "PLAN-T" (the conversation is kept).', 'Note: no forge was asked for merge requests (local remote).', '']);
    assert.deepEqual(callsTo('stop').map((call) => call['argv']), [['stop', '1234abcd']]);
    assert.deepEqual(harnessCalls().filter((call) => !['agents', 'stop'].includes(call['argv'][0])), [], 'nothing else was run: no rm, no kill');
    const added = journalLines().slice(before).filter((line) => line['event'] !== 'state').map(withoutTs);
    assert.equal(added.length, 1, 'a state line may come first, when the state changed since the launch; nothing else');
    const { state: _state, ...closed } = added[0];
    assert.deepEqual(closed, { schema: 1, event: 'closed', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T });
  });

  it('with --json, prints { ok: true, reasons: [] }', () => {
    const c = makeCase();
    const r = runCase(c, ['close', 'PLAN-T', '--json']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(r.out);
    assert.equal(body['ok'], true);
    assert.deepEqual(body['reasons'], []);
    assert.equal(callsTo('stop').length, 1);
  });

  it('with --check, says closable and stops nothing and writes nothing', () => {
    const c = makeCase();
    const before = journalText();
    const r = runCase(c, ['close', 'PLAN-T', '--check', '--json']);
    assert.equal(r.code, 0);
    assert.equal(r.out, `${JSON.stringify({ closable: true, reasons: [] }, null, 2)}\n`);
    assert.equal(journalText(), before);
    assert.deepEqual(callsTo('stop'), []);
    const plain = runCase(c, ['close', 'PLAN-T', '--check']);
    assert.equal(plain.code, 0);
    assert.equal(journalText(), before);
    assert.deepEqual(callsTo('stop'), []);
  });

  it('does not record a closed line when the harness could not stop the session', () => {
    const c = makeCase();
    writeFileSync(join(harnessDir, 'stop-exit'), '1');
    const r = runCase(c, ['close', 'PLAN-T']);
    assert.equal(r.code, 1);
    assert.equal(journalLines().some((line) => line['event'] === 'closed'), false);
  });

  it('accepts --forge none for a local remote', () => {
    const c = makeCase();
    const r = runCase(c, ['close', 'PLAN-T', '--forge', 'none', '--check', '--json']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { closable: true, reasons: [] });
    assert.deepEqual(forgeCalls('gh'), []);
    assert.deepEqual(forgeCalls('glab'), []);
  });

  it('asks no forge at all for a local remote', () => {
    const c = makeCase();
    assert.equal(runCase(c, ['close', 'PLAN-T', '--check', '--json']).code, 0);
    assert.deepEqual(forgeCalls('gh'), []);
    assert.deepEqual(forgeCalls('glab'), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close: the forge is deduced from the remote (fake gh and glab, no network)', () => {
  const closableOn = (c, args = []) => runCase(c, ['close', 'PLAN-T', '--check', '--json', ...args]);
  const noNetwork = () => {
    const verbs = gitCalls().flatMap((argv) => argv.filter((word) => ['fetch', 'ls-remote', 'pull', 'push', 'clone'].includes(word)));
    assert.ok(verbs.includes('fetch'), 'git fetch was asked for (the wrapper answered it)');
    assert.deepEqual(verbs.filter((verb) => verb !== 'fetch'), [], 'no other network verb');
  };

  it('asks gh for the pull requests of each branch of a github.com remote, on that owner and repository', () => {
    const c = makeCase({ remote: 'github' });
    setForge('gh', '[]');
    const r = closableOn(c);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.deepEqual(JSON.parse(r.out), { closable: true, reasons: [] });
    const calls = forgeCalls('gh');
    assert.ok(calls.length >= 1);
    for (const argv of calls) {
      assert.equal(argv[0], 'api');
      assert.equal(argv.length, 2);
      assert.ok(argv[1].startsWith('repos/o/r/pulls?'), argv[1]);
    }
    const asked = calls.map((argv) => new URLSearchParams(argv[1].slice(argv[1].indexOf('?') + 1)));
    assert.ok(asked.some((query) => query.get('head') === 'o:feat/t' && query.get('state') === 'all'));
    assert.deepEqual(forgeCalls('glab'), []);
    noNetwork();
  });

  it('refuses with change-open when gh reports an open pull request, and with that reason alone', () => {
    const c = makeCase({ remote: 'github' });
    setForge('gh', '[{"state":"open","merged_at":null}]');
    const r = closableOn(c);
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.out), { closable: false, reasons: ['change-open'] });
    noNetwork();
  });

  it('lets a merged pull request, and a closed one that was not merged, through', () => {
    const c = makeCase({ remote: 'github' });
    for (const answer of ['[{"state":"closed","merged_at":"2026-06-01T12:00:00Z"}]', '[{"state":"closed","merged_at":null}]', '[]']) {
      setForge('gh', answer);
      const r = closableOn(c);
      assert.equal(r.code, 0, answer);
      assert.deepEqual(JSON.parse(r.out), { closable: true, reasons: [] }, answer);
    }
  });

  it('refuses with facts-unreadable when gh fails, prints what is not JSON, or gives a pull request in a shape it does not know', () => {
    const c = makeCase({ remote: 'github' });
    for (const [label, output, code] of [
      ['not JSON', 'this is not json', 0], ['a failure', '[]', 1], ['not a list', '{}', 0], ['an unknown state', '[{"state":"merged"}]', 0], ['a null item', '[null]', 0],
    ]) {
      setForge('gh', output, code);
      const r = closableOn(c);
      assert.equal(r.code, 1, label);
      assert.ok(JSON.parse(r.out)['reasons'].includes('facts-unreadable'), `${label}: ${r.out}`);
      assert.equal(JSON.parse(r.out)['closable'], false, label);
    }
  });

  it('asks glab, with its host and the encoded project path, for the merge requests of any other host', () => {
    const c = makeCase({ remote: 'gitlab' });
    setForge('glab', '[{"state":"opened"}]');
    const open = closableOn(c);
    assert.equal(open.code, 1);
    assert.deepEqual(JSON.parse(open.out), { closable: false, reasons: ['change-open'] });
    const calls = forgeCalls('glab');
    assert.ok(calls.length >= 1);
    for (const argv of calls) {
      assert.deepEqual(argv.slice(0, 3), ['api', '--hostname', 'git.example.com']);
      assert.equal(argv.length, 4);
      assert.ok(argv[3].startsWith('projects/team%2Ftool/merge_requests?'), argv[3]);
    }
    const query = new URLSearchParams(calls[0][3].slice(calls[0][3].indexOf('?') + 1));
    assert.equal(query.get('source_branch'), 'feat/t');
    assert.equal(query.get('state'), 'all');
    assert.deepEqual(forgeCalls('gh'), []);
    setForge('glab', '[{"state":"merged"}]');
    assert.equal(closableOn(c).code, 0);
    noNetwork();
  });

  it('refuses --forge none for a remote that is not local, asks no forge, stops nothing, and says why', () => {
    for (const remote of ['github', 'gitlab']) {
      const c = makeCase({ remote });
      const r = runCase(c, ['close', 'PLAN-T', '--forge', 'none']);
      assert.equal(r.code, 1, remote);
      assert.equal(r.out, '', remote);
      assert.ok(r.err.includes('--forge none'), `${remote}: ${r.err}`);
      assert.deepEqual(forgeCalls('gh'), [], remote);
      assert.deepEqual(forgeCalls('glab'), [], remote);
      assert.deepEqual(callsTo('stop'), [], remote);
      assert.equal(journalLines().some((line) => line['event'] === 'closed'), false, remote);
      const checked = runCase(c, ['close', 'PLAN-T', '--forge', 'none', '--check', '--json']);
      assert.equal(checked.code, 1, `${remote} --check`);
      assert.deepEqual(callsTo('stop'), [], `${remote} --check`);
    }
  });

  it('never reports "closable" for an https remote without having asked the forge', () => {
    const c = makeCase({ remote: 'github' });
    setForge('gh', '[{"state":"open","merged_at":null}]');
    const r = runCase(c, ['close', 'PLAN-T']);
    assert.equal(r.code, 1);
    assert.deepEqual(callsTo('stop'), []);
    assert.ok(forgeCalls('gh').length >= 1);
  });
});

// ---------------------------------------------------------------------------------------------
// Judges added against the surviving mutants of a third-party review. Expected values are literals
// written from the contract of the command line.

describe('close: which session is designated, and what a closed one answers', () => {
  const SID_2 = '5678abcd-0000-4000-8000-000000000003';
  const launchedLine = (c, extra = {}) => ({
    schema: 1, ts: LAUNCH, event: 'launched', name: 'PLAN-T', ref: '5678abcd', sessionId: SID_2, plan: join(c.wt, PLAN_REL), repo: c.repo, worktree: c.wt, state: 'working', ...extra,
  });
  const closedLine = (extra = {}) => ({ schema: 1, ts: '2026-06-03T00:00:00.000Z', event: 'closed', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, state: 'closed', ...extra });

  it('refuses a name that two open sessions carry, with or without --check, and stops nothing', () => {
    const c = makeCase();
    writeJournal([...journalLines(), launchedLine(c)]);
    const before = journalText();
    for (const args of [['--check', '--json'], ['--json'], []]) {
      const r = runCase(c, ['close', 'PLAN-T', ...args]);
      assert.equal(r.code, 1, args.join(' '));
      assert.equal(r.out, '', args.join(' '));
      assert.match(r.err, /^Refused \(name-ambiguous\): several registered sessions are named "PLAN-T": designate one with --session-id$/m, args.join(' '));
    }
    assert.deepEqual(callsTo('stop'), []);
    assert.deepEqual(otherThanState(journalLines()), otherThanState(before.split('\n').filter(Boolean).map((line) => JSON.parse(line))));
    const designated = runCase(c, ['close', 'PLAN-T', '--session-id', SID_T, '--check', '--json']);
    assert.equal(designated.code, 0, designated.err);
    assert.deepEqual(JSON.parse(designated.out), { closable: true, reasons: [] });
  });

  it('does not count a closed namesake as ambiguous: the one that is still open is designated', () => {
    const c = makeCase();
    writeJournal([...journalLines(), launchedLine(c), closedLine({ ref: '5678abcd', sessionId: SID_2 })]);
    const r = runCase(c, ['close', 'PLAN-T', '--check', '--json']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { closable: true, reasons: [] });
  });

  it('answers that a closed session is already closed: an error for --check, a plain statement otherwise, and neither stops nor records anything', () => {
    const c = makeCase();
    writeJournal([...journalLines(), closedLine()]);
    const before = journalText();
    const checked = runCase(c, ['close', 'PLAN-T', '--check', '--json']);
    assert.equal(checked.code, 1);
    assert.equal(checked.out, '');
    assert.match(checked.err, /^Refused \(already-closed\): "PLAN-T" is already closed: nothing to check$/m);
    assert.equal(journalText(), before);

    const plain = runCase(c, ['close', 'PLAN-T']);
    assert.equal(plain.code, 0, plain.err);
    assert.equal(plain.out, '"PLAN-T" is already closed.\n');
    assert.deepEqual(callsTo('stop'), []);
    assert.equal(journalLines().filter((line) => line['event'] === 'closed').length, 1, 'no second closed line');
  });
});

// ---------------------------------------------------------------------------------------------
describe('close: --forge must agree with the remote, and a test override does not stop --check', () => {
  const refusedMismatch = (r, label) => {
    assert.equal(r.code, 1, `${label}: ${r.out}${r.err}`);
    assert.equal(r.out, '', label);
    assert.match(r.err, /^Refused \(forge-mismatch\): --forge (gh|glab) does not match the remote of the repository \((gh|glab|local)\)$/m, label);
    assert.deepEqual(forgeCalls('gh'), [], label);
    assert.deepEqual(forgeCalls('glab'), [], label);
    assert.deepEqual(callsTo('stop'), [], label);
  };

  it('refuses --forge gh or glab when the remote is another forge, or a local one, with --check or not', () => {
    for (const [remote, flag, deduced] of [['github', 'glab', 'gh'], ['gitlab', 'gh', 'glab'], ['local', 'gh', 'local'], ['local', 'glab', 'local']]) {
      const c = makeCase({ remote });
      for (const extra of [['--check', '--json'], ['--json']]) {
        const r = runCase(c, ['close', 'PLAN-T', '--forge', flag, ...extra]);
        refusedMismatch(r, `${remote} ${flag} ${extra.join(' ')}`);
        assert.ok(r.err.includes(`(${deduced})`), r.err);
      }
    }
  });

  it('accepts --forge gh on a gh remote and --forge glab on a glab remote, and asks that forge', () => {
    const gh = makeCase({ remote: 'github' });
    setForge('gh', '[]');
    const a = runCase(gh, ['close', 'PLAN-T', '--forge', 'gh', '--check', '--json']);
    assert.equal(a.code, 0, a.err);
    assert.deepEqual(JSON.parse(a.out), { closable: true, reasons: [] });
    assert.ok(forgeCalls('gh').length >= 1);
    const lab = makeCase({ remote: 'gitlab' });
    setForge('glab', '[]');
    const b = runCase(lab, ['close', 'PLAN-T', '--forge', 'glab', '--check', '--json']);
    assert.equal(b.code, 0, b.err);
    assert.ok(forgeCalls('glab').length >= 1);
  });

  it('lets --check answer under a test override even without MAGCC_SESSIONS_TEST=1: it only reads', () => {
    const c = makeCase();
    const before = journalText();
    const r = runCase(c, ['close', 'PLAN-T', '--check', '--json'], { env: { MAGCC_SESSIONS_TEST: undefined } });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), { closable: true, reasons: [] });
    assert.equal(journalText(), before);
    assert.deepEqual(callsTo('stop'), []);
  });

  it('takes MAGCC_SESSIONS_TEST for set only when it is exactly 1: any other value keeps a real close refused', () => {
    const c = makeCase();
    const before = journalText();
    for (const value of ['0', 'true', 'yes', '2', '1 ', 'on']) {
      const r = runCase(c, ['close', 'PLAN-T'], { env: { MAGCC_SESSIONS_TEST: value } });
      assert.equal(r.code, 1, value);
      assert.equal(r.out, '', value);
      assert.ok(r.err.includes('MAGCC_SESSIONS_TEST=1'), `${value}: ${r.err}`);
    }
    assert.deepEqual(callsTo('stop'), []);
    assert.equal(journalText(), before);
    assert.equal(runCase(c, ['close', 'PLAN-T'], { env: { MAGCC_SESSIONS_TEST: '1' } }).code, 0, 'the value 1 does close');
    assert.equal(callsTo('stop').length, 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('close: the verdict is judged against everything that happened after it', () => {
  const closable = (c) => {
    const r = runCase(c, ['close', 'PLAN-T', '--check', '--json']);
    return { code: r.code, body: JSON.parse(r.out) };
  };
  const stateLine = (state, ts) => ({ schema: 1, ts, event: 'state', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, state });
  const hookEntry = (c, artifacts) => writeFileSync(join(registry, `${SID_T}.json`), JSON.stringify({ sessionId: SID_T, status: 'open', cwd: c.wt, artifacts }));
  const STALE = { code: 1, body: { closable: false, reasons: ['verdict-stale'] } };
  const FINE = { code: 0, body: { closable: true, reasons: [] } };

  it('calls the verdict stale when the session went back to working or blocked after it, and not for idle or done', () => {
    for (const state of ['working', 'blocked']) {
      const c = makeCase();
      writeJournal([...journalLines(), stateLine(state, '2026-06-03T00:00:00.000Z')]);
      assert.deepEqual(closable(c), STALE, state);
    }
    for (const state of ['idle', 'done']) {
      const c = makeCase();
      writeJournal([...journalLines(), stateLine(state, '2026-06-03T00:00:00.000Z')]);
      assert.deepEqual(closable(c), FINE, state);
    }
    const before = makeCase();
    writeJournal([...journalLines(), stateLine('working', '2026-06-01T12:00:00.000Z')]);
    assert.deepEqual(closable(before), FINE, 'a transition before the verdict is not news');
  });

  it('calls the verdict stale when an artifact of the session is later than it, and not when it is earlier', () => {
    const late = makeCase();
    hookEntry(late, [{ type: 'branch', ref: 'feat/t', at: '2026-06-03T00:00:00.000Z' }]);
    assert.deepEqual(closable(late), STALE);
    const early = makeCase();
    hookEntry(early, [{ type: 'branch', ref: 'feat/t', at: '2026-06-01T12:00:00.000Z' }]);
    assert.deepEqual(closable(early), FINE);
  });

  it('ignores a worktree of the launch that is gone from the disk instead of failing to read its status', () => {
    const c = makeCase();
    rmSync(c.wt, { recursive: true, force: true });
    const r = runCase(c, ['close', 'PLAN-T', '--check', '--json']);
    const body = JSON.parse(r.out);
    assert.equal(r.code, 1, r.out);
    assert.equal(body['closable'], false);
    assert.equal(body['reasons'].includes('facts-unreadable'), false, 'a folder that is gone is not a status that cannot be read');
    assert.deepEqual(body['reasons'], ['unknown-branch'], 'what is left to say is that the working branch cannot be identified');
  });

  it('reads the folder entry of THIS session only: the entry of another session does not name a worktree to check', () => {
    const c = makeCase({ launchTs: new Date(new Date().getTime() + 24 * 3600_000).toISOString(), verdictTs: new Date(new Date().getTime() + 48 * 3600_000).toISOString() });
    const stray = strayWorktree(c, 'wt-stray');
    writeFileSync(join(stray, 'scratch.txt'), 'x');
    writeFileSync(join(registry, 'another-session.json'), JSON.stringify({ sessionId: 'another-session', status: 'open', cwd: stray, artifacts: [{ type: 'worktree', ref: stray, at: '2026-06-01T01:00:00.000Z' }] }));
    assert.deepEqual(closable(c), FINE, 'the stray worktree is older than the launch and is not named by an entry of this session');
    writeFileSync(join(registry, `${SID_T}.json`), JSON.stringify({ sessionId: SID_T, status: 'open', cwd: stray, artifacts: [] }));
    assert.deepEqual(closable(c), { code: 1, body: { closable: false, reasons: ['worktree-dirty'] } }, 'its own entry does name it');
  });
});

// ---------------------------------------------------------------------------------------------
describe('verdict: which session of a name receives it', () => {
  const launchedLine = (ref, sessionId, extra = {}) => ({ schema: 1, ts: LAUNCH, event: 'launched', name: 'PLAN-T', ref, sessionId, ...extra });
  const closedLine = (ref, sessionId) => ({ schema: 1, ts: VERDICT, event: 'closed', name: 'PLAN-T', ref, sessionId });
  const recorded = () => journalLines().filter((line) => line['event'] === 'verdict').map(withoutTs);

  it('goes to the most recent session of the name that is not closed', () => {
    writeJournal([launchedLine('a1b2c3d4', SID_A), launchedLine('1234abcd', SID_T)]);
    assert.equal(run(['verdict', '--name', 'PLAN-T', '--closable']).code, 0);
    assert.deepEqual(recorded(), [{ schema: 1, event: 'verdict', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, verdict: 'closable' }]);
  });

  it('skips a closed session, even a more recent one', () => {
    writeJournal([launchedLine('a1b2c3d4', SID_A), launchedLine('1234abcd', SID_T), closedLine('1234abcd', SID_T)]);
    assert.equal(run(['verdict', '--name', 'PLAN-T', '--remaining']).code, 0);
    assert.deepEqual(recorded(), [{ schema: 1, event: 'verdict', name: 'PLAN-T', ref: 'a1b2c3d4', sessionId: SID_A, verdict: 'remaining' }]);
  });

  it('goes to the most recent one when every session of the name is closed', () => {
    writeJournal([launchedLine('a1b2c3d4', SID_A), closedLine('a1b2c3d4', SID_A), launchedLine('1234abcd', SID_T), closedLine('1234abcd', SID_T)]);
    assert.equal(run(['verdict', '--name', 'PLAN-T', '--closable']).code, 0);
    assert.deepEqual(recorded(), [{ schema: 1, event: 'verdict', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, verdict: 'closable' }]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('launch: what a dry run needs, and what --confirm adds', () => {
  let c;
  let promptFile;
  let orchestratorSet;
  before(() => {
    c = makeCase({ journal: false });
    promptFile = join(c.root, 'prompt-extra.txt');
    writeFileSync(promptFile, PROMPT_TEXT);
  });
  const ORCH = { pid: 41002, cwd: '/work/main', kind: 'interactive', startedAt: 1796925264950, sessionId: SID_O, name: 'ORCH-MAIN', status: 'busy' };
  const args = (extra = [], over = {}) => [
    'launch', '--name', 'PLAN-T', '--plan', PLAN_REL, '--worktree', over['worktree'] ?? c.wt, '--tier', 'fast', '--prompt-file', promptFile, ...extra,
  ];
  const setUp = () => {
    setAgents([ORCH]);
    assert.equal(run(['orchestrator', '--set', '--name', 'ORCH-MAIN']).code, 0);
    orchestratorSet = journalText();
  };

  it('prints the command of a dry run under a test override even without MAGCC_SESSIONS_TEST=1: it launches nothing', () => {
    const r = run(args(), { env: { MAGCC_SESSIONS_TEST: undefined } });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^cd \S+ && \S+ --bg -n PLAN-T --model \S+/);
    assert.equal(r.out.split('\n').length, 2);
    assert.deepEqual(callsTo('--bg'), []);
    assert.equal(existsSync(registry), false);
  });

  it('takes MAGCC_SESSIONS_TEST for set only when it is exactly 1, for --confirm', () => {
    setUp();
    for (const value of ['0', 'true', 'yes']) {
      const r = run(args(['--confirm']), { env: { MAGCC_SESSIONS_TEST: value } });
      assert.equal(r.code, 1, value);
      assert.equal(r.out, '', value);
      assert.ok(r.err.includes('MAGCC_SESSIONS_TEST=1'), value);
    }
    assert.deepEqual(callsTo('--bg'), []);
    assert.equal(journalText(), orchestratorSet);
  });

  it('prints the dry run even when the harness cannot be read, and refuses --confirm in that case', () => {
    writeFileSync(join(harnessDir, 'agents-fail'), '');
    const dry = run(args());
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /^cd \S+ && /);
    const confirmed = run(args(['--confirm']));
    assert.equal(confirmed.code, 1);
    assert.equal(confirmed.out, '');
    assert.match(confirmed.err, /^Refused \(harness-unreadable\): cannot check that the name is free \(the session list of the harness is unreadable\)$/m);
    assert.deepEqual(callsTo('--bg'), []);
    assert.equal(existsSync(registry), false);
  });

  it('refuses a subfolder of a worktree as --worktree: it must be the top folder', () => {
    const r = run(args([], { worktree: join(c.wt, 'docs') }));
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.match(r.err, /^Refused \(invalid-worktree\): --worktree must be the top folder of a worktree$/m);
    assert.equal(existsSync(registry), false);
  });

  it('records the short id the harness printed when the harness does not list the new session yet', () => {
    setUp();
    setAgentsAfter([ORCH]);
    const r = run(args(['--confirm']));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, 'Launched PLAN-T (1234abcd). Follow it with "status"; close it with "close PLAN-T".\n');
    assert.match(r.err, /^warning: the session was launched but the harness does not list it yet: recorded without a session id$/m);
    const line = journalLines().filter((entry) => entry['event'] === 'launched').map(withoutTs);
    assert.deepEqual(line, [{ schema: 1, event: 'launched', name: 'PLAN-T', ref: '1234abcd', plan: join(c.wt, PLAN_REL), repo: c.repo, worktree: c.wt, state: 'working', harness: 'claude-code', sessionNumber: 1 }]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('launch: the reference permission mode comes from the settings files, the last one that gives one wins', () => {
  let c;
  let promptFile;
  let folder;
  before(() => {
    c = makeCase({ journal: false });
    promptFile = join(c.root, 'prompt-modes.txt');
    writeFileSync(promptFile, PROMPT_TEXT);
    folder = join(c.root, 'settings');
    mkdirSync(folder);
    for (const [file, content] of [['plan', { permissions: { defaultMode: 'plan' } }], ['edits', { permissions: { defaultMode: 'acceptEdits' } }], ['none', { permissions: {} }]]) {
      writeFileSync(join(folder, `${file}.json`), JSON.stringify(content));
    }
  });
  const dry = (files, mode) => run([
    'launch', '--name', 'PLAN-T', '--plan', PLAN_REL, '--worktree', c.wt, '--tier', 'fast', '--prompt-file', promptFile, '--permission-mode', mode,
  ], { env: { MAGCC_SESSIONS_SETTINGS: files.map((file) => join(folder, `${file}.json`)).join(delimiter) } });

  it('takes the mode of the last file that has one: a request above the first file but within the last is allowed', () => {
    const allowed = dry(['plan', 'edits'], 'acceptEdits');
    assert.equal(allowed.code, 0, allowed.err);
    assert.ok(allowed.out.includes('--permission-mode acceptEdits'), allowed.out);
  });

  it('refuses a request above the mode of the last file, even when an earlier file allows it', () => {
    const refused = dry(['edits', 'plan'], 'acceptEdits');
    assert.equal(refused.code, 1);
    assert.equal(refused.out, '');
    assert.match(refused.err, /^Refused \(permission-refused\): mode "acceptEdits" is more permissive than the reference "plan"$/m);
  });

  it('keeps the mode of an earlier file when a later one gives none, or is missing', () => {
    assert.equal(dry(['edits', 'none'], 'acceptEdits').code, 0);
    assert.equal(dry(['edits', 'missing'], 'acceptEdits').code, 0);
    assert.equal(dry(['none', 'plan'], 'acceptEdits').code, 1);
  });
});
