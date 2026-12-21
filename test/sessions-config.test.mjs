import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { journalEvent } from '../scripts/lib/sessions-core.mjs';

const cli = fileURLToPath(new URL('../scripts/sessions.mjs', import.meta.url));

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sessions-config-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  const worktree = join(home, 'trees', 'test-worktree');
  const xdg = join(home, 'config');
  const registry = join(home, 'registry');
  const config = join(xdg, 'jbr-orchestrator', 'sessions.json');
  const harness = join(home, 'claude');
  const toolEnv = {
    HOME: home, USERPROFILE: home, PATH: `${home}:${process.env.PATH}`, XDG_CONFIG_HOME: xdg,
    MAGCC_SESSIONS_DIR: registry, MAGCC_SESSIONS_TEST: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env: toolEnv, stdio: 'pipe' });
  mkdirSync(repo);
  mkdirSync(join(home, 'trees'));
  mkdirSync(join(xdg, 'jbr-orchestrator'), { recursive: true });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Fixture', '--allow-empty');
  git('worktree', 'add', '-qb', 'test-branch', worktree);
  writeFileSync(harness, '#!/bin/sh\n[ "$1" = agents ] || exit 99\nprintf "[]\\n"\n', { mode: 0o700 });
  writeFileSync(join(home, 'opencode'), '#!/bin/sh\n[ "$1" = --version ] || exit 99\nprintf "2.5.1\\n"\n', { mode: 0o700 });
  const plan = join(worktree, 'test.agent.md');
  const prompt = join(home, 'prompt.txt');
  writeFileSync(plan, '# Test plan\n');
  writeFileSync(prompt, 'Test prompt body.\n');
  const set = (values) => writeFileSync(config, JSON.stringify({ schemaVersion: 1, ...values }));
  function run({ tier = 'standard', args = [], wt = worktree } = {}) {
    const r = spawnSync(process.execPath, [
      cli, 'launch', '--name', 'test-session', '--plan', 'test.agent.md', '--worktree', wt,
      '--tier', tier, '--prompt-file', prompt, '--json', ...args,
    ], { env: toolEnv, cwd: home, encoding: 'utf8', timeout: 5000 });
    assert.equal(existsSync(registry), false, 'a dry-run or refusal writes no registry');
    return r;
  }
  return { home, repo, git, worktree, config, set, run };
}

function preview(result) {
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.confirmed, false);
  return data;
}

test('modelPolicyOverlay merges by key and retains the base effort and other tiers', (t) => {
  const f = fixture(t);
  const oldStandard = preview(f.run());
  const oldFast = preview(f.run({ tier: 'fast' }));
  const overlay = join(f.home, 'overlay.toml');
  writeFileSync(overlay, '[tiers.anthropic]\nstandard = "test-model"\n');
  f.set({ modelPolicyOverlay: overlay });
  const overridden = preview(f.run());
  assert.equal(overridden.model, 'test-model', 'the overlay changes the configured tier');
  assert.equal(overridden.effort, oldStandard.effort, 'an untouched effort is retained');
  assert.equal(preview(f.run({ tier: 'fast' })).model, oldFast.model, 'an untouched tier is retained');
});

test('launch admits apex only if the selected provider policy defines it', (t) => {
  const f = fixture(t);
  const overlay = join(f.home, 'overlay.toml');
  writeFileSync(overlay, '[tiers.openai]\napex = "test-provider/test-apex"\n');
  f.set({ modelPolicyOverlay: overlay });
  assert.equal(f.run({ tier: 'apex' }).status, 1, 'another provider cannot supply apex');
  writeFileSync(overlay, '[tiers.anthropic]\napex = "test-apex"\n');
  assert.equal(preview(f.run({ tier: 'apex' })).model, 'test-apex');
});

test('settingsRoot supplies the reference permission mode', (t) => {
  const f = fixture(t);
  const args = ['--permission-mode', 'auto'];
  assert.equal(f.run({ args }).status, 1, 'auto needs a reference that allows it');
  mkdirSync(join(f.repo, '.claude'));
  writeFileSync(join(f.repo, '.claude', 'settings.json'), '{"permissions":{"defaultMode":"auto"}}');
  f.set({ settingsRoot: f.repo });
  assert.equal(preview(f.run({ args })).permissionMode, 'auto');
});

