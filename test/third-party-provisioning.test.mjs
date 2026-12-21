// Judges of the provisioning of a linked worktree of a third-party repository by `launch --confirm`.
//
// The contract (one test per statement; the numbers are the ones of the statements of the plan):
//   1  launch --confirm provisions the linked worktree with the commands, agents and hooks of the tool, so that the launched
//      session finds /ask-can-close and its hooks append `report` events to the journal
//   2  launch without --confirm writes nothing in the worktree and says which files it would provision and which exclusion
//      lines it would add
//   3  a pre-existing file of the third-party repository stays byte for byte identical (CLAUDE.md, .gitattributes, a tracked
//      .claude/settings.json that has its own hooks, a team command)
//   4  a target that already exists (same name, or an existing .claude/settings.local.json) is skipped with a WARN that names
//      the file; nothing is overwritten
//   5  after provisioning, `git status --porcelain` of the worktree and of the main checkout is empty: every provisioned file is
//      excluded through the common info/exclude
//   6  no absolute path of the tool or of the workstation in a file tracked by the repository; the provisioned hook commands
//      resolve through the project directory variable
//   7  a second launch on the same worktree changes nothing (no duplicated exclusion line)
//   8  a refusal (a symlinked target, a target that resolves outside the worktree, the main worktree) names the output it
//      refuses to write, and writes nothing
//
// The mechanism is not judged: only what is left in the repositories and what the command says. The command is spawned; the
// harness is a fake binary, the repositories are real git repositories with a local bare remote and the base branch `trunk`,
// and every folder the tool reads or writes (registry, state, configuration root, home) is a temporary folder.
//
// Every judge fails today because the behaviour is ABSENT: each one states the absence first, with a message that starts with
// "absent:". A failure that does not start with that word is a bug of the judge, not of the tool.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  TOOL, arrangeHarness, disposeWorlds, git, hookCommands, launchArgs, listTree, makeLaunchWorld, pictureOf, said, SID_U,
} from './fixtures/third-party/world.mjs';

after(disposeWorlds);

const absent = (condition, what) => assert.ok(condition, `absent: ${what}`);

/** `launch --confirm` of PLAN-T; the launch itself works today, so a failure here is a bug of the judge. */
function launchConfirmed(w, options = {}) {
  const r = w.run(launchArgs(w, { confirm: true, ...options }));
  assert.equal(r.code, 0, `the launch itself must succeed: ${said(r)}`);
  return r;
}

const provisionedMarker = (w) => join(w.wt, '.claude', 'commands', 'ask-can-close.md');
/** The files the worktree has that git does not track, ignored or not. */
const localFiles = (w) => git(w.wt, ['ls-files', '--others']).split('\n').filter(Boolean);
const exclusionLines = (text) => (text ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));

