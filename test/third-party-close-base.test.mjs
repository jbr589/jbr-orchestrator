// Judges of the base branch of `close` and `close-and-clean` on a third-party repository whose base is not `main`.
//
// Statement 10: without --base, `close` and `close-and-clean` take `baseBranch` from `.orchestrator/repository.json` of the
// repository, and a refusal caused by a missing base names that base instead of `facts-unreadable`.
//
// The world: a real repository with the base branch `trunk` and a local bare remote, a plan that is `done` on `trunk`, a
// launch worktree on its own pushed branch (at the tip of `trunk`, so it is integrated), the registry that describes the session
// PLAN-T (a closable verdict, state done), and a transcript of the session. Everything else is the default of the command.
//
// Every judge fails today because the behaviour is ABSENT: the message of the failure starts with "absent:".

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BASE, LAUNCH_TS, SID_T, VERDICT_TS, disposeWorlds, makeWorld, said,
} from './fixtures/third-party/world.mjs';

after(disposeWorlds);

const absent = (condition, what) => assert.ok(condition, `absent: ${what}`);

const SELF_PID = 9000;
const CONFIG = `${JSON.stringify({ schemaVersion: 1, baseBranch: BASE })}\n`;

/**
 * A closable session of the third-party repository; `configured` commits the repository file that names the base.
 * `close` reads a finished session (state done, no process); `close-and-clean` also stops it, so it lives (idle, with a process).
 */
function makeCloseWorld({ configured, cleaning = false }) {
  return makeCloseWorldWith(configured ? CONFIG : null, { cleaning });
}