test('worktreeRoot admits a linked worktree inside it and refuses a realpath escape', (t) => {
  const f = fixture(t);
  f.set({ worktreeRoot: 'trees' });
  assert.equal(preview(f.run()).worktree, f.worktree);
  const outside = join(f.home, 'trees-other');
  f.git('worktree', 'add', '-qb', 'test-other', outside);
  writeFileSync(join(outside, 'test.agent.md'), '# Test plan\n');
  const link = join(f.home, 'trees', 'escape');
  symlinkSync(outside, link);
  const result = f.run({ wt: link });
  assert.equal(result.status, 1, 'the resolved worktree must be a strict descendant of worktreeRoot');
  assert.match(result.stderr, /worktree/i);
});

test('promptSuffixFile appends UTF-8 text at the inclusive 16 KiB limit', (t) => {
  const f = fixture(t);
  const file = join(f.home, 'suffix.txt');
  writeFileSync(file, `✓${'x'.repeat(16 * 1024 - 3)}`);
  f.set({ promptSuffixFile: file });
  assert.match(preview(f.run()).command, /Test prompt body.*✓x{100}/s);
});

for (const [label, content] of [
  ['over 16 KiB', 'é'.repeat(8193)], ['invalid UTF-8', Buffer.from([0xc3, 0x28])],
]) {
  test(`promptSuffixFile refuses ${label}`, (t) => {
    const f = fixture(t);
    const file = join(f.home, 'suffix.txt');
    writeFileSync(file, content);
    f.set({ promptSuffixFile: file });
    const result = f.run();
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes(`config-refused: ${f.config}: promptSuffixFile:`), result.stderr);
    assert.doesNotMatch(result.stderr, /Failed:|Refused \(/, "a config refusal has its own line, not the generic one");
  });
}

test('Claude Code dry-run honors deniedTools and --harness-option chrome', (t) => {
  const f = fixture(t);
  f.set({ harnesses: { 'claude-code': { deniedTools: ['TestTool', 'OtherTool'] } } });
  const { command } = preview(f.run({ args: ['--harness', 'claude-code', '--harness-option', 'chrome'] }));
  assert.match(command, /--chrome\b/);
  assert.match(command, /--disallowedTools\b[^]*TestTool[^]*OtherTool/);
});

test('launch dry-run selects the configured harness executable', (t) => {
  const f = fixture(t);
  const bin = join(f.home, 'test-executable');
  writeFileSync(bin, '#!/bin/sh\n[ "$1" = agents ] || exit 99\nprintf "[]\\n"\n', { mode: 0o700 });
  f.set({ harnesses: { 'claude-code': { bin } } });
  assert.ok(preview(f.run()).command.includes(bin), 'the preview uses the same configured executable as a launch');
});

test('launch refuses an unregistered harness without falling back to Claude Code', (t) => {
  const f = fixture(t);
  const result = f.run({ args: ['--harness', 'test-harness'] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /harness/i);
  assert.equal(result.stdout, '');
});

test('launch --harness opencode refuses --harness-option chrome', (t) => {
  const f = fixture(t);
  const overlay = join(f.home, 'overlay.toml');
  writeFileSync(overlay, '[tiers.openai]\nstandard = "test-provider/test-model"\n');
  f.set({ modelPolicyOverlay: overlay });
  const args = ['--harness', 'opencode'];
  assert.equal(preview(f.run({ args })).model, 'test-provider/test-model');
  const r = f.run({ args: [...args, '--harness-option', 'chrome'] });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /chrome/i);
  assert.doesNotMatch(r.stderr, /unknown option.*harness-option/i);
});

test('the launched journal event preserves its adapter id in the write schema', () => {
  const { line, warnings } = journalEvent({
    event: 'launched', name: 'test-session', harness: 'opencode', sessionId: 'ses_test-session',
  });
  assert.equal(line?.harness, 'opencode', 'launched.harness survives serialization without a confirmed launch');
  assert.deepEqual(warnings, []);
});
