import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adapterFor } from '../scripts/lib/harness/index.mjs';

const cli = fileURLToPath(new URL('../scripts/sessions.mjs', import.meta.url));
const server = 'test-server';
const session = 'test-session';
const sessionId = '1234abcd-0000-4000-8000-000000000001';
const tmux = { socket: server, server_pid: 123, server_started: 456, window_id: '@7', pane_id: '%8' };

async function member(file, name) {
  const url = new URL(`../scripts/lib/${file}.mjs`, import.meta.url);
  assert.ok(existsSync(url), `${file} is shipped for ${name}`);
  const mod = await import(url);
  assert.equal(typeof mod[name], 'function', `${file} exports ${name}`);
  return mod[name];
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'sessions-tmux-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const registry = join(home, 'registry');
  const config = join(home, 'sessions.json');
  const journal = join(registry, 'journal.jsonl');
  const log = join(home, 'tmux.jsonl');
  const terminalLog = join(home, 'terminal.jsonl');
  const procDir = join(home, 'proc');
  const panePid = 2147483000;
  const launcher = join(home, 'launch-test');
  const terminal = join(home, 'terminal-test');
  const ts = new Date().toISOString();
  const launched = { schema: 1, ts, name: session, sessionId, event: 'launched', harness: 'claude-code', worktree: home };
  const window = { ...launched, event: 'window', tmux };
  mkdirSync(procDir);
  const seed = (rows = [launched, window]) => {
    mkdirSync(registry, { recursive: true });
    writeFileSync(journal, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  };
  const rowsFrom = (file) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const fake = (file, body) => writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  fake(join(home, 'tmux'), `
    const fs = require('node:fs');
    const argv = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
    if (argv.includes('list-windows') && fs.existsSync(${JSON.stringify(join(home, 'server-gone'))})) {
      console.error('no server running');
      process.exit(1);
    }
    if (argv.includes('new-window')) console.log('@7 %8 200 123 456');
    else if (argv.includes('list-windows')) {
      if (argv.includes('display-message')) console.log('123 456');
      console.log(argv.some(arg => arg.includes('#{window_name}')) ? '@7 test-session' : '@7');
    }
    else if (argv.includes('capture-pane')) console.log(fs.existsSync(${JSON.stringify(join(home, 'close-screen'))})
      ? '❯ ' : 'old line\\nnew line\\nlast line');
    else if (argv.some(arg => arg.includes('session_attached'))) console.log('0');
    else if (argv.includes('display-message') && argv.includes('%8')) console.log('@7 %8 ${panePid} 123 456');
    else if (argv.includes('display-message')) console.log('123 456');
    else if (argv.some(arg => arg.includes('send-keys') && arg.endsWith(' Enter'))) {
      fs.rmSync(${JSON.stringify(join(procDir, String(panePid), 'stat'))}, { force: true });
    }
  `);
  fake(join(home, 'claude'), `
    const fs = require('node:fs');
    const file = ${JSON.stringify(join(home, 'claude-live.json'))};
    if (process.argv[2] !== 'agents') process.exit(99);
    console.log(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '[]');
  `);
  fake(launcher, 'process.exit(0);');
  fake(terminal, `
    require('node:fs').writeFileSync(${JSON.stringify(terminalLog)},
      JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + '\\n');
    console.log("test-terminal-stdout");
    console.error("test-terminal-stderr");
    process.exit(17);
  `);
  const set = (values = {}) => writeFileSync(config, JSON.stringify({
    schemaVersion: 1, runner: 'tmux', tmux: { server, session }, ...values,
  }));
  set();
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', cwd: home, timeout: 8000,
    env: {
      PATH: `${home}${delimiter}${process.env.PATH}`, HOME: home, USERPROFILE: home, MAGCC_SESSIONS_CONFIG: config,
      MAGCC_SESSIONS_DIR: registry, MAGCC_SESSIONS_TEST: '1', MAGCC_SESSIONS_TEST_STOP_WAIT_MS: '0',
      MAGCC_SESSIONS_TEST_PROC_DIR: procDir, MAGCC_SESSIONS_TEST_SELF_PID: '100',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  return { home, launcher, terminal, set, seed, run, launched, window, panePid, procDir,
    journal: () => rowsFrom(journal), calls: () => rowsFrom(log), terminalCalls: () => rowsFrom(terminalLog) };
}

for (const [label, config, key] of [
  ['neither name', {}, /sessions\.tmux\.server\b/],
  ['session only', { session }, /sessions\.tmux\.server\b/],
  ['server only', { server }, /sessions\.tmux\.(?:server|session)\b/],
]) {
  test(`tmux refuses ${label} before any tmux command`, (t) => {
    const f = fixture(t);
    f.set({ tmux: config });
    const r = f.run('attach');
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`config-missing: ${key.source}`));
    assert.deepEqual(f.calls(), []);
  });
}