/** The same, with the text of the repository file given as it is (or `null` for none). */
function makeCloseWorldWith(repositoryConfig, { cleaning = false } = {}) {
  const w = makeWorld({ planStatus: 'done', repositoryConfig });
  w.writeJournal([
    {
      schema: 1, ts: LAUNCH_TS, event: 'launched', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, pid: 41001,
      plan: join(w.wt, 'docs/plans/plan-t.agent.md'), repo: w.repo, worktree: w.wt, state: 'working',
    },
    { schema: 1, ts: VERDICT_TS, event: 'verdict', name: 'PLAN-T', ref: '1234abcd', sessionId: SID_T, verdict: 'closable' },
  ]);
  writeFileSync(join(w.harnessDir, 'agents.json'), JSON.stringify([
    { id: '1234abcd', cwd: w.wt, kind: 'background', startedAt: 1, sessionId: SID_T, name: 'PLAN-T', ...(cleaning ? { state: 'idle', pid: 41001 } : { state: 'done' }) },
  ]));
  // A fake /proc with the chain of parents of the command: the session is not the process that runs it.
  for (const [pid, ppid] of [[SELF_PID, 100], [100, 1], [1, 0]]) {
    mkdirSync(join(w.root, 'proc', String(pid)), { recursive: true });
    writeFileSync(join(w.root, 'proc', String(pid), 'stat'), `${pid} (node) S ${ppid} ${pid} ${pid} 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n`);
  }
  const run = w.run;
  w.run = (args) => run(args, { env: { MAGCC_SESSIONS_TEST_PROC_DIR: join(w.root, 'proc'), MAGCC_SESSIONS_TEST_SELF_PID: String(SELF_PID) } });
  const folder = join(w.home, '.claude', 'projects', '-third-party-wt');
  mkdirSync(folder, { recursive: true });
  const lines = [
    { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', uuid: 'u1', message: { role: 'user', content: 'go' } },
    {
      type: 'assistant', timestamp: '2026-12-01T10:00:05.000Z', requestId: 'req_1', uuid: 'u2',
      message: { id: 'msg_1', model: 'test-model', content: [], usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    },
  ];
  writeFileSync(join(folder, `${SID_T}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return w;
}

/** The refusal names the base that was looked for: a line about the base, with its name, and not the opaque reason. */
function expectNamesTheBase(r) {
  assert.equal(r.code, 1, `the session is otherwise closable, the base is what is missing: ${said(r)}`);
  const text = said(r);
  absent(!text.includes('facts-unreadable'), `the refusal is the opaque facts-unreadable: ${text}`);
  absent(text.split('\n').some((line) => /\bbase\b/i.test(line) && /\bmain\b/.test(line)), `the refusal does not name the base it looked for (main): ${text}`);
}

describe('third-party repository: close takes its base from repository.json', () => {
  it('10: close, without --base, reads baseBranch of .orchestrator/repository.json', () => {
    const w = makeCloseWorld({ configured: true });
    const r = w.run(['close', 'PLAN-T', '--check', '--json']);
    absent(r.code === 0, `close ignores baseBranch of repository.json: ${said(r)}`);
    assert.deepEqual(JSON.parse(r.out), { closable: true, reasons: [] });
  });

  it('10: close-and-clean, without --base, reads baseBranch of .orchestrator/repository.json', () => {
    const w = makeCloseWorld({ configured: true, cleaning: true });
    const r = w.run(['close-and-clean', 'PLAN-T', '--json']);
    absent(r.code === 0, `close-and-clean ignores baseBranch of repository.json: ${said(r)}`);
    const body = JSON.parse(r.out);
    assert.equal(body['closable'], true);
    assert.deepEqual(body['reasons'], []);
    assert.equal(w.harnessCalls().some((call) => call['argv'][0] === 'stop'), false, 'a dry run stops nothing');
  });

  it('10: close, with neither --base nor repository.json, names the base it looked for', () => {
    const w = makeCloseWorld({ configured: false });
    expectNamesTheBase(w.run(['close', 'PLAN-T', '--check']));
  });

  it('10: close-and-clean, with neither --base nor repository.json, names the base it looked for', () => {
    const w = makeCloseWorld({ configured: false, cleaning: true });
    expectNamesTheBase(w.run(['close-and-clean', 'PLAN-T']));
  });
});

describe('third-party repository: the base of close, the other ways to name it', () => {
  const CONFIG_OF = (baseBranch) => `${JSON.stringify({ schemaVersion: 1, baseBranch })}\n`;
  /** A close world whose repository file names `baseBranch` (any text, valid or not). */
  const makeConfiguredWorld = (baseBranch, options = {}) => makeCloseWorldWith(CONFIG_OF(baseBranch), options);

  it('10: --base wins over baseBranch of repository.json', () => {
    const w = makeConfiguredWorld('no-such-base');
    const r = w.run(['close', 'PLAN-T', '--check', '--json', '--base', BASE]);
    assert.equal(r.code, 0, `the flag is the base, the file is not read: ${said(r)}`);
    assert.deepEqual(JSON.parse(r.out), { closable: true, reasons: [] });
  });

  it('10: an invalid baseBranch in repository.json is config-refused, for close and for close-and-clean', () => {
    for (const [command, args, cleaning] of [['close', ['--check'], false], ['close-and-clean', [], true]]) {
      const w = makeConfiguredWorld('a b', { cleaning });
      const r = w.run([command, 'PLAN-T', ...args]);
      assert.equal(r.code, 1, said(r));
      assert.ok(said(r).includes('config-refused'), `${command}: ${said(r)}`);
      assert.equal(w.harnessCalls().some((call) => call['argv'][0] === 'stop'), false, 'nothing is stopped');
    }
  });

  it('10: a baseBranch that has no origin/<base> is base-not-found, naming it, for close and for close-and-clean', () => {
    for (const [command, args, cleaning] of [['close', ['--check'], false], ['close-and-clean', [], true]]) {
      const w = makeConfiguredWorld('no-such-base', { cleaning });
      const r = w.run([command, 'PLAN-T', ...args]);
      assert.equal(r.code, 1, said(r));
      assert.ok(said(r).includes('base-not-found'), `${command}: ${said(r)}`);
      assert.ok(said(r).includes('no-such-base'), `${command} names the base: ${said(r)}`);
    }
  });

  it('3a: an empty --base is a usage error (exit 2), not a silent fallback to main, for close and for close-and-clean', () => {
    for (const [command, args, cleaning] of [['close', ['--check'], false], ['close-and-clean', [], true]]) {
      const w = makeCloseWorld({ configured: true, cleaning });
      const r = w.run([command, 'PLAN-T', ...args, '--base', '']);
      absent(r.code === 2, `${command} --base "" is not a usage error: ${said(r)}`);
      assert.ok(/--base/.test(r.err), `${command}: the message names --base: ${r.err}`);
      assert.equal(w.harnessCalls().some((call) => call['argv'][0] === 'stop'), false, 'nothing is stopped');
    }
  });

  it('3b: close refuses a --base that is not a branch name, as close-and-clean does', () => {
    const w = makeCloseWorld({ configured: true });
    const r = w.run(['close', 'PLAN-T', '--check', '--json', '--base', 'a b']);
    absent(r.code === 1, `close accepts a --base that is not a branch name: ${said(r)}`);
    const body = JSON.parse(r.out);
    assert.equal(body['closable'], false);
    assert.ok(body['reasons'].length > 0);
  });
});
