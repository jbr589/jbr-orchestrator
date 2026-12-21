// kit.mjs: shared helpers of the lifecycle judges (test/lifecycle.test.mjs) and of the monitor closure judges
// (test/monitor-close.test.mjs).
//
// Nothing here is a judge. Same rule as the messaging kit it builds on: a module, an export, a verb or an option that does not
// exist yet fails the one test that needs it with a message that starts with `ABSENT`, so that "the feature is missing" can be told
// apart from "the judge is wrong" (a refusal of a guard is never mistaken for a missing verb).
//
// Test seams that the judges rely on (all of them read by the code under test, none of them carries a value of the machine):
//   MAGCC_STATE_DIR                existing: root of the state (proposals, forge-watch, monitor)
//   MAGCC_SESSIONS_DIR             existing: folder of the registry (journal.jsonl and the hook entries)
//   MAGCC_SESSIONS_HARNESS_BIN, MAGCC_SESSIONS_SETTINGS, MAGCC_SESSIONS_TEST   existing seams of `sessions.mjs`
//   MAGCC_MONITOR_TEST_CLOSE       NEW: program that the monitor runs instead of `sessions.mjs`, as
//                                  `<program> close <name> --session-id <id> --work-pushed --json` (the closure on a `pushed` verdict)
//   MAGCC_MONITOR_TEST_NOW         existing: the clock of the messages sources

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  SID, git, jline, launchedLine, orchestratorLine, readJsonLines, readJournal, runScript, scratch, writeJournal, writeProgram,
} from '../messaging/kit.mjs';

export {
  SID, git, jline, launchedLine, orchestratorLine, readJsonLines, readJournal, runScript, scratch, writeJournal, writeProgram,
};
export { loadExports, journalFile, environment, textFile, at, makeWorktree } from '../messaging/kit.mjs';

export const PLAN_REL = 'docs/plans/plan-t.agent.md';
/** Dates of the cases: the launch, a verdict that is fresh (after every commit), a verdict that is stale (before the first commit). */
export const LAUNCH_TS = '2026-06-01T00:00:00.000Z';
export const FRESH_TS = '2026-06-02T00:00:00.000Z';
export const STALE_TS = '2025-12-31T00:00:00.000Z';
export const BASE_DATE = '2026-01-01T00:00:00Z';

// ---------------------------------------------------------------------------------------------
// Running `sessions.mjs`: absence is told apart from a refusal.

/** Runs the command; an unknown verb or an unknown option is reported as ABSENT, never as a wrong judge. */
export function runSessions(ctx, args, options = {}) {
  const r = runScript(ctx, 'scripts/sessions.mjs', args, options);
  if (r.code === 2) {
    if (/unknown command/i.test(r.err)) throw new Error(`ABSENT verb ${args[0]} of scripts/sessions.mjs`);
    const option = /Unknown option '(--?[A-Za-z-]+)'/i.exec(r.err);
    if (option) throw new Error(`ABSENT option ${option[1]} of ${args[0]} in scripts/sessions.mjs`);
  }
  return r;
}

/** The text after `Refused (<code>): ` of a refusal, `null` when the run was not a refusal. */
export const refusalCode = (r) => (r.code === 1 ? /^Refused \(([a-z0-9-]+)\): /m.exec(r.err)?.[1] ?? null : null);

// ---------------------------------------------------------------------------------------------
// The fake harness: it logs its argv, then answers from files that sit next to it.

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
  process.stdout.write('backgrounded \\u00b7 1234abcd\\n');
  process.exit(0);
}
if (argv[0] === 'stop') process.exit(0);
process.exit(1);
`;

/** Installs the fake harness; returns its folder, the environment that points the tool at it, and the helpers to drive it. */
export function installHarness(ctx) {
  const dir = join(ctx.root, 'harness');
  mkdirSync(dir, { recursive: true });
  writeProgram(join(dir, 'claude'), FAKE_HARNESS);
  writeFileSync(join(ctx.root, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }));
  const calls = () => {
    const file = join(dir, 'calls.log');
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  };
  return {
    dir,
    env: { MAGCC_SESSIONS_HARNESS_BIN: join(dir, 'claude'), MAGCC_SESSIONS_SETTINGS: join(ctx.root, 'settings.json'), MAGCC_SESSIONS_TEST: '1' },
    setAgents: (list) => writeFileSync(join(dir, 'agents.json'), JSON.stringify(list)),
    setAgentsAfter: (list) => writeFileSync(join(dir, 'agents-after.json'), JSON.stringify(list)),
    calls,
    callsTo: (verb) => calls().filter((call) => call.argv[0] === verb),
  };
}

// ---------------------------------------------------------------------------------------------
// A session in a real repository whose remote is a local bare repository.

const planText = (status) => `---\nstatus: ${status}\ncreated: 2026-12-01\n---\n# Plan T\n`;

