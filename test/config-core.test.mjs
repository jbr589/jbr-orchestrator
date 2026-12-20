import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/sessions.mjs', import.meta.url));

async function configCore() {
  const url = new URL('../scripts/lib/config-core.mjs', import.meta.url);
  assert.ok(existsSync(url), 'the pure configuration core is shipped');
  const core = await import(url);
  assert.equal(typeof core.parseConfig, 'function', 'G8 exports parseConfig(text, schema)');
  assert.ok(core.sessionsSchema, 'G8 exports the sessions schema table');
  return core;
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'sessions-grammar-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const xdg = join(home, 'config');
  const registry = join(home, 'registry');
  const defaultFile = join(xdg, 'jbr-orchestrator', 'sessions.json');
  const write = (file, config) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(config));
    return file;
  };
  const bin = join(home, 'test-program');
  writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const run = (args = [], config) => spawnSync(process.execPath, [cli, 'list', '--json', ...args], {
    encoding: 'utf8',
    timeout: 5000,
    env: {
      PATH: home, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg,
      MAGCC_SESSIONS_DIR: registry, MAGCC_SESSIONS_TEST: '1', MAGCC_SESSIONS_HARNESS_BIN: bin,
      ...(config === undefined ? {} : { MAGCC_SESSIONS_CONFIG: config }),
    },
  });
  return { home, registry, defaultFile, bin, write, run };
}

function refusal(result, file, key, reason) {
  assert.equal(result.status, 1, `configuration refusal for ${key}: ${result.stderr}`);
  assert.ok(result.stderr.includes(`config-refused: ${file}: ${key}: ${reason}`), result.stderr);
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /test-hidden-value/);
}

test('G8 accepts the complete R2 schema without consulting the filesystem', async () => {
  const { parseConfig, sessionsSchema } = await configCore();
  const config = {
    schemaVersion: 1, modelPolicyOverlay: '~/test-policy.toml', settingsRoot: '/test/settings',
    worktreeRoot: 'work/trees', runner: 'tmux', promptSuffixFile: '/test/suffix.txt',
    harnesses: {
      'claude-code': { bin: '/test/claude', deniedTools: ['TestTool'] },
      opencode: { bin: '/test/opencode', deniedTools: ['test_tool'], titles: ['test-session'] },
    },
    tmux: {
      server: 'test-server', session: 'test-session', envAllow: ['TEST_KEEP'],
      envStrip: ['TEST_DROP_'], style: { stateOption: '@test_state' },
    },
    terminal: { open: ['/test/opener', '{title}', '{attach}'] },
  };
  const result = parseConfig(JSON.stringify(config), sessionsSchema);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(JSON.parse(JSON.stringify(result.config)), config);
});

for (const [label, text] of [
  ['ill-formed JSON', '{'], ['non-object JSON', '[]'], ['absent schema version', '{}'],
  ['wrong schema version', '{"schemaVersion":2}'], ['string schema version', '{"schemaVersion":"1"}'],
]) {
  test(`G1 refuses ${label}`, async () => {
    const { parseConfig, sessionsSchema } = await configCore();
    const result = parseConfig(text, sessionsSchema);
    assert.equal(result.ok, false, label);
    assert.ok(result.error, 'the parser returns a refusal');
  });
}

for (const [key, config, reason] of [
  ['harnesses.opencode.extra', { harnesses: { opencode: { extra: 'test-hidden-value' } } }, 'unknown-key'],
  ['harnesses.claude-code.titles', { harnesses: { 'claude-code': { titles: ['test-hidden-value'] } } }, 'unknown-key'],
  ['contextThreshold', { contextThreshold: 10000 }, 'unknown-key'],
  ['repositoryCommands', { repositoryCommands: {} }, 'unknown-key'],
  ['runner', { runner: 'test-hidden-value' }, 'outside-vocabulary'],
  ['harnesses.test-harness', { harnesses: { 'test-harness': {} } }, 'outside-vocabulary'],
  ['settingsRoot', { settingsRoot: 'test-hidden-value' }, 'not-absolute'],
  ['promptSuffixFile', { promptSuffixFile: '/test/$test-hidden-value' }, 'not-absolute'],
  ['modelPolicyOverlay', { modelPolicyOverlay: '/test/%test-hidden-value%' }, 'not-absolute'],
  ['terminal.open', { terminal: { open: 'test-hidden-value' } }, 'wrong-type'],
  ['harnesses.opencode.titles', { harnesses: { opencode: { titles: 'test-hidden-value' } } }, 'wrong-type'],
  ['tmux.style.extra', { tmux: { style: { extra: 'test-hidden-value' } } }, 'unknown-key'],
]) {
  test(`configuration refuses ${key} (${reason}) before writing`, (t) => {
    const f = fixture(t);
    const file = f.write(f.defaultFile, { schemaVersion: 1, ...config });
    refusal(f.run(), file, key, reason);
    assert.equal(existsSync(f.registry), false);
  });
}

test('G5 chooses flag, variable, then default, and refuses a missing explicit file', (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0, 'missing default is neutral');
  f.write(f.defaultFile, { schemaVersion: 1, runner: 'test-hidden-value' });
  const env = f.write(join(f.home, 'env.json'), { schemaVersion: 1 });
  const flag = f.write(join(f.home, 'flag.json'), { schemaVersion: 1 });
  refusal(f.run(), f.defaultFile, 'runner', 'outside-vocabulary');
  assert.equal(f.run([], env).status, 0, 'environment wins over the default');
  f.write(env, { schemaVersion: 1, runner: 'test-hidden-value' });
  assert.equal(f.run(['--config', flag], env).status, 0, 'flag wins over the environment');
  const missing = join(f.home, 'missing.json');
  for (const result of [f.run([], missing), f.run(['--config', missing], flag)]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /config-refused: .*missing\.json: .*missing-file/);
  }
});

for (const key of ['harnesses.claude-code.bin', 'terminal.open[0]']) {
  for (const kind of ['relative', 'symlink', 'non-executable', 'group-writable', 'other-writable']) {
    test(`G4 refuses a ${kind} executable at ${key}`, (t) => {
      const f = fixture(t);
      let bin = f.bin;
      if (kind === 'relative') bin = 'test-program';
      if (kind === 'symlink') {
        bin = join(f.home, 'link');
        symlinkSync(f.bin, bin);
      }
      if (kind === 'non-executable') chmodSync(bin, 0o600);
      if (kind === 'group-writable') chmodSync(bin, 0o720);
      if (kind === 'other-writable') chmodSync(bin, 0o702);
      const config = key.startsWith('harnesses')
        ? { harnesses: { 'claude-code': { bin } } }
        : { terminal: { open: [bin, '{attach}'] } };
      f.write(f.defaultFile, { schemaVersion: 1, ...config });
      refusal(f.run(), f.defaultFile, key, 'unsafe-command');
    });
  }
}

for (const placeholder of ['prefix-{attach}', '{unexpected}']) {
  test(`G4 refuses the terminal placeholder ${placeholder}`, (t) => {
    const f = fixture(t);
    f.write(f.defaultFile, { schemaVersion: 1, terminal: { open: [f.bin, placeholder] } });
    const result = f.run();
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`config-refused: ${f.defaultFile}: terminal.open`), result.stderr);
    assert.doesNotMatch(result.stderr, /\{(?:attach|unexpected)\}/);
  });
}
