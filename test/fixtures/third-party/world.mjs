// Shared support of the third-party repository tests (test/third-party-*.test.mjs). It holds no test itself.
//
// A "world" is a throw-away copy of what a user has: a third-party repository (base branch `trunk`, a local bare
// remote, a linked worktree on its own pushed branch), the registry and state folders, a home folder, and a fake
// harness binary that stands in for the real one. Nothing real is ever run, and no value of the workstation is read:
// the registry (MAGCC_SESSIONS_DIR), the state (MAGCC_STATE_DIR), the configuration root (XDG_CONFIG_HOME) and the
// home folder are all inside one temporary folder per world.
//
// The tool under test is the one two folders above its script: MAGCC_JUDGE_SESSIONS_SCRIPT replays the judges on
// another implementation of the command, as the other test files of the tool do.
//
// The third-party repository carries the files of a team: a CLAUDE.md, a .gitattributes, a tracked
// .claude/settings.json that has its own hooks, and a team command. The static contents live next to this file
// (team.*): the tests state byte for byte what must survive.

import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCRIPT = process.env['MAGCC_JUDGE_SESSIONS_SCRIPT'] ?? fileURLToPath(new URL('../../../scripts/sessions.mjs', import.meta.url));
export const TOOL = realpathSync(dirname(dirname(SCRIPT)));

const HERE = fileURLToPath(new URL('./', import.meta.url));
export const teamFile = (name) => readFileSync(join(HERE, name), 'utf8');

export const BASE = 'trunk';
export const BRANCH = 'feat/t';
export const PLAN_REL = 'docs/plans/plan-t.agent.md';
export const SID_O = '0f0f0f0f-0000-4000-8000-0000000000b2';
export const SID_T = '1234abcd-0000-4000-8000-000000000002';
export const SID_U = '5678abcd-0000-4000-8000-000000000003';
export const LAUNCH_TS = '2026-06-01T00:00:00.000Z';
export const VERDICT_TS = '2026-06-02T00:00:00.000Z';
const BASE_DATE = '2026-01-01T00:00:00Z';

/** What the team of the third-party repository tracks before any launch. Paths are relative to the repository root. */
export const TEAM_FILES = {
  'CLAUDE.md': teamFile('team.CLAUDE.md'),
  '.gitattributes': teamFile('team.gitattributes'),
  '.claude/settings.json': teamFile('team.settings.json'),
  '.claude/commands/team-command.md': teamFile('team-command.md'),
  'src/app.txt': 'application code\n',
};

const roots = [];
let counter = 0;

/** Removes every world built so far (call it from `after`). */
export function disposeWorlds() {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** A fake program written in node: it logs its argv, then answers from files that sit next to it. */
function writeFake(file, body) {
  writeFileSync(file, `#!${process.execPath}\n${body}\n`);
  chmodSync(file, 0o755);
}

const FAKE_HARNESS = `
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const argv = process.argv.slice(2);
const read = (file) => { try { return fs.readFileSync(path.join(dir, file), 'utf8'); } catch { return null; } };
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify({ argv, cwd: process.cwd() }) + '\\n');
if (argv[0] === 'agents') {
  const after = fs.existsSync(path.join(dir, 'launched')) ? read('agents-after.json') : null;
  process.stdout.write(after ?? read('agents.json') ?? '[]');
  process.exit(0);
}
if (argv[0] === '--bg') {
  fs.writeFileSync(path.join(dir, 'launched'), '');
  process.stdout.write(read('launch-output') ?? 'backgrounded \\u00b7 1234abcd\\n');
  process.exit(0);
}
if (argv[0] === 'stop') process.exit(0);
process.exit(1);
`;

export function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'tester', GIT_AUTHOR_EMAIL: 'tester', GIT_COMMITTER_NAME: 'tester', GIT_COMMITTER_EMAIL: 'tester',
      GIT_AUTHOR_DATE: BASE_DATE, GIT_COMMITTER_DATE: BASE_DATE,
    },
  });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Every file and symlink under `root`, as sorted relative paths, leaving out the `.git` entry of a worktree. */
export function listTree(root) {
  const found = [];
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      if (full === join(root, '.git')) continue;
      if (entry.isDirectory()) walk(full);
      else found.push(relative(root, full));
    }
  };
  walk(root);
  return found.sort();
}