describe('third-party repository: launch --confirm provisions the linked worktree', () => {
  it('1: provisions the commands, agents and hooks of the tool; /ask-can-close exists and the report hook appends to the journal', () => {
    const w = makeLaunchWorld();
    launchConfirmed(w);
    for (const folder of ['commands', 'agents', 'hooks']) {
      const sourceRoot = join(TOOL, '.claude', folder);
      for (const file of listTree(sourceRoot)) {
        const target = join(w.wt, '.claude', folder, file);
        absent(existsSync(target), `.claude/${folder}/${file} is not in the worktree`);
        assert.equal(readFileSync(target, 'utf8'), readFileSync(join(sourceRoot, file), 'utf8'), `.claude/${folder}/${file} is a copy of the tool's file`);
      }
    }
    absent(existsSync(provisionedMarker(w)), '/ask-can-close is not in the worktree');

    const settingsFile = join(w.wt, '.claude', 'settings.local.json');
    absent(existsSync(settingsFile), 'no .claude/settings.local.json wires the hooks');
    const command = hookCommands(readFileSync(settingsFile, 'utf8')).find((text) => text.includes('report-detect.mjs'));
    absent(command !== undefined, 'no hook command for report-detect.mjs');

    // The hook, run the way the harness runs it: through the command of the settings, in the worktree, from a session the tool launched.
    const launched = w.journalLines().find((line) => line['event'] === 'launched');
    const payload = { session_id: launched['sessionId'], tool_name: 'SendMessage', tool_input: { to: 'ORCH-MAIN', message: 'Verdict: done\nMR: none\n' } };
    const hook = spawnSync('sh', ['-c', command], { cwd: w.wt, env: w.env({ CLAUDE_PROJECT_DIR: w.wt }), input: JSON.stringify(payload), encoding: 'utf8' });
    assert.equal(hook.status, 0, hook.stderr);
    const reports = w.journalLines().filter((line) => line['event'] === 'report');
    absent(reports.length === 1, 'the hook of the worktree appended no `report` event to the journal');
    assert.equal(reports[0]['name'], 'PLAN-T');
    assert.equal(reports[0]['to'], 'ORCH-MAIN');
    assert.equal(reports[0]['summary'], 'Verdict: done');
  });

  it('2: launch without --confirm writes nothing in the worktree and says what it would provision and exclude', () => {
    const w = makeLaunchWorld();
    const before = { picture: pictureOf(w.wt), exclude: w.excludeText(), status: w.status(w.wt), journal: w.journalLines() };
    const r = w.run(launchArgs(w));
    assert.equal(r.code, 0, said(r));
    assert.deepEqual(pictureOf(w.wt), before.picture, 'the worktree is as it was');
    assert.equal(w.excludeText(), before.exclude, 'the exclusion file is as it was');
    assert.equal(w.status(w.wt), before.status);
    assert.deepEqual(w.journalLines(), before.journal, 'nothing is recorded');
    assert.deepEqual(w.harnessCalls().filter((call) => call['argv'][0] === '--bg'), [], 'nothing is launched');
    const text = said(r);
    absent(text.includes('ask-can-close.md'), 'the output does not name a command it would provision');
    absent(text.includes('report-detect.mjs'), 'the output does not name a hook it would provision');
    absent(text.includes('settings.local.json'), 'the output does not name the settings file it would write');
    absent(/exclude/i.test(text), 'the output does not mention the exclusion lines it would add');
  });
});

