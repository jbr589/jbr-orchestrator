// Judges of the commands that a session of a third-party repository runs: /plan-run and /plan-action.
//
// Statement 9: the emitted `plan-run` and `plan-action` commands call `<tool>/scripts/plan-graph.mjs` and read
// `<tool>/docs/plan-format.md`, never a relative `scripts/` or `docs/` path: a third-party repository has neither folder, the
// tool does. `<tool>` is the absolute path of the repository that carries the script, as the other commands of the tool
// (sessions, handover, overview, manager) already write it.
//
// The source of each command and every emitted copy are judged (the generated outputs are what a session reads).
//
// Every judge fails today because the behaviour is ABSENT: the message of the failure starts with "absent:".

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOOL } from './fixtures/third-party/world.mjs';

const absent = (condition, what) => assert.ok(condition, `absent: ${what}`);

const FOLDERS = ['setup/commands', '.claude/commands', '.opencode/command', '.pi/prompts'];

/**
 * Every occurrence of `reference` in `text` that is not written as `<tool>/<reference>`, with its line number. The sentence that
 * says what `<tool>` is (`<tool>` is the absolute path of the repository that carries `scripts/...`) names the folder itself.
 */
function unqualified(text, reference) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    if (line.includes('`<tool>` is the absolute path')) return;
    let from = 0;
    for (let at = line.indexOf(reference, from); at !== -1; at = line.indexOf(reference, from)) {
      if (!line.slice(0, at).endsWith('<tool>/')) found.push(`line ${index + 1}: ${line.trim()}`);
      from = at + reference.length;
    }
  });
  return found;
}

function judge(command, references) {
  for (const folder of FOLDERS) {
    const file = join(TOOL, folder, `${command}.md`);
    assert.ok(existsSync(file), `fixture: ${folder}/${command}.md exists`);
    const text = readFileSync(file, 'utf8');
    for (const reference of references) {
      const loose = unqualified(text, reference);
      absent(loose.length === 0, `${folder}/${command}.md cites ${reference} without <tool>/ (${loose.join(' | ')})`);
      absent(text.includes(`<tool>/${reference}`), `${folder}/${command}.md never cites <tool>/${reference}`);
    }
    absent(/`<tool>` is the absolute path/.test(text), `${folder}/${command}.md does not say what <tool> is`);
  }
}

describe('third-party repository: the planning commands find the tool, not the repository', () => {
  it('9: plan-run calls <tool>/scripts/plan-graph.mjs and reads <tool>/docs/plan-format.md', () => {
    judge('plan-run', ['scripts/plan-graph.mjs', 'docs/plan-format.md']);
  });

  it('9: plan-action calls <tool>/scripts/plan-graph.mjs and reads <tool>/docs/plan-format.md', () => {
    judge('plan-action', ['scripts/plan-graph.mjs', 'docs/plan-format.md']);
  });
});