/** A byte-exact picture of a folder: `{ relative path: file bytes as base64, or "-> target" for a symlink }`. */
export function pictureOf(root) {
  const picture = {};
  for (const path of listTree(root)) {
    const full = join(root, path);
    picture[path] = lstatSync(full).isSymbolicLink() ? `-> ${readlinkSafe(full)}` : readFileSync(full).toString('base64');
  }
  return picture;
}
const readlinkSafe = (path) => spawnSync('readlink', [path], { encoding: 'utf8' }).stdout.trim();

/** The entries of `.claude/settings*.json` hooks as the list of their command strings. */
export function hookCommands(settingsText) {
  const settings = JSON.parse(settingsText);
  const commands = [];
  for (const groups of Object.values(settings['hooks'] ?? {})) {
    for (const group of groups) for (const hook of group['hooks'] ?? []) commands.push(hook['command']);
  }
  return commands;
}

/**
 * One world. Options:
 *   planStatus        the status line of the plan committed on the base branch (default `in-progress`)
 *   repositoryConfig  the content of `.orchestrator/repository.json` committed on the base branch, or null (default)
 *   gitignore         the content of a tracked `.gitignore`, or null (default: none)
 *   extra             more tracked files, `{ relative path: text }`
 *   asTool            the repository is itself a copy of the tool (its scripts, commands, agents, hooks, model policy) and
 *                     the commands of the world run that copy: the worktree shares the git common dir of the tool
 */