test('tmux child environment takes the neutral base and configured allow-list, then strips prefixes', async () => {
  const childEnv = await member('runner/tmux', 'childEnv');
  const env = {
    HOME: '/test/home', PATH: '/test/bin', LANG: 'C.UTF-8', TEST_KEEP: 'yes',
    TEST_OMIT: 'no', TEST_DROP_THIS: 'no', MAGCC_SESSIONS_CONFIG: 'no', CLAUDE_CODE_TEST: 'no',
  };
  assert.deepEqual({ ...childEnv(env, {
    envAllow: ['TEST_KEEP', 'TEST_DROP_THIS', 'MAGCC_SESSIONS_CONFIG', 'CLAUDE_CODE_TEST'],
    envStrip: ['TEST_DROP_'],
  }) }, { HOME: '/test/home', PATH: '/test/bin', LANG: 'C.UTF-8', TEST_KEEP: 'yes' });
});

test('tmux rejects argv exceeding 8192 UTF-8 bytes', async () => {
  const tmuxArgv = await member('runner/tmux', 'tmuxArgv');
  assert.ok(tmuxArgv(server, 'new-window', 'é'.repeat(100)).includes('é'.repeat(100)));
  assert.throws(() => tmuxArgv(server, 'new-window', 'é'.repeat(4096)), /8192|too long|exceeds/i);
});

test('tmux window styling reads the same configurable state option as the hooks', async () => {
  const serverOptionsArgv = await member('runner/tmux', 'serverOptionsArgv');
  assert.match(serverOptionsArgv(server, { session, style: { stateOption: '@test_state' } }).join(' '), /@\btest_state\b/);
  assert.match(serverOptionsArgv(server, { session }).join(' '), /@\borchestrator_state\b/);
});

test('open creates a window on the configured server and records its identity', (t) => {
  const f = fixture(t);
  f.seed([f.launched]);
  const r = f.run('open', '--name', session, '--launcher', f.launcher);
  assert.equal(r.status, 0, r.stderr);
  const creates = f.calls().filter((argv) => argv.includes('new-window'));
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].slice(0, 2), ['-L', server]);
  assert.ok(creates[0].includes(f.launcher) || creates[0].some((arg) => arg.includes(f.launcher)));
  assert.equal(f.journal().length, 2);
  const row = f.journal().at(-1);
  assert.equal(row.event, 'window');
  assert.equal(row.name, session);
  assert.equal(row.sessionId, sessionId);
  assert.deepEqual(row.tmux, tmux);
});

test('view --lines asks tmux for a bounded capture and returns at most that many lines', (t) => {
  const f = fixture(t);
  f.seed();
  const r = f.run('view', '--name', session, '--lines', '2');
  assert.equal(r.status, 0, r.stderr);
  const captures = f.calls().filter((argv) => argv.includes('capture-pane'));
  assert.equal(captures.length, 1);
  assert.deepEqual(captures[0].slice(0, 2), ['-L', server]);
  assert.equal(captures[0][captures[0].indexOf('-S') + 1], '-2');
  assert.equal(r.stdout, 'new line\nlast line\n');
  assert.deepEqual(f.journal(), [f.launched, f.window]);
});

test('view refuses a line count beyond the capture limit without contacting tmux', (t) => {
  const f = fixture(t);
  f.seed();
  const r = f.run('view', '--name', session, '--lines', '2001');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /lines/i);
  assert.deepEqual(f.calls(), []);
});

