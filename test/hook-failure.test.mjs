// A guard that cannot run must block: Claude Code lets the action through when a hook script is missing, crashes or times
// out, unless its entry carries `"onFailure": "block"` (Claude Code 2.1.295 or later). Only the hooks that block carry it:
// on a sensor, a failure would stop the work for nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hookWiring } from '../scripts/lib/provision-core.mjs';

const GUARDS = ['plan-gate', 'workspace-guard'];
const settingsText = readFileSync(new URL('../.claude/settings.json', import.meta.url), 'utf8');

/** The names of the hook scripts of a settings text whose entry blocks on a failure, sorted. */
function blocking(text) {
  return Object.values(JSON.parse(text).hooks).flat().flatMap(({ hooks }) => hooks)
    .filter(({ onFailure }) => onFailure === 'block')
    .map(({ command }) => /hooks\/([\w-]+)\.mjs/.exec(command)[1]).sort();
}

test('the emitted settings block on a failure of a guard, and of a guard only', () => {
  assert.deepEqual(blocking(settingsText), GUARDS);
});

test('the wiring of a third-party worktree keeps it', () => {
  const scripts = [...settingsText.matchAll(/\.claude\/hooks\/[\w-]+\.mjs/g)].map(([path]) => path);
  const { text, warnings } = hookWiring(settingsText, scripts);
  assert.deepEqual(warnings, []);
  assert.deepEqual(blocking(text), GUARDS);
});

test('a value other than "block" is dropped from the wiring with a warning', () => {
  const command = 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/a.mjs"';
  const settings = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command, onFailure: 'blok' }] }] } });
  const { text, warnings } = hookWiring(settings, ['.claude/hooks/a.mjs']);
  assert.equal('onFailure' in JSON.parse(text).hooks.PreToolUse[0].hooks[0], false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /onFailure/);
});
