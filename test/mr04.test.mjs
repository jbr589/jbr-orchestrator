import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('SY-04: session commands use the normal shell permission flow', () => {
  for (const command of ['ask-can-close', 'sessions', 'handover']) {
    assert.doesNotMatch(read(`setup/commands/${command}.md`).split('---')[1], /^capabilities:.*\bshell\b/m, command);
    assert.doesNotMatch(read(`.claude/commands/${command}.md`).split('---')[1], /^allowed-tools:.*\bBash(?:,|\s*$)/m, command);
  }
});

test('SY-12: the emitted plan gate is wired to the supported editing tools', () => {
  const { hooks } = JSON.parse(read('.claude/settings.json'));
  const gate = hooks.PreToolUse.find(({ hooks }) => hooks.some(({ command }) => command.includes('plan-gate.mjs')));
  // R2: magcc 0.4.1 closed matcher vocabulary no longer emits MultiEdit/NotebookEdit; the plan-gate stays a non-blocking reminder
  assert.equal(gate.matcher, 'Edit|Write');
});

test('SY-25: documentation and pipeline prompts only use the pinned local compiler', () => {
  for (const file of ['README.md', 'CHANGELOG.md', 'setup/commands/pipeline-run.md',
    '.claude/commands/pipeline-run.md', '.opencode/command/pipeline-run.md', '.pi/prompts/pipeline-run.md']) {
    assert.doesNotMatch(read(file), /\bnpx\s+magcc\b/, file);
    assert.match(read(file), /\bnpm exec --no -- magcc\b/, file);
  }
});