/**
 * A real repository with a local bare remote and a linked worktree on its own pushed branch `feat/<slug>`; the plan of the session
 * has the status `planStatus` on origin/main. Appends the `launched` (and, with `verdict`, the `verdict`) lines to the journal of the
 * scratch space and adds the session to the agents list of the fake harness.
 *   name, sid          the session
 *   verdict            'closable' | 'remaining' | 'pushed' | null     verdictTs   when it was recorded
 *   agentState         the state that the harness reports (default `done`: the session is not acting)
 *   launcher           the `launcherSessionId` of the launched line
 */
export function addSession(ctx, harness, { name, sid, slug = name.toLowerCase(), planStatus = 'done', verdict = null, verdictTs = FRESH_TS, agentState = 'done', launcher } = {}) {
  const root = join(ctx.root, `case-${slug}`);
  const bare = join(root, 'origin.git');
  const repo = join(root, 'repo');
  const wt = join(root, `wt-${slug}`);
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q', '--bare', '-b', 'main', bare]);
  git(root, ['init', '-q', '-b', 'main', repo]);
  mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
  writeFileSync(join(repo, PLAN_REL), planText(planStatus));
  git(repo, ['add', '-A']);
  datedGit(repo, ['commit', '-q', '-m', 'plan'], BASE_DATE);
  git(repo, ['remote', 'add', 'origin', bare]);
  git(repo, ['push', '-q', 'origin', 'main']);
  git(repo, ['fetch', '-q', 'origin']);
  git(repo, ['worktree', 'add', '-q', '--no-track', '-b', `feat/${slug}`, wt, 'main']);
  git(wt, ['push', '-q', 'origin', `feat/${slug}`]);
  const lines = [launchedLine(name, sid, null, {
    ts: LAUNCH_TS, pid: 41001, plan: join(wt, PLAN_REL), repo, worktree: wt, state: 'working', ...(launcher ? { launcherSessionId: launcher } : {}),
  })];
  if (verdict) lines.push(jline('verdict', { ts: verdictTs, name, ref: sid.slice(0, 8), sessionId: sid, verdict }));
  const existing = existsSync(join(ctx.registry, 'journal.jsonl')) ? readJournal(ctx) : [];
  writeJournal(ctx, [...existing, ...lines]);
  const previous = existsSync(join(harness.dir, 'agents.json')) ? JSON.parse(readFileSync(join(harness.dir, 'agents.json'), 'utf8')) : [];
  harness.setAgents([...previous, {
    id: sid.slice(0, 8), cwd: wt, kind: 'background', startedAt: 1, sessionId: sid, name, state: agentState, ...(agentState === 'working' ? { pid: 41001 } : {}),
  }]);
  return { name, sid, root, bare, repo, wt, branch: `feat/${slug}` };
}

/** Runs git with the date of the commit fixed: the cases compare the dates of the commits with those of the verdicts. */
export function datedGit(cwd, args, date) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** Stages and commits a file in a worktree; the commit is dated 2026-01-02 (before every fresh verdict of the cases). */
export function commitFile(cwd, file, text = 'x') {
  writeFileSync(join(cwd, file), text);
  git(cwd, ['add', file]);
  datedGit(cwd, ['commit', '-q', '-m', `add ${file}`], '2026-01-02T00:00:00Z');
}

export const journalOf = (ctx) => (existsSync(join(ctx.registry, 'journal.jsonl')) ? readFileSync(join(ctx.registry, 'journal.jsonl'), 'utf8') : null);
export const eventsOf = (ctx, event) => (existsSync(join(ctx.registry, 'journal.jsonl')) ? readJournal(ctx) : []).filter((line) => line.event === event);
export const worktreeStillLinked = (c) => git(c.repo, ['worktree', 'list', '--porcelain']).includes(`worktree ${c.wt}`);
export const branchStillThere = (c) => spawnSync('git', ['-C', c.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${c.branch}`]).status === 0;