// R2: the test context was missing from the signature; fixture(t) needs it (no assertion changed).
test('resume selects a lost server window but never selects a closed session', async (t) => {
  const select = await member('runner/tmux', 'resumeSelection');
  const f = fixture(t);
  const other = { ...f.launched, name: 'test-closed', sessionId: '1234abcd-0000-4000-8000-000000000002' };
  const input = [
    f.launched, f.window, other, { ...other, event: 'window', tmux: { ...tmux, window_id: '@9', pane_id: '%9' } },
    { ...other, event: 'closed' },
  ];
  const options = { socket: server, now: new Date(), isAlive: () => false, worktreeExists: () => true };
  const lost = select(input, { ...options, snapshot: false });
  assert.deepEqual(lost.candidates.map((entry) => entry.sessionId), [sessionId]);
  assert.deepEqual(lost.excluded.map((entry) => entry.sessionId), [other.sessionId]);
  const live = select(input, { ...options, snapshot: { server_pid: 123, server_started: 456, windows: new Map() } });
  assert.deepEqual(live.candidates, [], 'a closed window on a surviving server is not a lost server');
});

test('resume previews a lost window without opening a new one', (t) => {
  const f = fixture(t);
  f.seed();
  writeFileSync(join(f.home, 'server-gone'), '');
  const r = f.run('resume', '--name', session, '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).candidates.map((entry) => entry.sessionId), [sessionId]);
  assert.ok(f.calls().every((argv) => !argv.includes('new-window')));
  assert.deepEqual(f.journal(), [f.launched, f.window]);
});

test('attach without terminal.open reports no-terminal and prints the configured attach argv', (t) => {
  const f = fixture(t);
  const r = f.run('attach');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /\bno-terminal\b/);
  assert.match(r.stdout, /tmux -L test-server attach -t =?test-session/);
  assert.deepEqual(f.terminalCalls(), []);
});

test('attach expands {attach} into literal elements, hides opener output and reports only its code', (t) => {
  const f = fixture(t);
  f.seed([{ ...f.launched, prompt: 'test-hidden-prompt-body' }, f.window]);
  f.set({ terminal: { open: [f.terminal, 'one argument', '{title}', '{attach}', 'last'] } });
  const r = f.run('attach');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /\b17\b/);
  assert.doesNotMatch(`${r.stdout}\n${r.stderr}`, /test-terminal-(?:stdout|stderr)|test-hidden-prompt-body/);
  const calls = f.terminalCalls();
  assert.equal(calls.length, 1, 'only one configured terminal program is spawned');
  const { argv, env } = calls[0];
  assert.equal(argv[0], 'one argument');
  assert.ok(argv[1] && argv[1] !== '{title}');
  assert.deepEqual(argv.slice(2), ['tmux', '-L', server, 'attach', '-t', `=${session}`, 'last']);
  assert.doesNotMatch(JSON.stringify(calls), /test-hidden-prompt-body/);
  assert.equal(env.MAGCC_SESSIONS_TEST_STOP_WAIT_MS, undefined);
  assert.equal(env.HOME, f.home);
});

