// kit.mjs: shared helpers of the messaging judges (thread, session numbers, report/reply/write/deliver, questions, monitor).
//
// Nothing here is a judge. The judges load the modules under test with a DYNAMIC import inside each test, through
// `loadModule`: a module or an export that does not exist yet fails that one test with a message that starts with `ABSENT`,
// so that "the function is missing" can be told apart from "the judge is wrong". The same goes for a script (`runScript`)
// and for a verb of `sessions.mjs` (`runVerb`).
//
// Test seams that the judges rely on (all of them read by the code under test, none of them carries a value of the machine):
//   MAGCC_STATE_DIR                         root of the state (thread, questions, monitor, forge-watch, session numbers)
//   MAGCC_SESSIONS_DIR                      folder of the registry (journal.jsonl and the hook entries only)
//   MAGCC_SESSIONS_HARNESS_BIN, MAGCC_SESSIONS_SETTINGS, MAGCC_SESSIONS_TEST   existing seams of `sessions.mjs`
//   MAGCC_SESSIONS_TEST_ADAPTERS            NEW: path of a module whose default export maps a harness id to an adapter; honoured
//                                           only with MAGCC_SESSIONS_TEST=1; it shadows the adapter table of the tool
//   MAGCC_SESSIONS_TEST_NUMBER_LOCK_WAIT_MS NEW: bounded wait of the session-number lock, in milliseconds
//   MAGCC_THREAD_TEST_ROTATE_BYTES          NEW: rotation threshold of the thread file
//   MAGCC_THREAD_TEST_LOCK_WAIT_MS          NEW: bounded wait of the thread append lock, in milliseconds
//   MAGCC_THREAD_TEST_POLL_MS               NEW: polling step of `thread wait`, in milliseconds
//   MAGCC_MONITOR_TEST_NOW                  NEW: ISO instant that the monitor uses as its clock
//   MAGCC_MONITOR_TEST_DELIVER              NEW: program that the monitor runs instead of `sessions.mjs deliver --id <id> --json`
//   MAGCC_MONITOR_TEST_POLL_MS              existing seam of the monitor

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Replay: MAGCC_JUDGE_ROOT=<folder> judges another implementation (a throw-away reference, for instance); it must hold the same scripts/ layout.
export const ROOT = realpathSync(process.env.MAGCC_JUDGE_ROOT ?? fileURLToPath(new URL('../../../', import.meta.url)));
export const FIXTURES = fileURLToPath(new URL('./', import.meta.url));

export const SID = {
  orch: '0f0f0f0f-0000-4000-8000-0000000000b2',
  oldOrch: '0e0e0e0e-0000-4000-8000-0000000000b1',
  s1: 'a1a1a1a1-0000-4000-8000-0000000000a1',
  s2: 'b2b2b2b2-0000-4000-8000-0000000000b3',
  s3: 'c3c3c3c3-0000-4000-8000-0000000000c4',
  s4: 'd4d4d4d4-0000-4000-8000-0000000000d5',
  s5: 'e5e5e5e5-0000-4000-8000-0000000000e6',
  stranger: '99999999-0000-4000-8000-000000000099',
};

// ---------------------------------------------------------------------------------------------
// Absence is told apart from a wrong judge.

export async function loadModule(relative) {
  const file = join(ROOT, relative);
  if (!existsSync(file)) throw new Error(`ABSENT module ${relative}`);
  return import(file);
}

export async function loadExports(relative, names) {
  const mod = await loadModule(relative);
  for (const name of names) if (!(name in mod)) throw new Error(`ABSENT export ${name} of ${relative}`);
  return mod;
}

export function scratch(t, label = 'msg') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `magcc-${label}-`)));
  const ctx = {
    root,
    state: join(root, 'state'),
    registry: join(root, 'registry'),
    home: join(root, 'home'),
    bin: join(root, 'bin'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
  for (const folder of [ctx.state, ctx.registry, ctx.home, ctx.bin]) mkdirSync(folder, { recursive: true });
  t.after(ctx.cleanup);
  return ctx;
}

// ---------------------------------------------------------------------------------------------
// Running the scripts under test.

export function environment(ctx, extra = {}) {
  const full = { ...process.env };
  for (const key of Object.keys(full)) if ((key.startsWith('MAGCC_') && !key.startsWith('MAGCC_JUDGE_')) || key.startsWith('XDG_') || key.startsWith('CLAUDE_CODE_')) delete full[key];
  Object.assign(full, {
    HOME: ctx.home, USERPROFILE: ctx.home, MAGCC_STATE_DIR: ctx.state, MAGCC_SESSIONS_DIR: ctx.registry,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', MAGCC_THREAD_TEST_POLL_MS: '20',
    ...extra,
  });
  for (const [key, value] of Object.entries(full)) if (value === undefined) delete full[key];
  return full;
}

function scriptFile(script) {
  const file = join(ROOT, script);
  if (!existsSync(file)) throw new Error(`ABSENT script ${script}`);
  return file;
}

export function runScript(ctx, script, args, { env = {}, cwd = ctx.root, input, timeout = 60_000 } = {}) {
  const r = spawnSync(process.execPath, [scriptFile(script), ...args], { encoding: 'utf8', env: environment(ctx, env), cwd, input, timeout });
  return { code: r.status, out: r.stdout, err: r.stderr, error: r.error };
}

/** Same, asynchronously: `{ child, done }`, `done` resolves to `{ code, out, err }`. */
export function spawnScript(ctx, script, args, { env = {}, cwd = ctx.root } = {}) {
  const child = spawn(process.execPath, [scriptFile(script), ...args], { env: environment(ctx, env), cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const done = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, out, err })));
  return { child, done };
}