export function makeWorld({
  planStatus = 'in-progress', repositoryConfig = null, gitignore = null, extra = {}, asTool = false,
} = {}) {
  counter += 1;
  const root = realpathSync(mkdtempSync(join(tmpdir(), `magcc-third-party-${counter}-`)));
  roots.push(root);
  const home = join(root, 'home');
  const registry = join(root, 'registry');
  const state = join(root, 'state');
  const xdg = join(root, 'xdg');
  const harnessDir = join(root, 'harness');
  const settings = join(root, 'reference-settings.json');
  const bare = join(root, 'origin.git');
  const repo = join(root, 'third-party');
  const wt = join(root, 'third-party-wt');
  for (const folder of [home, state, xdg, harnessDir]) mkdirSync(folder, { recursive: true });
  writeFake(join(harnessDir, 'claude'), FAKE_HARNESS);
  writeFileSync(settings, JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }));

  git(root, ['init', '-q', '--bare', '-b', BASE, bare]);
  git(root, ['init', '-q', '-b', BASE, repo]);
  const tracked = { ...TEAM_FILES, [PLAN_REL]: `---\nstatus: ${planStatus}\ncreated: 2026-12-01\n---\n# Plan T\n` };
  if (repositoryConfig !== null) tracked['.orchestrator/repository.json'] = repositoryConfig;
  if (gitignore !== null) tracked['.gitignore'] = gitignore;
  Object.assign(tracked, extra);
  for (const [path, text] of Object.entries(tracked)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  if (asTool) {
    for (const folder of ['scripts', '.claude', 'setup/model-policy.toml']) {
      mkdirSync(dirname(join(repo, folder)), { recursive: true });
      cpSync(join(TOOL, folder), join(repo, folder), { recursive: true });
    }
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'team files']);
  git(repo, ['remote', 'add', 'origin', bare]);
  git(repo, ['push', '-q', 'origin', BASE]);
  git(repo, ['fetch', '-q', 'origin']);
  git(repo, ['worktree', 'add', '-q', '--no-track', '-b', BRANCH, wt, BASE]);
  git(wt, ['push', '-q', 'origin', BRANCH]);

  const world = {
    root, home, registry, state, xdg, harnessDir, bare, repo, wt, tracked,
    script: asTool ? join(repo, 'scripts', 'sessions.mjs') : SCRIPT,
    exclude: () => join(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'info', 'exclude'),
    /** The bytes of the common exclusion file, or null when it does not exist. */
    excludeText() {
      const file = world.exclude();
      return existsSync(file) ? readFileSync(file, 'utf8') : null;
    },
    env(extra = {}) {
      const full = { ...process.env };
      for (const key of Object.keys(full)) if (key.startsWith('MAGCC_') && !key.startsWith('MAGCC_JUDGE_')) delete full[key];
      delete full['CLAUDE_CODE_SESSION_ID'];
      delete full['CLAUDE_PROJECT_DIR'];
      Object.assign(full, {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: xdg,
        MAGCC_STATE_DIR: state,
        MAGCC_SESSIONS_DIR: registry,
        MAGCC_SESSIONS_HARNESS_BIN: join(harnessDir, 'claude'),
        MAGCC_SESSIONS_SETTINGS: settings,
        MAGCC_SESSIONS_TEST: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        ...extra,
      });
      return full;
    },
    run(args, { env = {} } = {}) {
      const r = spawnSync(process.execPath, [world.script, ...args], { encoding: 'utf8', env: world.env(env), cwd: root, timeout: 120000 });
      return { code: r.status, out: r.stdout, err: r.stderr };
    },
    harnessCalls() {
      const file = join(harnessDir, 'calls.log');
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
    },
    journalLines() {
      const file = join(registry, 'journal.jsonl');
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
    },
    writeJournal(lines) {
      mkdirSync(registry, { recursive: true });
      writeFileSync(join(registry, 'journal.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    },
    /** The paths git lists for the worktree `cwd`, empty when nothing is modified, new or unknown. */
    status: (cwd) => git(cwd, ['status', '--porcelain', '--untracked-files=all']),
    promptFile() {
      const file = join(root, 'prompt.txt');
      writeFileSync(file, 'Run the plan step by step.\n');
      return file;
    },
  };

  // The invariants of the fixture itself: a failure here is a bug of the test, never "absent".
  if (git(wt, ['status', '--porcelain']) !== '') throw new Error('fixture: the worktree is not clean');
  if (git(repo, ['branch', '--show-current']) !== BASE) throw new Error('fixture: the main checkout is not on the base branch');
  if (git(wt, ['branch', '--show-current']) !== BRANCH) throw new Error('fixture: the worktree is not on its branch');
  if (git(repo, ['config', '--get', 'remote.origin.url']) !== bare) throw new Error('fixture: the remote is not the local bare repository');
  return world;
}

/** The orchestrator and the session `name` of the fake harness: the list before the launch, and the list after it. */
export function arrangeHarness(w, { name = 'PLAN-T', ref = '1234abcd', sessionId = SID_T } = {}) {
  const orchestrator = { pid: 41002, cwd: w.repo, kind: 'interactive', startedAt: 1796925264950, sessionId: SID_O, name: 'ORCH-MAIN', status: 'busy' };
  writeFileSync(join(w.harnessDir, 'agents.json'), JSON.stringify([orchestrator]));
  writeFileSync(join(w.harnessDir, 'agents-after.json'), JSON.stringify([
    orchestrator,
    { id: ref, pid: 100002, cwd: w.wt, kind: 'background', startedAt: 2, sessionId, name, status: 'busy', state: 'working' },
  ]));
  writeFileSync(join(w.harnessDir, 'launch-output'), `backgrounded \u00b7 ${ref}\n`);
  rmSync(join(w.harnessDir, 'launched'), { force: true });
}

/** Sets the address of the orchestrator once (the launch refuses without it). */
export function setOrchestrator(w) {
  arrangeHarness(w);
  const r = w.run(['orchestrator', '--set', '--name', 'ORCH-MAIN']);
  if (r.code !== 0) throw new Error(`fixture: orchestrator --set failed: ${r.err}`);
}

/** `launch` of the plan of the world in its linked worktree. */
export function launchArgs(w, { name = 'PLAN-T', confirm = false } = {}) {
  return ['launch', '--name', name, '--plan', PLAN_REL, '--worktree', w.wt, '--tier', 'fast', '--prompt-file', w.promptFile(), ...(confirm ? ['--confirm'] : [])];
}

/** A world with the orchestrator address set and the fake harness ready to launch PLAN-T. */
export function makeLaunchWorld(options = {}) {
  const w = makeWorld(options);
  setOrchestrator(w);
  return w;
}

/** The text of the output of a command, both streams (the place of a message is not what the judges fix). */
export const said = (r) => `${r.out}${r.err}`;
