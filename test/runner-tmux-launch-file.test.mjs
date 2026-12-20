import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/sessions.mjs', import.meta.url));
const server = 'test-server';
const session = 'test-session';
const SECRET = 'test-secret-env-value';

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sessions-launch-file-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  const worktree = join(home, 'trees', 'test-worktree');
  const xdg = join(home, 'config');
  const registry = join(home, 'registry');
  const stateDir = join(home, 'state');
  const log = join(home, 'tmux.jsonl');
  const paneLog = join(home, 'pane.json');
  const seen = join(home, 'launch-file-seen.json');
  const longDir = (n) => join(home, `long-path-segment-${'x'.repeat(100)}-${n}`);
  const longPath = Array.from({ length: 80 }, (_, n) => longDir(n)).join(delimiter);
  const toolEnv = {
    HOME: home, USERPROFILE: home, PATH: `${home}${delimiter}${longPath}${delimiter}${process.env.PATH}`, XDG_CONFIG_HOME: xdg,
    MAGCC_STATE_DIR: stateDir, MAGCC_SESSIONS_DIR: registry, MAGCC_SESSIONS_TEST: '1', TEST_VALUE: SECRET,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env: toolEnv, stdio: 'pipe' });
  mkdirSync(repo);
  mkdirSync(join(home, 'trees'));
  mkdirSync(join(xdg, 'jbr-orchestrator'), { recursive: true });
  mkdirSync(registry);
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Fixture', '--allow-empty');
  git('worktree', 'add', '-qb', 'test-branch', worktree);
  const fake = (file, body) => writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  fake(join(home, 'claude'), `
    const fs = require('node:fs');
    if (process.argv[2] === 'agents') { console.log('[]'); process.exit(0); }
    fs.writeFileSync(${JSON.stringify(paneLog)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
  `);
  // The fake tmux records its argv, inspects the launch file the way a pane would find it, then runs the pane.
  fake(join(home, 'tmux'), `
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const argv = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
    if (argv.includes('new-window')) {
      const pane = argv.slice(argv.indexOf('--') + 1);
      const stat = fs.statSync(pane[2]);
      fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ file: pane[2], mode: stat.mode & 0o777 }));
      spawnSync(pane[0], pane.slice(1), { env: { TERM: 'test-term', PATH: process.env.PATH }, stdio: 'ignore' });
      console.log('@7 %8 200 123 456');
    }
  `);
  writeFileSync(join(registry, 'journal.jsonl'), `${JSON.stringify({
    schema: 1, ts: new Date().toISOString(), event: 'orchestrator', name: 'test-orch', ref: 'abcd1234',
    sessionId: '1234abcd-0000-4000-8000-0000000000aa', state: 'working',
  })}\n`);
  writeFileSync(join(xdg, 'jbr-orchestrator', 'sessions.json'), JSON.stringify({
    schemaVersion: 1, runner: 'tmux', tmux: { server, session, envAllow: ['TEST_VALUE'] },
  }));
  const prompt = join(home, 'prompt.txt');
  const body = `Test brief line.\n${'0123456789abcdef'.repeat(1280)}\n`;
  writeFileSync(prompt, body);
  writeFileSync(join(worktree, 'test.agent.md'), '# Test plan\n');
  const run = (...extra) => spawnSync(process.execPath, [
    cli, 'launch', '--name', 'test-session', '--plan', 'test.agent.md', '--worktree', worktree,
    '--tier', 'standard', '--prompt-file', prompt, '--json', ...extra,
  ], { env: toolEnv, cwd: home, encoding: 'utf8', timeout: 15000 });
  const rows = (file) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { home, stateDir, body, run, calls: () => rows(log), paneLog: () => JSON.parse(readFileSync(paneLog, 'utf8')),
    seen: () => JSON.parse(readFileSync(seen, 'utf8')), journal: () => rows(join(registry, 'journal.jsonl')) };
}

test('a tmux launch with a 20 KiB brief and a long PATH keeps the prompt and env values out of the tmux argv', (t) => {
  const f = fixture(t);
  assert.ok(Buffer.byteLength(f.body) > 20 * 1024);
  const r = f.run('--confirm');
  assert.equal(r.status, 0, r.stderr);
  const creates = f.calls().filter((argv) => argv.includes('new-window'));
  assert.equal(creates.length, 1);
  const text = JSON.stringify(creates[0]);
  assert.ok(!text.includes('Test brief line'), 'the prompt is not in the tmux argv');
  assert.ok(!text.includes('0123456789abcdef'), 'the prompt body is not in the tmux argv');
  assert.ok(!text.includes(SECRET), 'env values are not in the tmux argv');
  assert.ok(!creates[0].includes('-e'), 'no -e assignment is passed to tmux');
  assert.ok(Buffer.byteLength(text) < 2048, 'the tmux argv stays small');
  const { file, mode } = f.seen();
  assert.equal(mode, 0o600);
  assert.equal(file.startsWith(f.stateDir), true, 'the launch file lives under the state folder');
  assert.equal(existsSync(file), false, 'the pane deleted the launch file after reading it');
  assert.deepEqual(readdirSync(join(f.stateDir, 'tmux-launch')), []);
  const pane = f.paneLog();
  assert.ok(pane.argv.some((arg) => arg.includes('0123456789abcdef')), 'the program received the whole prompt');
  assert.equal(pane.env.TEST_VALUE, SECRET);
  assert.ok(pane.env.PATH.split(delimiter).length > 80, 'the long PATH reached the program');
  assert.equal(pane.env.TERM, 'test-term');
  assert.ok(f.journal().some((row) => row.event === 'window'), 'the window was recorded');
});

test('a launch file that cannot be written is refused before any tmux call and any journal write', (t) => {
  const f = fixture(t);
  writeFileSync(f.stateDir, 'a file where the state folder should be');
  chmodSync(f.stateDir, 0o600);
  const before = f.journal();
  const r = f.run('--confirm');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Refused \(launch-file-unwritable\)/);
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(f.journal(), before);
});