export const runThread = (ctx, args, options) => runScript(ctx, 'scripts/thread.mjs', args, options);

/** A verb of `sessions.mjs`: a verb that is not there yet is reported as ABSENT, not as a wrong judge. */
export function runVerb(ctx, args, options = {}) {
  const r = runScript(ctx, 'scripts/sessions.mjs', args, options);
  if (r.code === 2 && /unknown command/i.test(r.err)) throw new Error(`ABSENT verb ${args[0]} of scripts/sessions.mjs`);
  return r;
}

// ---------------------------------------------------------------------------------------------
// Time, journal, thread.

export const at = (minutesAgo = 0) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
export const jline = (event, extra = {}) => ({ schema: 1, ts: at(120), event, ...extra });
export const orchestratorLine = (extra = {}) => jline('orchestrator', { name: 'ORCH-MAIN', ref: SID.orch.slice(0, 8), sessionId: SID.orch, pid: 4242, ...extra });
export const launchedLine = (name, sessionId, number, extra = {}) => jline('launched', {
  name, ref: sessionId.slice(0, 8), sessionId, ...(number === null ? {} : { sessionNumber: number }), worktree: `/nonexistent/wt-${name}`, state: 'working', ...extra,
});
export const closedLine = (name, sessionId) => jline('closed', { name, ref: sessionId.slice(0, 8), sessionId, ts: at(30) });

export const journalFile = (ctx) => join(ctx.registry, 'journal.jsonl');
export function writeJournal(ctx, lines) {
  mkdirSync(ctx.registry, { recursive: true });
  writeFileSync(journalFile(ctx), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}
export const readJsonLines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
export const readJournal = (ctx) => readJsonLines(journalFile(ctx));

/** The standard cast: the orchestrator, S1 and S2 (Claude), S3 (OpenCode), S4 (Claude, closed). */
export function castJournal(ctx, extra = []) {
  writeJournal(ctx, [
    orchestratorLine(),
    launchedLine('ONE', SID.s1, 1, { worktree: ctx.root }),
    launchedLine('TWO', SID.s2, 2),
    launchedLine('THREE', SID.s3, 3, { harness: 'opencode' }),
    launchedLine('FOUR', SID.s4, 4),
    closedLine('FOUR', SID.s4),
    ...extra,
  ]);
}

export const threadDir = (ctx) => join(ctx.state, 'thread');
export const threadFile = (ctx) => join(threadDir(ctx), 'thread.jsonl');
export const readThreadLines = (ctx) => readJsonLines(threadFile(ctx));

let counter = 0;
export const nextId = () => `f-${(0x1000 + (counter += 1)).toString(16).padStart(16, '0')}`;
/** A whole thread line, every key present. */
export const threadRecord = (extra = {}) => ({
  schema: 1, id: nextId(), ts: at(10), from: 'S1', session_id: SID.s1, harness: 'claude', writer: 'model', kind: 'MESSAGE', to: ['S2'],
  mr: null, sha: null, ci: null, child: null, proposal: null, relation: null, body: 'hello', ...extra,
});
export function writeThreadFile(ctx, records) {
  mkdirSync(threadDir(ctx), { recursive: true, mode: 0o700 });
  writeFileSync(threadFile(ctx), records.map((record) => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600 });
}

export function writePresence(ctx, address, sessionId, pid = process.pid) {
  const dir = join(threadDir(ctx), 'presence');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${address}.json`), JSON.stringify({ schema: 1, address, session_id: sessionId, pid, since: at(1) }), { mode: 0o600 });
}

/** A pid that is certainly dead: the pid of a child that already ended. */
export function deadPid() {
  const r = spawnSync(process.execPath, ['-e', "process.stdout.write(String(process['pid']))"], { encoding: 'utf8' });
  return Number(r.stdout);
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(predicate, { timeoutMs = 10_000, stepMs = 20 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

// ---------------------------------------------------------------------------------------------
// Git, fake binaries.

/** The identity of the test commits, assembled so that no e-mail literal appears in the source. */
const TEST_IDENTITY = ['t', 'example.invalid'].join('@');

export function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: TEST_IDENTITY,
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: TEST_IDENTITY,
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A real repository with a LINKED worktree `wt-<name>` on its own branch; `origin` is only a URL (nothing is ever fetched). */
export function makeWorktree(ctx, name, { remote = 'https://git.example.com/team/tool.git' } = {}) {
  const repo = join(ctx.root, `repo-${name}`);
  const wt = join(ctx.root, `wt-${name}`);
  mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
  git(ctx.root, ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'docs', 'plans', 'plan-t.agent.md'), '---\nstatus: in-progress\ncreated: 2026-12-01\n---\n# Plan T\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'plan']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['worktree', 'add', '-q', '--no-track', '-b', `feat/${name}`, wt, 'main']);
  return { repo: realpathSync(repo), wt: realpathSync(wt) };
}

export function writeProgram(file, body) {
  writeFileSync(file, `#!${process.execPath}\n${body}\n`);
  chmodSync(file, 0o755);
}

/** The fake harness binary of `launch`: `agents` answers `[]` (or agents.json), `--bg` answers a short id. */
export function installFakeHarness(ctx) {
  const dir = join(ctx.root, 'harness');
  mkdirSync(dir, { recursive: true });
  writeProgram(join(dir, 'claude'), `
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
if (argv[0] === 'agents') { try { process.stdout.write(fs.readFileSync(path.join(__dirname, 'agents.json'), 'utf8')); } catch { process.stdout.write('[]'); } process.exit(0); }
if (argv[0] === '--bg') { process.stdout.write('backgrounded \\u00b7 1234abcd\\n'); process.exit(0); }
process.exit(1);
`);
  writeFileSync(join(ctx.root, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }));
  return {
    dir,
    env: { MAGCC_SESSIONS_HARNESS_BIN: join(dir, 'claude'), MAGCC_SESSIONS_SETTINGS: join(ctx.root, 'settings.json'), MAGCC_SESSIONS_TEST: '1' },
    setAgents: (list) => writeFileSync(join(dir, 'agents.json'), JSON.stringify(list)),
  };
}

