import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseGuardConfig } from '../setup/hooks/impl/workspace-guard.mjs';

const entry = new URL('../setup/hooks/impl/workspace-guard.mjs', import.meta.url);
const core = new URL('../setup/hooks/impl/lib/workspace-guard-core.mjs', import.meta.url);

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'guard-options-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'guard.json');
  const run = (argv, payload, config) => {
    if (config !== undefined) writeFileSync(file, JSON.stringify(config));
    return spawnSync(process.execPath, argv, {
      input: JSON.stringify({ cwd: home, ...payload }), encoding: 'utf8', timeout: 5000,
      env: {
        HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, 'config'), PATH: process.env.PATH,
        ...(config === undefined ? {} : { WORKSPACE_GUARD_CONFIG: file }),
      },
    });
  };
  const publicRun = (payload, config) => run([fileURLToPath(entry)], payload, config);
  return { run, publicRun };
}

test('blockEnterWorktree accepts only JSON booleans', () => {
  for (const value of [true, false]) {
    const parsed = parseGuardConfig(JSON.stringify({ blockEnterWorktree: value }));
    assert.equal(parsed.ok, true, `blockEnterWorktree accepts ${value}`);
    assert.equal(parsed.config.blockEnterWorktree, value);
  }
  for (const value of [null, 1, 'true', [], {}]) {
    const parsed = parseGuardConfig(JSON.stringify({ blockEnterWorktree: value }));
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /blockEnterWorktree/);
  }
});

test('the public guard blocks EnterWorktree only when configured', (t) => {
  const f = fixture(t);
  for (const tool_name of ['EnterWorktree', 'enterworktree']) {
    const payload = { tool_name, tool_input: {} };
    for (const config of [undefined, {}, { blockEnterWorktree: false }]) {
      const r = f.publicRun(payload, config);
      assert.equal(r.status, 0, r.stderr);
    }
    const r = f.publicRun(payload, { blockEnterWorktree: true });
    assert.equal(r.status, 2, 'the option blocks the harness tool');
    assert.match(r.stderr, /EnterWorktree/i);
    assert.doesNotMatch(r.stderr, /unknown key/i);
  }
});

test('requireConfig true refuses even benign shell input when the default is missing', async (t) => {
  assert.ok(existsSync(core), 'the strict guard core is shipped');
  const { runGuard } = await import(core);
  assert.equal(typeof runGuard, 'function', 'the core exports runGuard({ requireConfig })');
  const f = fixture(t);
  const args = ['--input-type=module', '-e', `import { runGuard } from ${JSON.stringify(core.href)};
    const code = await runGuard({ requireConfig: true });
    if (typeof code === 'number') process.exitCode = code;`];
  for (const tool_name of ['Bash', 'shell']) {
    const payload = { tool_name, tool_input: { command: 'pwd' } };
    const missing = f.run(args, payload);
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /config/i);
    assert.equal(f.run(args, payload, {}).status, 0, 'a valid file re-enables benign shell input');
  }
});

test('public guard without config keeps the v0.7.0 shell baseline', (t) => {
  const { publicRun } = fixture(t);
  const call = (command) => publicRun({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(call('pwd').status, 0);
  assert.equal(call('git push --force').status, 2);
});

test('the emitted pre-tool workspace guard matches shell and EnterWorktree', () => {
  const settings = JSON.parse(readFileSync(new URL('../.claude/settings.json', import.meta.url), 'utf8'));
  const guards = settings.hooks.PreToolUse.filter(({ hooks }) =>
    hooks.some(({ command }) => command?.includes('workspace-guard.mjs')));
  const selectors = guards.flatMap(({ matcher }) => matcher.split('|'));
  assert.ok(selectors.includes('Bash'), 'shell selector remains emitted');
  assert.ok(selectors.includes('EnterWorktree'), 'enter-worktree selector is emitted for Claude Code');
});