// R2: the test context was missing from the signature; fixture(t) needs it (no assertion changed).
test('the terminal adapter spawns without a shell with a 30-second timeout', async (t) => {
  const runTerminal = await member('terminal/command', 'runTerminal');
  const f = fixture(t);
  const calls = [];
  await runTerminal([f.terminal, '{attach}'], {
    attach: ['tmux', '-L', server, 'attach'],
    title: session,
    env: {},
    spawn(file, argv, options) {
      calls.push({ file, argv, options });
      return { status: 0, stdout: 'ignored', stderr: '' };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, f.terminal);
  assert.equal(calls[0].options.timeout, 30_000);
  assert.ok(!calls[0].options.shell);
});

for (const [label, screen, expected] of [
  ['an empty prompt', '❯ \n', ['/exit', 'Enter']],
  ['a real Heads up dialog', '│ Heads up:\n❯ \n', ['Escape', '/exit', 'Enter']],
  ['an inline Heads up mention', 'A transcript mentions Heads up: once.\n❯ \n', ['/exit', 'Enter']],
  ['a dim placeholder', '❯ \x1b[2m/test-suggestion\x1b[0m\n', ['/exit', 'Enter']],
  ['typed text', '❯ /test-input\n', []],
  ['mixed dim and typed text', '❯ \x1b[2m/suggestion\x1b[22mtyped\n', []],
]) {
  test(`Claude Code exitSteps handles ${label}`, () => {
    const exitSteps = adapterFor('claude-code').exitSteps;
    assert.equal(typeof exitSteps, 'function', 'the adapter owns the graceful close protocol');
    assert.deepEqual(exitSteps(screen), expected);
  });
}

test('the Claude Code adapter reads a session card by exact sessionId and checks process birth', () => {
  const readSessionCard = adapterFor('claude-code').readSessionCard;
  assert.equal(typeof readSessionCard, 'function', 'the adapter owns Claude session-card reading');
  const opts = {
    files: ['200.json', '201.json'],
    readCard: (file) => JSON.stringify({ sessionId: file === '200.json' ? sessionId : 'test-other',
      cwd: '/test/worktree', status: 'idle', procStart: '42' }),
    readProc: (_pid, file) => file === 'cmdline' ? '/test/bin/claude\0' : `200 (claude) S 1 ${'0 '.repeat(17)}42`,
  };
  const card = readSessionCard(sessionId, opts);
  assert.equal(card?.pid, 200);
  assert.equal(card?.cwd, '/test/worktree');
  assert.equal(readSessionCard(sessionId, { ...opts, readProc: () => '' }), null, 'a stale card cannot identify a live process');
});

test('tmux guards each close key against a changed server or pane, and sends /exit literally', async () => {
  const exitKeyArgv = await member('runner/tmux', 'exitKeyArgv');
  const steps = adapterFor('claude-code').exitSteps('❯ \n');
  assert.deepEqual(steps.map((key) => exitKeyArgv(tmux, key)), [
    'send-keys -t @7 -l /exit', 'send-keys -t @7 Enter',
  ].map((send) => [
    'tmux', '-L', server, 'if-shell', '-F', '-t', '@7',
    '#{==:#{pid} #{start_time} #{pane_id} #{pane_dead},123 456 %8 0}',
    send, 'display-message -p "Claude exit target changed"',
  ]));
});

test('close uses the Claude card and the recorded tmux window to send /exit before recording closure', (t) => {
  const f = fixture(t);
  const repo = join(f.home, 'repo');
  const worktree = join(f.home, 'tree');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    stdio: 'pipe', env: { PATH: process.env.PATH, HOME: f.home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-qb', 'main');
  writeFileSync(join(repo, 'test.agent.md'), '---\nstatus: done\n---\n# Test plan\n');
  git('add', 'test.agent.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Fixture');
  git('worktree', 'add', '-qb', 'test-branch', worktree, 'main');
  git('remote', 'add', 'origin', repo);
  git('fetch', '-q', 'origin');
  const proc = join(f.procDir, String(f.panePid));
  const cards = join(f.home, '.claude', 'sessions');
  mkdirSync(proc, { recursive: true });
  mkdirSync(join(f.procDir, '100'));
  mkdirSync(cards, { recursive: true });
  writeFileSync(join(proc, 'stat'), `${f.panePid} (claude) S 0 ${'0 '.repeat(17)}42\n`);
  writeFileSync(join(f.procDir, '100', 'stat'), `100 (node) S 0 ${'0 '.repeat(17)}43\n`);
  writeFileSync(join(proc, 'cmdline'), '/test/bin/claude\0');
  writeFileSync(join(cards, `${f.panePid}.json`), JSON.stringify({
    sessionId, cwd: worktree, status: 'idle', procStart: '42',
  }));
  writeFileSync(join(f.home, 'claude-live.json'), JSON.stringify([
    { id: '1234abcd', sessionId, name: session, cwd: worktree, state: 'done', pid: f.panePid },
  ]));
  writeFileSync(join(f.home, 'close-screen'), '');
  f.seed([
    { ...f.launched, repo, worktree, plan: join(worktree, 'test.agent.md'), ref: '1234abcd', pid: f.panePid, state: 'done' },
    f.window,
    { ...f.launched, event: 'verdict', verdict: 'closable' },
  ]);
  const r = f.run('close', session, '--forge', 'none');
  const sends = f.calls().flatMap((argv) => argv.filter((arg) => arg.startsWith('send-keys')));
  assert.deepEqual(sends, ['send-keys -t @7 -l /exit', 'send-keys -t @7 Enter'], `close sends keys to the recorded window: ${r.stderr}`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.journal().at(-1)?.event, 'closed');
});
