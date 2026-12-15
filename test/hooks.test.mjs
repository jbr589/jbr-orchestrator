// Tests of the guard hooks under setup/hooks/impl. Each hook exposes a pure `evaluate()`;
// a few tests also drive the real entry point through stdin to pin the exit codes.
//
// Freshness of the plan marker is always judged against an injected `now` and a marker
// mtime set explicitly: the wall clock never decides a verdict here.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluate as budget } from '../setup/hooks/impl/agent-budget-guard.mjs';
import { evaluate as gate } from '../setup/hooks/impl/plan-gate.mjs';
import { evaluate as promptDetect } from '../setup/hooks/impl/plan-prompt-detect.mjs';
import { evaluate as skillDetect } from '../setup/hooks/impl/plan-skill-detect.mjs';
import { evaluate as guard } from '../setup/hooks/impl/workspace-guard.mjs';
import { markerPath } from '../setup/hooks/impl/lib/plan-marker.mjs';

const impl = (name) => fileURLToPath(new URL(`../setup/hooks/impl/${name}.mjs`, import.meta.url));

/**
 * Run a hook entry point with a raw stdin text, in a hermetic environment: HOME and
 * XDG_CONFIG_HOME point into a throwaway directory, and nothing that selects a guard
 * configuration or a project directory (nor a git redirection) is inherited from the parent.
 * A test that wants one passes it in `env`.
 */
