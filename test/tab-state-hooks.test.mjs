import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const server = 'test-server';
const pane = '%8';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'tab-state-hooks-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const xdg = join(home, 'config');
  const conf = join(xdg, 'jbr-orchestrator', 'sessions.json');
  const log = join(home, 'calls.jsonl');
  const socket = join(home, server);
  mkdirSync(join(xdg, 'jbr-orchestrator'), { recursive: true });
  writeFileSync(join(home, 'tmux'), `#!${process.execPath}
    require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    process.exit(Number(process.env.TEST_TMUX_EXIT || 0));
  `, { mode: 0o700 });
  const config = (contents) => writeFileSync(conf, contents);
  const set = (style) => config(JSON.stringify({ schemaVersion: 1, tmux: { server, ...(style ? { style } : {}) } }));
  function run(state, { tmux = `${socket},123,0`, target = pane, code = '0' } = {}) {
    const url = new URL(`../setup/hooks/impl/tab-state-${state}.mjs`, import.meta.url);
    assert.ok(existsSync(url), `the public ${state} hook entry is shipped`);
    const r = spawnSync(process.execPath, [fileURLToPath(url)], {
      input: '{malformed or unused payload', encoding: 'utf8', timeout: 5000,
      env: {
        HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, PATH: home, TMUX: tmux, TMUX_PANE: target,
        TEST_TMUX_EXIT: code,
      },
    });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], 'tab hooks always fail open silently');
  }
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { home, socket, config, set, run, calls };
}

test('tab hooks publish working and done only on the configured tmux server and pane', (t) => {
  const f = fixture(t);
  f.set({ stateOption: '@test_state' });
  f.run('working');
  f.run('done');
  assert.deepEqual(f.calls(), [
    ['-S', f.socket, 'set-option', '-w', '-t', pane, '@test_state', 'working'],
    ['-S', f.socket, 'set-option', '-w', '-t', pane, '@test_state', 'done'],
  ]);
});

test('tab hooks use the neutral state option if no style is configured', (t) => {
  const f = fixture(t);
  f.set();
  f.run('done');
  assert.deepEqual(f.calls(), [['-S', f.socket, 'set-option', '-w', '-t', pane, '@orchestrator_state', 'done']]);
});

test('tab hooks do nothing without valid config, on another server, or outside a valid pane', (t) => {
  const f = fixture(t);
  f.run('working');
  f.config('{');
  f.run('done');
  f.set();
  f.run('working', { tmux: `${join(f.home, 'other-server')},123,0` });
  f.run('done', { tmux: '' });
  f.run('working', { target: 'not-a-pane' });
  assert.deepEqual(f.calls(), []);
});

test('tab hooks still exit zero when the tmux change fails', (t) => {
  const f = fixture(t);
  f.set();
  f.run('done', { code: '3' });
  assert.equal(f.calls().length, 1, 'a real failure occurred on the configured server');
});

test('the emitted settings wire tab state to prompt submission and stop', () => {
  const { hooks } = JSON.parse(readFileSync(new URL('../.claude/settings.json', import.meta.url), 'utf8'));
  for (const [event, state] of [['UserPromptSubmit', 'working'], ['Stop', 'done']]) {
    assert.ok(hooks[event]?.some((entry) => entry.hooks.some(({ command }) =>
      command?.includes(`tab-state-${state}.mjs`))), `${event} emits tab-state-${state}`);
  }
});