describe('third-party repository: nothing that exists is ever changed', () => {
  it('3: keeps every pre-existing file byte for byte (CLAUDE.md, .gitattributes, settings.json with its own hooks, a team command)', () => {
    const w = makeLaunchWorld();
    launchConfirmed(w);
    absent(existsSync(provisionedMarker(w)), 'nothing was provisioned: the judge would pass for nothing');
    for (const checkout of [w.wt, w.repo]) {
      for (const [path, text] of Object.entries(w.tracked)) {
        assert.equal(readFileSync(join(checkout, path), 'utf8'), text, `${path} in ${checkout === w.wt ? 'the worktree' : 'the main checkout'}`);
      }
      assert.equal(git(checkout, ['diff', '--stat']), '', 'no tracked file is modified');
      assert.equal(git(checkout, ['diff', '--cached', '--stat']), '', 'nothing is staged');
    }
    // The three files the plan names, by their own text.
    assert.match(readFileSync(join(w.wt, '.claude', 'settings.json'), 'utf8'), /tools\/team-hook\.mjs/);
    assert.match(readFileSync(join(w.wt, 'CLAUDE.md'), 'utf8'), /^# Team rules/);
    assert.match(readFileSync(join(w.wt, '.gitattributes'), 'utf8'), /^\* text=auto/);
  });

  it('4: skips a target that has the same name, with a WARN that names the file, and overwrites nothing', () => {
    const teamVersion = 'The team has its own ask-can-close.\n';
    const w = makeLaunchWorld({ extra: { '.claude/commands/ask-can-close.md': teamVersion } });
    const r = launchConfirmed(w);
    assert.equal(readFileSync(provisionedMarker(w), 'utf8'), teamVersion, 'the team file is untouched');
    absent(existsSync(join(w.wt, '.claude', 'commands', 'plan-run.md')), 'the other commands are not provisioned');
    const warned = said(r).split('\n').filter((line) => /warn/i.test(line) && line.includes('ask-can-close.md'));
    absent(warned.length > 0, `no WARN names the skipped file: ${said(r)}`);
    assert.equal(w.status(w.wt), '', 'the skipped file is still the tracked one: nothing shows');
  });

  it('4: leaves an existing .claude/settings.local.json as it is, with a WARN that names it', () => {
    const w = makeLaunchWorld({ gitignore: '.claude/settings.local.json\n' });
    const own = '{ "permissions": { "allow": ["Read"] } }\n';
    writeFileSync(join(w.wt, '.claude', 'settings.local.json'), own);
    assert.equal(w.status(w.wt), '', 'fixture: the team ignores that file');
    const r = launchConfirmed(w);
    assert.equal(readFileSync(join(w.wt, '.claude', 'settings.local.json'), 'utf8'), own, 'the existing file is untouched');
    absent(existsSync(provisionedMarker(w)), 'the rest is not provisioned');
    const warned = said(r).split('\n').filter((line) => /warn/i.test(line) && line.includes('settings.local.json'));
    absent(warned.length > 0, `no WARN names the existing settings file: ${said(r)}`);
  });
});

describe('third-party repository: what git sees after provisioning', () => {
  it('5: leaves git status empty in the worktree and in the main checkout, every provisioned file excluded through the common info/exclude', () => {
    const w = makeLaunchWorld();
    launchConfirmed(w);
    absent(existsSync(provisionedMarker(w)), 'nothing was provisioned: the judge would pass for nothing');
    assert.equal(w.status(w.wt), '', 'the worktree shows nothing');
    assert.equal(w.status(w.repo), '', 'the main checkout shows nothing');
    const files = localFiles(w);
    absent(files.length > 0, 'git knows no local file in the worktree');
    const verdicts = git(w.wt, ['check-ignore', '-v', '--', ...files]).split('\n').filter(Boolean);
    assert.equal(verdicts.length, files.length, 'every local file is ignored');
    for (const verdict of verdicts) {
      const source = verdict.split('\t')[0].split(':')[0];
      assert.equal(source, w.exclude(), `${verdict.split('\t')[1]} is excluded by the common info/exclude, not by a tracked or global rule`);
    }
  });

  it('6: writes no absolute path of the tool or of the workstation in a tracked file; the hook commands use the project directory variable', () => {
    const w = makeLaunchWorld();
    launchConfirmed(w);
    const settingsFile = join(w.wt, '.claude', 'settings.local.json');
    absent(existsSync(settingsFile), 'no hook wiring was provisioned: the judge would pass for nothing');
    const forbidden = [TOOL, w.root, homedir()];
    const workstationPath = /\/(?:home|Users)\/[A-Za-z0-9_.-]+/;
    for (const checkout of [w.wt, w.repo]) {
      for (const path of git(checkout, ['ls-files']).split('\n').filter(Boolean)) {
        const text = readFileSync(join(checkout, path), 'utf8');
        for (const fragment of forbidden) assert.equal(text.includes(fragment), false, `${path} holds the path ${fragment}`);
        assert.equal(workstationPath.test(text), false, `${path} holds a path of a workstation`);
      }
    }
    const commands = hookCommands(readFileSync(settingsFile, 'utf8'));
    absent(commands.length > 0, 'the hook wiring has no command');
    for (const command of commands) {
      assert.ok(command.includes('${CLAUDE_PROJECT_DIR}'), `the hook command resolves through the project directory: ${command}`);
      for (const fragment of forbidden) assert.equal(command.includes(fragment), false, `the hook command holds the path ${fragment}`);
      const script = /\.claude\/hooks\/[\w.-]+\.mjs/.exec(command);
      absent(script !== null && existsSync(join(w.wt, script[0])), `the script of the hook command is not in the worktree: ${command}`);
    }
  });

  it('7: a second launch on the same worktree changes nothing, and adds no exclusion line twice', () => {
    const w = makeLaunchWorld();
    launchConfirmed(w);
    absent(existsSync(provisionedMarker(w)), 'nothing was provisioned: the judge would pass for nothing');
    const lines = exclusionLines(w.excludeText());
    absent(lines.length > 0, 'no exclusion line was added');
    const before = { picture: pictureOf(w.wt), exclude: w.excludeText(), status: w.status(w.wt) };

    arrangeHarness(w, { name: 'PLAN-U', ref: '5678abcd', sessionId: SID_U });
    launchConfirmed(w, { name: 'PLAN-U' });
    assert.deepEqual(pictureOf(w.wt), before.picture, 'the worktree is as the first launch left it');
    assert.equal(w.excludeText(), before.exclude, 'the exclusion file is as the first launch left it');
    assert.equal(w.status(w.wt), before.status);
    const again = exclusionLines(w.excludeText());
    assert.equal(new Set(again).size, again.length, 'no exclusion line appears twice');
  });
});

describe('third-party repository: what is refused is named', () => {
  /** A refused launch: exit 1, nothing launched, nothing recorded, and the text names `output`. */
  function expectRefusal(w, r, output) {
    absent(r.code !== 0, `the launch went through: ${said(r)}`);
    assert.equal(r.out, '', 'nothing on stdout');
    assert.ok(said(r).includes(output), `the refusal names ${output}: ${said(r)}`);
    assert.deepEqual(w.harnessCalls().filter((call) => call['argv'][0] === '--bg'), [], 'nothing was launched');
    assert.deepEqual(w.journalLines().filter((line) => line['event'] === 'launched'), [], 'no session was recorded');
  }

  it('8: refuses a target that is a symlink to a file, names it, and writes nothing through it', () => {
    const w = makeLaunchWorld();
    const victim = join(w.root, 'victim.txt');
    writeFileSync(victim, 'victim\n');
    mkdirSync(join(w.wt, '.claude', 'commands'), { recursive: true });
    symlinkSync(victim, join(w.wt, '.claude', 'commands', 'ask-can-close.md'));
    const r = w.run(launchArgs(w, { confirm: true }));
    expectRefusal(w, r, 'ask-can-close.md');
    assert.equal(readFileSync(victim, 'utf8'), 'victim\n', 'the file behind the link is untouched');
  });

  it('8: refuses a target that is a dangling symlink, names it, and creates nothing behind it', () => {
    const w = makeLaunchWorld();
    const beyond = join(w.root, 'not-yet.txt');
    mkdirSync(join(w.wt, '.claude', 'hooks'), { recursive: true });
    symlinkSync(beyond, join(w.wt, '.claude', 'hooks', 'report-detect.mjs'));
    const r = w.run(launchArgs(w, { confirm: true }));
    expectRefusal(w, r, 'report-detect.mjs');
    assert.equal(existsSync(beyond), false, 'nothing was created behind the link');
  });

  it('8: refuses a target that resolves outside the worktree, names it, and writes nothing there; the main worktree is never written', () => {
    const w = makeLaunchWorld();
    const outside = join(w.root, 'outside-agents');
    mkdirSync(outside);
    symlinkSync(outside, join(w.wt, '.claude', 'agents'));
    const r = w.run(launchArgs(w, { confirm: true }));
    expectRefusal(w, r, '.claude/agents');
    assert.deepEqual(readdirSync(outside), [], 'nothing was written outside the worktree');

    // The main worktree is refused whatever the mechanism: nothing is written there.
    const mainBefore = { picture: pictureOf(w.repo), exclude: w.excludeText() };
    const refused = w.run(['launch', '--name', 'PLAN-M', '--plan', 'docs/plans/plan-t.agent.md', '--worktree', w.repo, '--tier', 'fast', '--prompt-file', w.promptFile(), '--confirm']);
    assert.notEqual(refused.code, 0, said(refused));
    assert.deepEqual(pictureOf(w.repo), mainBefore.picture, 'the main checkout is as it was');
    assert.equal(w.excludeText(), mainBefore.exclude, 'the exclusion file is as it was');
  });
});