/** Everything `launch --confirm` needs, from a case made by `makeWorktree`. */
export function launchArgs(wt, name, extra = []) {
  const promptFile = join(wt, '..', `prompt-${name}.txt`);
  writeFileSync(promptFile, 'Run the plan.\n');
  return ['launch', '--name', name, '--plan', 'docs/plans/plan-t.agent.md', '--worktree', wt, '--tier', 'fast', '--prompt-file', promptFile, '--confirm', '--json', ...extra];
}

/** A one-line message file. */
export function textFile(ctx, name, text) {
  const file = join(ctx.root, name);
  writeFileSync(file, text);
  return file;
}

/** Pieces of values that look like secrets are assembled at run time: no file of the judges holds a literal that looks like one. */
export const SECRET = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('_');
export const MAIL = ['ops', 'example.com'].join('@');
export const HOME_PATH = `/${['home', 'tester'].join('/')}/work/notes.txt`;

// ---------------------------------------------------------------------------------------------
// Fake OpenCode adapter (see adapters.mjs) and the turns it starts.

/** `which`: 'with-turn', 'without-turn' or 'broken-turn'. */
export const adapterEnv = (ctx, which = 'with-turn', extra = {}) => ({
  MAGCC_SESSIONS_TEST: '1', MAGCC_SESSIONS_TEST_ADAPTERS: join(FIXTURES, `adapter-${which}.mjs`), FAKE_TURN_LOG: join(ctx.root, 'turns.jsonl'), ...extra,
});
export const turns = (ctx) => readJsonLines(join(ctx.root, 'turns.jsonl'));
export const readDeliveries = (ctx) => readJsonLines(join(threadDir(ctx), 'deliveries.jsonl'));

/** The state of the machine that a refusal must leave as it was: the journal and the thread, as text. */
export const snapshotOf = (ctx) => ({
  journal: existsSync(journalFile(ctx)) ? readFileSync(journalFile(ctx), 'utf8') : null,
  thread: existsSync(threadFile(ctx)) ? readFileSync(threadFile(ctx), 'utf8') : null,
  deliveries: existsSync(join(threadDir(ctx), 'deliveries.jsonl')) ? readFileSync(join(threadDir(ctx), 'deliveries.jsonl'), 'utf8') : null,
  turns: existsSync(join(ctx.root, 'turns.jsonl')) ? readFileSync(join(ctx.root, 'turns.jsonl'), 'utf8') : null,
});
export const subscriptionsOf = (ctx) => readJsonLines(join(ctx.state, 'forge-watch', 'subscriptions.jsonl'));