function runHook(name, stdin, env = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hook-home-'));
  const inherited = { ...process.env };
  for (const key of ['WORKSPACE_GUARD_CONFIG', 'CLAUDE_PROJECT_DIR', 'GIT_DIR', 'GIT_WORK_TREE']) delete inherited[key];
  try {
    const r = spawnSync(process.execPath, [impl(name)], {
      input: stdin,
      encoding: 'utf8',
      env: { ...inherited, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg'), ...env },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
describe('agent-budget-guard', () => {
  const call = (input) => ({ tool_name: 'Agent', tool_input: input });

  it('warns on an explicit model without any justification', () => {
    const v = budget(call({ model: 'some-model', prompt: 'Do the thing.' }));
    assert.equal(v.warn, true);
    assert.match(v.message, /model-justified/, 'the warning names the mention that silences it');
  });

  it('warns on an explicit model when the call has no prompt at all', () => {
    assert.equal(budget(call({ model: 'some-model' })).warn, true);
  });

  it('stays silent when the prompt carries "model-justified: <reason>"', () => {
    const v = budget(call({ model: 'x', prompt: 'Review the diff.\nmodel-justified: needs the deep tier once' }));
    assert.deepEqual(v, { warn: false });
  });

  it('stays silent for the shortest justification, "model-justified: x"', () => {
    assert.equal(budget(call({ model: 'x', prompt: 'model-justified: x' })).warn, false);
  });

  it('still warns when the mention has no reason after the colon', () => {
    assert.equal(budget(call({ model: 'x', prompt: 'model-justified:' })).warn, true);
    assert.equal(budget(call({ model: 'x', prompt: 'model-justified:   ' })).warn, true);
  });

  it('still warns when "model-justified" is named without the colon form', () => {
    assert.equal(budget(call({ model: 'x', prompt: 'the model-justified rule says nothing here' })).warn, true);
  });

  it('stays silent when no model is set', () => {
    assert.deepEqual(budget(call({ prompt: 'Do the thing.' })), { warn: false });
    assert.deepEqual(budget(call({ model: '', prompt: 'Do the thing.' })), { warn: false });
    assert.deepEqual(budget(call({ model: null, prompt: 'Do the thing.' })), { warn: false });
  });

  it('never throws and never warns on absurd input', () => {
    const absurd = [undefined, null, 'a string', 42, true, [], [1, 2], {}, { tool_input: null },
      { tool_input: 'text' }, { tool_input: 7 }, { tool_input: { model: 'x', prompt: 12 } }];
    for (const payload of absurd.slice(0, -1)) {
      assert.deepEqual(budget(payload), { warn: false }, JSON.stringify(payload));
    }
    // A non-string prompt cannot justify anything: the explicit model still warns.
    assert.equal(budget(absurd.at(-1)).warn, true);
  });

  it('never blocks: the entry point exits 0 and prints the warning as additional context', () => {
    const r = runHook('agent-budget-guard', JSON.stringify(call({ model: 'x', prompt: 'p' })));
    assert.equal(r.code, 0);
    const out = JSON.parse(r.out);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.match(out.hookSpecificOutput.additionalContext, /model-justified/);
  });

  it('prints nothing and exits 0 when there is nothing to warn about', () => {
    const r = runHook('agent-budget-guard', JSON.stringify(call({ prompt: 'p' })));
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
  });

  it('fails open on unreadable stdin', () => {
    for (const raw of ['', 'not json at all', '{"tool_input": ']) {
      const r = runHook('agent-budget-guard', raw);
      assert.equal(r.code, 0, JSON.stringify(raw));
      assert.equal(r.out, '', JSON.stringify(raw));
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('plan-gate', () => {
  // The marker is fresh for strictly less than 30 minutes.
  const MINUTE = 60 * 1000;
  const T0 = 1_700_000_000; // marker mtime, in epoch seconds
  const MTIME_MS = T0 * 1000;

  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plan-gate-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const write = (file, sessionId = 'sess1') => ({
    tool_name: 'Write', session_id: sessionId, tool_input: { file_path: file },
  });
  const PLAN = 'docs/plans/plan-demo.md';
  const markerFile = (sessionId = 'sess1') => markerPath({ session_id: sessionId }, dir);
  const arm = (sessionId = 'sess1', mtimeSeconds = T0) => {
    writeFileSync(markerFile(sessionId), '');
    utimesSync(markerFile(sessionId), mtimeSeconds, mtimeSeconds);
  };

  it('blocks a plan write when there is no marker', () => {
    const v = gate(write(PLAN), { dir, now: MTIME_MS });
    assert.equal(v.block, true);
    assert.match(v.message, /PLAN GATE/);
    assert.match(v.message, /\/plan-action/);
  });

  it('names /plan-action, /plan-run and, generically, the command that runs an epic', () => {
    const v = gate(write(PLAN), { dir, now: MTIME_MS });
    assert.ok(v.message.includes('/plan-action <description>'));
    assert.ok(v.message.includes('/plan-run docs/plans/plan-<slug>.agent.md'));
    assert.ok(v.message.includes('or the command your setup uses to run an epic'));
    // /epic-run is shipped by this repository since 0.2.0; the message still words the epic
    // command generically and never names it.
    assert.ok(
      !v.message.includes('epic-run'),
      'the message names the epic command generically, never by name',
    );
  });

  it('puts the exact marker path in the block message, as the escape hatch', () => {
    const v = gate(write(PLAN), { dir, now: MTIME_MS });
    assert.ok(v.message.includes(markerFile()), `message must contain ${markerFile()}`);
    assert.match(v.message, /create an empty regular\s+file/);
  });

  it('blocks Edit-style payloads and the camelCase path key as well', () => {
    const edit = { tool_name: 'Edit', session_id: 'sess1', tool_input: { filePath: PLAN } };
    assert.equal(gate(edit, { dir, now: MTIME_MS }).block, true);
  });

  it('blocks the agent view of a plan too', () => {
    assert.equal(gate(write('docs/plans/plan-demo.agent.md'), { dir, now: MTIME_MS }).block, true);
  });

  it('blocks absolute and Windows-style paths to a plan', () => {
    assert.equal(gate(write('/work/repo/docs/plans/plan-demo.md'), { dir, now: MTIME_MS }).block, true);
    assert.equal(gate(write('C:\\work\\repo\\docs\\plans\\plan-demo.md'), { dir, now: MTIME_MS }).block, true);
  });

  it('SY-12: matches canonical plan paths independently of separators and case', () => {
    for (const file of ['docs//plans/plan-demo.md', 'docs/./plans/plan-demo.md', 'Docs/Plans/PLAN-demo.MD']) {
      assert.equal(gate(write(file), { dir, now: MTIME_MS }).block, true, file);
    }
    assert.equal(gate(write('docs/plans/../other/plan-demo.md'), { dir, now: MTIME_MS }).block, false);
    assert.equal(gate({ ...write('./plan-demo.md'), cwd: '/work/repo/docs/plans' }, { dir, now: MTIME_MS }).block, true);
    assert.equal(gate({
      tool_name: 'NotebookEdit', session_id: 'sess1', tool_input: { notebook_path: PLAN },
    }, { dir, now: MTIME_MS }).block, true);
  });

  it('SY-15: the marker name does not expose the session id or collide after name sanitisation', () => {
    const first = gate(write(PLAN, 'same/key'), { dir }).message;
    const second = gate(write(PLAN, 'same_key'), { dir }).message;
    const name = (message) => message.match(/\.plan-ack-[\w-]+/)?.[0];
    assert.match(name(first), /^\.plan-ack-[a-f0-9]{64}$/);
    assert.notEqual(name(first), name(second));
  });

  it('SY-15: only a regular marker file can open the gate', () => {
    const path = markerFile();
    mkdirSync(path);
    assert.equal(gate(write(PLAN), { dir, now: statSync(path).mtimeMs }).block, true);
  });

  it('SY-15: refreshing a marker replaces the entry without modifying the old file', {
    skip: process.platform === 'win32',
  }, () => {
    const path = markerFile();
    writeFileSync(path, 'old marker');
    const old = openSync(path, 'r');
    try {
      promptDetect({ prompt: '/plan-run', session_id: 'sess1' }, { dir });
      assert.equal(readFileSync(old, 'utf8'), 'old marker');
      assert.equal(readFileSync(path, 'utf8'), '');
    } finally {
      closeSync(old);
    }
  });

  it('lets any other path through, marker or not', () => {
    const others = [
      'docs/plans/notes.md', // in the plans folder but not a plan-*.md
      'docs/plans/plan-demo.txt', // wrong extension
      'docs/other/plan-demo.md', // wrong folder
      'src/plan-demo.md',
      'README.md',
    ];
    for (const file of others) {
      assert.deepEqual(gate(write(file), { dir, now: MTIME_MS }), { block: false }, file);
    }
  });

  it('lets through a payload with no usable path', () => {
    for (const payload of [undefined, null, {}, { tool_input: {} }, { tool_input: { file_path: '' } }, { tool_input: { file_path: 5 } }]) {
      assert.deepEqual(gate(payload, { dir, now: MTIME_MS }), { block: false }, JSON.stringify(payload));
    }
  });

  it('lets a plan write through with a fresh marker', () => {
    arm();
    assert.deepEqual(gate(write(PLAN), { dir, now: MTIME_MS + 1 * MINUTE }), { block: false });
  });

  it('keeps the gate open until the last second of the 30-minute window', () => {
    arm();
    assert.equal(gate(write(PLAN), { dir, now: MTIME_MS + 29 * MINUTE + 59_000 }).block, false);
  });

  it('blocks once the marker is exactly 30 minutes old', () => {
    arm();
    assert.equal(gate(write(PLAN), { dir, now: MTIME_MS + 30 * MINUTE }).block, true);
  });

  it('blocks with a stale marker, and the message still gives the marker path', () => {
    arm();
    const v = gate(write(PLAN), { dir, now: MTIME_MS + 31 * MINUTE });
    assert.equal(v.block, true);
    assert.ok(v.message.includes(markerFile()));
  });

  it('accepts a function as the injected clock', () => {
    arm();
    assert.equal(gate(write(PLAN), { dir, now: () => MTIME_MS + 5 * MINUTE }).block, false);
    assert.equal(gate(write(PLAN), { dir, now: () => MTIME_MS + 45 * MINUTE }).block, true);
  });

  it('judges the marker by its mtime, not by its content or creation', () => {
    writeFileSync(markerFile(), 'written long after, content is irrelevant');
    utimesSync(markerFile(), T0 - 3600, T0 - 3600); // one hour before T0
    assert.equal(gate(write(PLAN), { dir, now: MTIME_MS }).block, true);
  });

  it('keeps sessions apart: the marker of one session does not unlock another', () => {
    arm('sess1');
    assert.equal(gate(write(PLAN, 'sess1'), { dir, now: MTIME_MS + MINUTE }).block, false);
    const other = gate(write(PLAN, 'sess2'), { dir, now: MTIME_MS + MINUTE });
    assert.equal(other.block, true);
    assert.ok(other.message.includes(markerFile('sess2')));
  });

  it('keeps the marker inside the marker folder whatever the session id says', () => {
    const v = gate(write(PLAN, '../../escape'), { dir, now: MTIME_MS });
    assert.equal(v.block, true);
    assert.ok(v.message.includes(markerFile('../../escape')), 'the marker stays under dir');
    assert.ok(!v.message.includes('..'), 'no path traversal in the marker path');
  });

  it('blocks through the real entry point: exit 2 with the message on stderr', () => {
    const r = runHook('plan-gate', JSON.stringify(write(PLAN, 'entry1')), { TMPDIR: dir });
    assert.equal(r.code, 2);
    assert.ok(r.err.includes(markerFile('entry1')));
  });

  it('lets an unrelated write through the real entry point: exit 0', () => {
    const r = runHook('plan-gate', JSON.stringify(write('README.md', 'entry1')), { TMPDIR: dir });
    assert.equal(r.code, 0);
  });

  it('fails closed on unreadable stdin through the real entry point: exit 2', () => {
    for (const raw of ['', 'not json', '{"tool_input": ']) {
      const r = runHook('plan-gate', raw, { TMPDIR: dir });
      assert.equal(r.code, 2, JSON.stringify(raw));
      assert.match(r.err, /PLAN GATE: internal error/, JSON.stringify(raw));
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('plan-prompt-detect and plan-skill-detect', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plan-detect-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const marker = (sessionId = 'sess1') => markerPath({ session_id: sessionId }, dir);
  const prompt = (text, sessionId = 'sess1') => ({ session_id: sessionId, prompt: text });
  const skill = (name, sessionId = 'sess1') => ({ session_id: sessionId, tool_name: 'Skill', tool_input: { skill: name } });

  describe('plan-prompt-detect', () => {
    it('drops the marker when the user types /plan-action', () => {
      const v = promptDetect(prompt('/plan-action add a login page'), { dir });
      assert.deepEqual(v, { block: false });
      assert.ok(existsSync(marker()));
    });

    it('drops the marker for /plan-run, with or without arguments', () => {
      promptDetect(prompt('/plan-run docs/plans/plan-demo.agent.md'), { dir });
      assert.ok(existsSync(marker()));
      promptDetect(prompt('/plan-run', 'sess2'), { dir });
      assert.ok(existsSync(marker('sess2')));
    });

    it('also arms for the namespaced form', () => {
      promptDetect(prompt('/orchestrator:plan-run docs/plans/plan-demo.agent.md'), { dir });
      assert.ok(existsSync(marker()));
    });

    it('drops the marker for /epic-run, with or without arguments', () => {
      promptDetect(prompt('/epic-run docs/epics/epic-demo.md'), { dir });
      assert.ok(existsSync(marker()));
      promptDetect(prompt('/epic-run', 'sess2'), { dir });
      assert.ok(existsSync(marker('sess2')));
    });

    it('also arms /epic-run in the namespaced form', () => {
      promptDetect(prompt('/orchestrator:epic-run docs/epics/epic-demo.md'), { dir });
      assert.ok(existsSync(marker()));
    });

    it('does not arm for a longer name or a quoted /epic-run', () => {
      const prompts = ['/epic-runner', '/epic-run-x', '/epic-runs', '/epic', 'please run /epic-run', ' /epic-run', 'epic-run'];
      for (const text of prompts) {
        assert.deepEqual(promptDetect(prompt(text), { dir }), { block: false }, text);
        assert.equal(existsSync(marker()), false, `must not arm for: ${JSON.stringify(text)}`);
      }
    });

    it('does not arm for other prompts', () => {
      const prompts = ['hello', '/idea something', '/plan-run-x', '/plan-runner', '/plan-actions', 'please run /plan-run',
        ' /plan-run', 'plan-run', '', '/plan'];
      for (const text of prompts) {
        assert.deepEqual(promptDetect(prompt(text), { dir }), { block: false }, text);
        assert.equal(existsSync(marker()), false, `must not arm for: ${JSON.stringify(text)}`);
      }
    });

    it('never blocks and never throws on absurd input or an unwritable folder', () => {
      for (const payload of [undefined, null, 'x', 5, {}, { prompt: 12 }, { prompt: null }]) {
        assert.deepEqual(promptDetect(payload, { dir }), { block: false });
      }
      const missing = join(dir, 'does', 'not', 'exist');
      assert.deepEqual(promptDetect(prompt('/plan-run'), { dir: missing }), { block: false });
      assert.equal(existsSync(missing), false);
    });
  });

  describe('plan-skill-detect', () => {
    it('drops the marker for the plan-action and plan-run skills', () => {
      skillDetect(skill('plan-action'), { dir });
      assert.ok(existsSync(marker()));
      skillDetect(skill('plan-run', 'sess2'), { dir });
      assert.ok(existsSync(marker('sess2')));
    });

    it('also arms for a namespaced skill name', () => {
      assert.deepEqual(skillDetect(skill('orchestrator:plan-action'), { dir }), { block: false });
      assert.ok(existsSync(marker()));
    });

    it('drops the marker for the epic-run skill, plain and namespaced', () => {
      skillDetect(skill('epic-run'), { dir });
      assert.ok(existsSync(marker()));
      skillDetect(skill('orchestrator:epic-run', 'sess2'), { dir });
      assert.ok(existsSync(marker('sess2')));
    });

    it('does not arm for a skill name that only contains epic-run', () => {
      for (const name of ['epic-runner', 'xepic-run', 'epic-run-x', 'epic-run:extra', 'ns:epic-run-x', 'epic']) {
        assert.deepEqual(skillDetect(skill(name), { dir }), { block: false }, name);
        assert.equal(existsSync(marker()), false, `must not arm for: ${JSON.stringify(name)}`);
      }
    });

    it('does not arm for other skills', () => {
      for (const name of ['idea', 'plan-runner', 'xplan-run', 'plan-run-x', 'plan', '', 'plan-action:extra', 7, null]) {
        assert.deepEqual(skillDetect(skill(name), { dir }), { block: false }, String(name));
        assert.equal(existsSync(marker()), false, `must not arm for: ${JSON.stringify(name)}`);
      }
    });

    it('never blocks and never throws on absurd input or an unwritable folder', () => {
      for (const payload of [undefined, null, 'x', 5, {}, { tool_input: null }, { tool_input: 'plan-run' }]) {
        assert.deepEqual(skillDetect(payload, { dir }), { block: false });
      }
      assert.deepEqual(skillDetect(skill('plan-run'), { dir: join(dir, 'missing', 'sub') }), { block: false });
    });
  });

  describe('the chain with plan-gate', () => {
    const PLAN = { tool_name: 'Write', session_id: 'sess1', tool_input: { file_path: 'docs/plans/plan-demo.md' } };

    it('a typed /plan-run unlocks the gate for the same session only', () => {
      assert.equal(gate(PLAN, { dir, now: 0 }).block, true, 'locked before arming');
      promptDetect(prompt('/plan-run docs/plans/plan-demo.agent.md'), { dir });
      const mtime = statSync(marker()).mtimeMs;
      assert.equal(gate(PLAN, { dir, now: mtime + 60_000 }).block, false);
      assert.equal(gate({ ...PLAN, session_id: 'sess2' }, { dir, now: mtime + 60_000 }).block, true);
    });

    it('a skill invocation unlocks the gate as well', () => {
      skillDetect(skill('plan-action'), { dir });
      const mtime = statSync(marker()).mtimeMs;
      assert.equal(gate(PLAN, { dir, now: mtime + 60_000 }).block, false);
    });

    it('the armed marker goes stale after 30 minutes, whichever hook dropped it', () => {
      skillDetect(skill('plan-run'), { dir });
      const mtime = statSync(marker()).mtimeMs;
      assert.equal(gate(PLAN, { dir, now: mtime + 30 * 60 * 1000 }).block, true);
    });

    it('the detectors write the marker where the gate says to create it by hand', () => {
      const hint = gate(PLAN, { dir, now: 0 }).message;
      promptDetect(prompt('/plan-action x'), { dir });
      assert.ok(hint.includes(marker()), 'escape-hatch path and detector path are the same file');
      assert.ok(existsSync(marker()));
    });

    it('the real prompt hook arms the marker under TMPDIR and exits 0', () => {
      const r = runHook('plan-prompt-detect', JSON.stringify(prompt('/plan-run x', 'entry2')), { TMPDIR: dir });
      assert.equal(r.code, 0);
      assert.ok(existsSync(marker('entry2')));
    });

    it('a typed /epic-run unlocks the gate for the same session only', () => {
      promptDetect(prompt('/epic-run docs/epics/epic-demo.md'), { dir });
      const mtime = statSync(marker()).mtimeMs;
      assert.equal(gate(PLAN, { dir, now: mtime + 60_000 }).block, false);
      assert.equal(gate({ ...PLAN, session_id: 'sess2' }, { dir, now: mtime + 60_000 }).block, true);
    });

    it('an epic-run skill invocation unlocks the gate, and the marker goes stale after 30 minutes', () => {
      skillDetect(skill('epic-run'), { dir });
      const mtime = statSync(marker()).mtimeMs;
      assert.equal(gate(PLAN, { dir, now: mtime + 60_000 }).block, false);
      assert.equal(gate(PLAN, { dir, now: mtime + 30 * 60 * 1000 }).block, true);
    });

    it('the real hooks arm the marker for /epic-run and the epic-run skill, not for /epic-runner', () => {
      const p = runHook('plan-prompt-detect', JSON.stringify(prompt('/epic-run x', 'entry3')), { TMPDIR: dir });
      assert.equal(p.code, 0);
      assert.ok(existsSync(marker('entry3')));
      const s = runHook('plan-skill-detect', JSON.stringify(skill('epic-run', 'entry4')), { TMPDIR: dir });
      assert.equal(s.code, 0);
      assert.ok(existsSync(marker('entry4')));
      const n = runHook('plan-prompt-detect', JSON.stringify(prompt('/epic-runner x', 'entry5')), { TMPDIR: dir });
      assert.equal(n.code, 0);
      assert.equal(existsSync(marker('entry5')), false);
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('workspace-guard', () => {
  const sh = (command, extra = {}) => ({ tool_name: 'Bash', tool_input: { command }, cwd: '/work/repo', ...extra });
  const onFeature = { currentBranch: 'feat/x' };
  const onMain = { currentBranch: 'main' };

  const blocked = (command, opts = onFeature) => {
    const v = guard(sh(command), opts);
    assert.equal(v.block, true, `should block: ${command}`);
    return v;
  };
  const allowed = (command, opts = onFeature) => {
    assert.deepEqual(guard(sh(command), opts), { block: false }, `should allow: ${command}`);
  };

  it('SY-02: wrapper parsing preserves a normal read and a protected-branch decision', () => {
    for (const wrap of [
      (c) => `bash -lc '${c}'`,
      (c) => `timeout 30 ${c}`,
      (c) => `env LANG=C ${c}`,
      (c) => `sudo -u developer ${c}`,
    ]) {
      allowed(wrap('git status'), onMain);
      blocked(wrap('git commit -m example'), onMain);
    }
  });

  it('SY-02: checks mutations with alternate git metadata without blocking reads', () => {
    for (const prefix of ['git --git-dir /work/meta', 'git --work-tree=/work/tree',
      'env GIT_DIR=/work/meta LANG=C git', 'env GIT_WORK_TREE=/work/tree git']) {
      allowed(`${prefix} status`);
      assert.match(blocked(`${prefix} commit -m example`).message, /redirected/);
    }
  });

  it('SY-02: distinguishes push options, literal targets and targets that need expansion', () => {
    assert.match(blocked('git push --mirror origin').message, /mirror/);
    assert.match(blocked('git push origin "$branch"').message, /shell expansion/);
    assert.match(blocked('git -c alias.example=status example').message, /alias/);
    allowed('git -c alias.example=status status');
    allowed("git push origin 'feat/$literal'");
    allowed('git push -o feature origin feat/example');
    allowed('git commit -m "$message"');
  });

  it('SY-02: a directory change in a subshell does not move the enclosing command', () => {
    const loc = { currentBranch: (dir) => dir === resolve('/work/repo') ? 'main' : 'feat/example' };
    blocked('(cd /work/feature); git commit -m example', loc);
    blocked("bash -c 'cd /work/feature'; git commit -m example", loc);
  });

  describe('force push', () => {
    it('blocks the usual spellings', () => {
      for (const c of [
        'git push --force origin feat/x',
        'git push -f origin feat/x',
        'git push origin feat/x --force',
        'git push --force-with-lease origin feat/x',
        'git push --force-with-lease=feat/x:abc123 origin feat/x',
        'git push --force-if-includes origin feat/x',
        'git push -fu origin feat/x',
        'git push -uf origin feat/x',
      ]) blocked(c);
    });

    it('blocks a "+" refspec', () => {
      blocked('git push origin +feat/x');
      blocked('git push origin +HEAD:feat/x');
    });

    it('blocks it behind git options, wrappers, env words and cd', () => {
      blocked('git -C /work/other push --force origin feat/x');
      blocked('git -c push.default=current push -f origin feat/x');
      blocked('env GIT_TRACE=1 git push -f origin feat/x');
      blocked('sudo git push --force origin feat/x');
      blocked('cd /work/other && git push -f origin feat/x');
    });

    it('blocks it inside a chain, a pipe-less list or a nested shell', () => {
      blocked('git fetch && git push --force origin feat/x');
      blocked('echo start; git push -f origin feat/x');
      blocked('git status || git push --force origin feat/x');
      blocked('bash -c "git push --force origin feat/x"');
      blocked("sh -c 'git push -f origin feat/x'");
      blocked("bash -c \"cd /work/other && git push -f origin feat/x\"");
    });

    it('names the reason and quotes the command in the message', () => {
      const v = blocked('git push --force origin feat/x');
      assert.match(v.message, /WORKSPACE GUARD/);
      assert.match(v.message, /force/i);
      assert.ok(v.message.includes('git push --force origin feat/x'));
    });

    it('does not block a force flag that belongs to another command or to text', () => {
      allowed('git push origin feat/x');
      allowed('git push -u origin feat/x');
      allowed('git push origin feat/x --tags');
      allowed('git push --follow-tags origin feat/x');
      allowed('echo "git push --force"');
      allowed('git commit -m "document why git push --force is blocked"');
      allowed('rm -f build.log');
      allowed('git log --format=%h -n 3');
    });
  });

  describe('direct push to main or master', () => {
    it('blocks an explicit target', () => {
      blocked('git push origin main');
      blocked('git push origin master');
      blocked('git push -u origin main');
      blocked('git push origin HEAD:main');
      blocked('git push origin HEAD:refs/heads/main');
      blocked('git push origin refs/heads/master');
      blocked('git push origin feat/x:main');
    });

    it('blocks a bare push or a push of HEAD when the current branch is main', () => {
      blocked('git push', onMain);
      blocked('git push origin', onMain);
      blocked('git push origin HEAD', onMain);
      blocked('git push origin HEAD:refs/heads/main', onMain);
      blocked('git push', { currentBranch: 'master' });
    });

    it('lets a bare push or a push of HEAD through on a feature branch', () => {
      allowed('git push');
      allowed('git push origin HEAD');
      allowed('git push -u origin HEAD', onFeature);
    });

    it('SY-03: refuses an implicit target when the current branch is unknown', () => {
      blocked('git push', {});
      blocked('git push origin HEAD', { currentBranch: undefined });
      blocked('git push origin main', {});
    });

    it('does not mistake a branch that merely contains "main" for the protected one', () => {
      allowed('git push origin feat/main');
      allowed('git push origin maintenance');
      allowed('git push origin release/master-plan');
    });

    it('lets the happy path through', () => {
      allowed('git push origin feat/x');
      allowed('git push --set-upstream origin feat/x');
      allowed('git fetch origin && git push origin feat/x');
    });
  });

  describe('commit on main or master', () => {
    it('blocks a commit when the current branch is main or master', () => {
      blocked('git commit -m "x"', onMain);
      blocked('git commit -am x', { currentBranch: 'master' });
      blocked('git add . && git commit -m x', onMain);
    });

    it('lets a commit through on a feature branch, but not when the branch is unknown', () => {
      allowed('git commit -m "x"');
      blocked('git commit -m "x"', {});
    });

    it('asks currentBranch for the directory the command runs in', () => {
      const seen = [];
      const opts = { currentBranch: (dir) => { seen.push(dir); return dir.endsWith('main-checkout') ? 'main' : 'feat/x'; } };
      assert.equal(guard(sh('git commit -m x'), opts).block, false);
      assert.equal(guard(sh('git -C /work/main-checkout commit -m x'), opts).block, true);
      assert.equal(guard(sh('cd /work/main-checkout && git commit -m x'), opts).block, true);
      assert.deepEqual(seen, [resolve('/work/repo'), resolve('/work/main-checkout'), resolve('/work/main-checkout')]);
    });

    it('follows a checkout or switch earlier in the same command line', () => {
      allowed('git checkout -b feat/y && git commit -m x', onMain);
      allowed('git switch -c feat/y && git commit -m x', onMain);
      allowed('git checkout feat/y && git commit -m x', { ...onMain, hasBranch: (_, ref) => ref === 'feat/y' });
      blocked('git checkout main && git commit -m x', { ...onFeature, hasBranch: (_, ref) => ref === 'main' });
      blocked('git switch master && git commit -m x', onFeature);
    });

    it('SY-02: retains the current branch after checking out a file', () => {
      blocked('git checkout README.md && git commit -m example', onMain);
      allowed('git checkout README.md && git commit -m example', onFeature);
    });
  });

  it.todo('SY-02: commands generated by an interpreter, shell expansion or configured aliases');
  it.todo('SY-02: shell control flow and git push settings supplied by external configuration');

  describe('which payloads are inspected', () => {
    const FORCE = 'git push --force origin feat/x';

    it('inspects the tool name without regard to case', () => {
      for (const tool_name of ['Bash', 'bash', 'BASH', 'shell', 'Shell', 'SHELL']) {
        assert.equal(guard({ tool_name, tool_input: { command: FORCE } }, onFeature).block, true, tool_name);
      }
    });

    it('inspects a payload that names no tool but carries a command', () => {
      assert.equal(guard({ tool_input: { command: FORCE } }, onFeature).block, true);
    });

    it('ignores other tools, even with a force push in their input', () => {
      for (const tool_name of ['Write', 'Edit', 'Agent', 'Skill', 'Read']) {
        assert.deepEqual(guard({ tool_name, tool_input: { command: FORCE } }, onFeature), { block: false }, tool_name);
      }
    });

    it('lets through a payload with no command and never throws on absurd input', () => {
      for (const payload of [undefined, null, 'x', 5, [], {}, { tool_input: null }, { tool_input: {} },
        { tool_input: { command: '' } }, { tool_input: { command: 42 } }]) {
        assert.deepEqual(guard(payload, onFeature), { block: false }, JSON.stringify(payload));
      }
    });
  });

  describe('real entry point', () => {
    const stdin = (command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: tmpdir() });

    it('exits 2 with the message on stderr for a force push', () => {
      const r = runHook('workspace-guard', stdin('git push --force origin feat/x'));
      assert.equal(r.code, 2);
      assert.match(r.err, /WORKSPACE GUARD/);
      assert.equal(r.out, '');
    });

    it('exits 2 for a push to main spelled as HEAD:refs/heads/main', () => {
      assert.equal(runHook('workspace-guard', stdin('git push origin HEAD:refs/heads/main')).code, 2);
    });

    it('exits 0 for the happy path', () => {
      // The temporary directory has no `.git` directory, so the guard treats it as a shared
      // checkout: the push must carry an explicit absolute target.
      const r = runHook('workspace-guard', stdin(`git -C ${tmpdir()} push origin feat/x`));
      assert.equal(r.code, 0);
      assert.equal(r.err, '');
    });

    it('exits 0 for a mutation without a target from a linked worktree', () => {
      const dir = mkdtempSync(join(tmpdir(), 'hook-linked-'));
      try {
        writeFileSync(join(dir, '.git'), 'gitdir: /nonexistent\n'); // a worktree has a `.git` file
        const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git add notes' }, cwd: dir });
        const r = runHook('workspace-guard', payload);
        assert.equal(r.code, 0);
        assert.equal(r.err, '');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('does not inherit a guard configuration or a project directory from the parent process', () => {
      const dir = mkdtempSync(join(tmpdir(), 'hook-inherit-'));
      const saved = { config: process.env.WORKSPACE_GUARD_CONFIG, project: process.env.CLAUDE_PROJECT_DIR };
      try {
        writeFileSync(join(dir, '.git'), 'gitdir: /nonexistent\n');
        process.env.WORKSPACE_GUARD_CONFIG = join(dir, 'no-such-config.json'); // would exit 2 if inherited
        process.env.CLAUDE_PROJECT_DIR = join(dir, 'no-such-project'); // would read as a shared checkout
        const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git add notes' }, cwd: dir });
        const r = runHook('workspace-guard', payload);
        assert.equal(r.code, 0, r.err);
      } finally {
        for (const [name, value] of [['WORKSPACE_GUARD_CONFIG', saved.config], ['CLAUDE_PROJECT_DIR', saved.project]]) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('SY-03: refuses unreadable input', () => {
      for (const raw of ['not json', '', 'null', '[]', '{}']) {
        assert.equal(runHook('workspace-guard', raw).code, 2, JSON.stringify(raw));
      }
    });
  });
});
