// Tests of the command line of the forge watcher: scripts/forge-watch.mjs
//
//   serve      [--interval <seconds>] [--rounds <n>]        the daemon, in the foreground
//   subscribe  (--repo <path> | --forge gh|glab --host <host> --project <path>) --change <n> --until merged --subscriber <name>
//   wait       <id> [--json]                                 reads local files only, never runs a program
//   list       [--json]
//   remove     <id>
//
// The command is spawned. Nothing real is ever run: `gh` and `glab` are fake programs written first on the PATH
// (they log their arguments and answer from a table of routes), the state folder is a throw-away one
// (MAGCC_STATE_DIR) and the repositories of `--repo` are throw-away git repositories whose remote is only a URL.
//
// Exit codes: 0 OK (merged), 1 negative (failed, closed, not-found, expired), 2 silent watcher, 3 unknown id, 4 usage.
//
// Texts fixed here (the contract of the command line):
//   subscribe       stdout: the id `w-<8 hex digits>` and a newline; the same subscription gives the same id
//   wait            stdout: WATCHER <verdict> <project> !<change> <sha8 | cause | -> <url | ->     (the sha only for merged)
//                   a silent watcher: WATCHER watcher-silent <project> !<change> <absent|stale|auth> -     (exit 2)
//                   --json: the line of the journal, or { verdict: "watcher-silent", id, project, change, cause, url: null }
//   list            heartbeat: <state> <ts> (next <next>, pid <pid>) | heartbeat: absent | heartbeat: unreadable
//                   active: <n>, then "  <id> <project> !<change> <until> <subscriber> since <ts>" per subscription
//                   last verdicts: <n> (20 at most, the latest), then "  <ts> <id> <project> !<change> <verdict> <cause | ->"
//                   --json: { active: [...], heartbeat: {...} | null, verdicts: [...] }
//   a refusal       stderr: "forge-watch: <message>" then a "usage: forge-watch <command>" block (exit 4), nothing on stdout
//   a warning       stderr: a whole line that starts with "warning: "
//
// State (all under the state folder; the folder 0700, the files 0600):
//   forge-watch/subscriptions.jsonl  appended   { v:1, evt:"subscribe", ts, id, forge, host, project, change, until, subscriber }
//                                                or { v:1, evt:"remove", ts, id }
//   forge-watch/journal.jsonl        appended   { v:1, ts, id, forge, host, project, change, until, subscriber,
//                                                 verdict, cause, sha, url, job }
//   forge-watch/heartbeat.json       replaced   { v:1, ts, next, state: ok|backoff|auth, pid }   (`next` = ts + the delay of the round)
//   forge-watch/<serve>.<pid>        replaced   the pid of the daemon while it runs (written in pieces here: in one piece the name would read as a host name)
// "Appended" is judged with a symbolic link: the line goes into the file the link points to. "Replaced" is judged the
// same way: the link is replaced by a plain file and its target is not touched.
//
// Test override: MAGCC_FORGE_WATCH_TEST_POLL_MS=<n> replaces the length of every sleep (the daemon between two rounds,
// `wait` between two reads) by n milliseconds; the delay written in the heartbeat is not changed.

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Replay: MAGCC_JUDGE_SCRIPT=<file> judges another implementation of the command (a throw-away reference, for instance).
const SCRIPT = process.env['MAGCC_JUDGE_SCRIPT'] ?? fileURLToPath(new URL('../scripts/forge-watch.mjs', import.meta.url));
const FIXTURES = new URL('./fixtures/forge-watch/', import.meta.url);
const fixture = (file) => JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8'));
const copy = (value) => JSON.parse(JSON.stringify(value));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ID = /^w-[0-9a-f]{8}$/;
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const MERGE = 'f0e1d2c3b4a5968778695a4b3c2d1e0f11223344';
const MR_URL = 'https://git.example.com/team/tool/-/merge_requests/7';
const PR_URL = 'https://github.com/org/repo/pull/5';
const GITLAB = 'git.example.com';
const MR_ENDPOINT = 'projects/team%2Ftool/merge_requests/7';
const jobsEndpoint = (page, pipeline = 4242) => `projects/team%2Ftool/pipelines/${pipeline}/jobs?per_page=100&page=${page}`;
const bridgesEndpoint = (page, pipeline = 4242) => `projects/team%2Ftool/pipelines/${pipeline}/bridges?per_page=100&page=${page}`;
const PR_ENDPOINT = 'repos/org/repo/pulls/5';
const checksEndpoint = (page, sha = HEAD) => `repos/org/repo/commits/${sha}/check-runs?per_page=100&page=${page}`;
const HOUR = 3600_000;
// The name of the pid file, written in pieces: in one piece it would read as a dotted host name.
const PID_FILE = ['serve', 'pid'].join('.');

/** What `api -i` prints: a status line ended by a bare LF, headers ended by CRLF, a blank line, the JSON body. */
function http(status, body, headers = {}) {
  const lines = Object.entries({ 'Content-Type': 'application/json', ...headers }).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  return `HTTP/2.0 ${status} X\n${lines}\r\n${JSON.stringify(body)}`;
}

// ---------------------------------------------------------------------------------------------
// The scratch space.

let tmp;
let home;
let binDir;
let stateDir;
let caseCount = 0;

/** A fake forge program written in node: it logs its arguments, then answers from the table of routes next to it. */
const FAKE = (tool) => `
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, ${JSON.stringify(`${tool}.log`)}), JSON.stringify(args) + '\\n');
let routes = {};
try { routes = JSON.parse(fs.readFileSync(path.join(dir, ${JSON.stringify(`${tool}-routes.json`)}), 'utf8')); } catch {}
const endpoint = args[args.length - 1];
const keys = Object.keys(routes);
const key = keys.find((k) => k === endpoint) ?? keys.find((k) => k.endsWith('*') && endpoint.startsWith(k.slice(0, -1)));
if (key === undefined) { process.stderr.write('no route for ' + endpoint + '\\n'); process.exit(1); }
let route = routes[key];
if (Array.isArray(route)) {
  const file = path.join(dir, ${JSON.stringify(`${tool}-counters.json`)});
  let counters = {};
  try { counters = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const n = counters[key] ?? 0;
  counters[key] = n + 1;
  fs.writeFileSync(file, JSON.stringify(counters));
  route = route[Math.min(n, route.length - 1)];
}
if (typeof route === 'string') route = { stdout: route };
process.stdout.write(route.stdout ?? '');
if (route.stderr) process.stderr.write(route.stderr);
process.exit(route.code ?? 0);
`;

function writeFake(file, body) {
  writeFileSync(file, `#!${process.execPath}\n${body}\n`);
  chmodSync(file, 0o755);
}

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'magcc-forge-watch-')));
  home = join(tmp, 'home');
  binDir = join(tmp, 'bin');
  for (const folder of [home, binDir, join(tmp, 'cases')]) mkdirSync(folder, { recursive: true });
  writeFake(join(binDir, 'glab'), FAKE('glab'));
  writeFake(join(binDir, 'gh'), FAKE('gh'));
});

after(() => rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => {
  for (const file of readdirSync(binDir)) if (file !== 'glab' && file !== 'gh') rmSync(join(binDir, file), { force: true });
  caseCount += 1;
  stateDir = join(tmp, 'cases', `state-${caseCount}`);
});

const paths = () => ({
  root: stateDir,
  dir: join(stateDir, 'forge-watch'),
  subscriptions: join(stateDir, 'forge-watch', 'subscriptions.jsonl'),
  journal: join(stateDir, 'forge-watch', 'journal.jsonl'),
  heartbeat: join(stateDir, 'forge-watch', 'heartbeat.json'),
  pid: join(stateDir, 'forge-watch', PID_FILE),
});

/** The environment of a run. `env` entries set to undefined are removed. */
function environment(env = {}) {
  const full = { ...process.env };
  for (const key of Object.keys(full)) if ((key.startsWith('MAGCC_') && !key.startsWith('MAGCC_JUDGE_')) || key.startsWith('XDG_')) delete full[key];
  Object.assign(full, {
    HOME: home, USERPROFILE: home, MAGCC_STATE_DIR: stateDir,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    PATH: `${binDir}${delimiter}${process.env['PATH']}`,
    ...env,
  });
  for (const [key, value] of Object.entries(full)) if (value === undefined) delete full[key];
  return full;
}

/** Spawn the command line and wait for it. */
function run(args, { env = {}, cwd = tmp, timeout = 60_000 } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: environment(env), cwd, timeout });
  return { code: r.status, out: r.stdout, err: r.stderr, pid: r['pid'], error: r.error };
}

// --- the fake forge programs, from the test's point of view
const routesFile = (tool) => join(binDir, `${tool}-routes.json`);
function setRoutes(tool, routes) {
  rmSync(join(binDir, `${tool}-counters.json`), { force: true });
  writeFileSync(routesFile(tool), JSON.stringify(routes));
}
const WRITING = ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', 'merge'];
/** The arguments of every call made by the legacy commands, all of which must remain reads. */
function calls(tool) {
  const file = join(binDir, `${tool}.log`);
  const list = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  for (const args of list) {
    assert.equal(args[0], 'api', 'only `api` is ever run');
    for (const item of args) {
      assert.ok(!WRITING.includes(item), `a command without approval would write (${JSON.stringify(args)})`);
      assert.ok(!/^--(method|field|raw-field|input)=/.test(item), `${JSON.stringify(item)} would write`);
    }
  }
  return list;
}
const endpointsOf = (tool) => calls(tool).map((args) => args[args.length - 1]);
const resetCalls = () => { for (const tool of ['gh', 'glab']) rmSync(join(binDir, `${tool}.log`), { force: true }); };
beforeEach(resetCalls);
beforeEach(() => { for (const tool of ['gh', 'glab']) setRoutes(tool, {}); });

// --- the state, from the test's point of view
const linesOf = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const objectsOf = (file) => linesOf(file).map((line) => JSON.parse(line));
const writeLines = (file, lines) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
};
const iso = (msAgo = 0) => new Date(new Date().getTime() - msAgo).toISOString();

let idCounter = 0;
const nextId = () => `w-${(++idCounter).toString(16).padStart(8, '0')}`;
const subscription = (extra = {}) => ({
  v: 1, evt: 'subscribe', ts: iso(60_000), id: nextId(), forge: 'glab', host: GITLAB, project: 'team/tool', change: 7,
  until: 'merged', subscriber: 'ORCH-MAIN', ...extra,
});
const verdictLine = (sub, extra = {}) => ({
  v: 1, ts: iso(1_000), id: sub['id'], forge: sub['forge'], host: sub['host'], project: sub['project'], change: sub['change'],
  until: sub['until'], subscriber: sub['subscriber'], verdict: 'merged', cause: null, sha: MERGE, url: MR_URL, job: null, ...extra,
});
const heartbeat = (extra = {}) => ({ v: 1, ts: iso(2_000), next: new Date(new Date().getTime() + 28_000).toISOString(), state: 'ok', pid: 4242, ...extra });

/** Seed the state: subscriptions (and a journal, a heartbeat) written directly. */
function seed({ subs = [], journal = null, beat = null } = {}) {
  const p = paths();
  if (subs.length) writeLines(p.subscriptions, subs);
  if (journal) writeLines(p.journal, journal);
  if (beat) writeLines(p.heartbeat, [beat]);
}

/** The arguments of `subscribe` for a glab merge request, with some flags replaced. */
function subscribeArgs(over = {}) {
  const flags = { '--forge': 'glab', '--host': GITLAB, '--project': 'team/tool', '--change': '7', '--until': 'merged', '--subscriber': 'ORCH-MAIN', ...over };
  return ['subscribe', ...Object.entries(flags).flat()];
}
const SUBSCRIBE = subscribeArgs();
/** Subscribe through the command line (the realistic way) and give back the id. */
function subscribe(over = {}) {
  const r = run(subscribeArgs(over));
  assert.equal(r.code, 0, r.err);
  return r.out.trim();
}
const sameSet = (actual, expected) => assert.deepEqual([...actual].sort(), [...expected].sort());

const mode = (file) => statSync(file).mode & 0o777;
const quick = { MAGCC_FORGE_WATCH_TEST_POLL_MS: '20' };

// ---------------------------------------------------------------------------------------------
describe('subscribe', () => {
  it('records the subscription and prints its id; no program is run', () => {
    const r = run(SUBSCRIBE);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^w-[0-9a-f]{8}\n$/);
    assert.equal(r.err, '');
    const [line, ...others] = objectsOf(paths().subscriptions);
    assert.deepEqual(others, []);
    assert.match(line['ts'], ISO);
    assert.ok(Math.abs(new Date(line['ts']).getTime() - new Date().getTime()) < 120_000);
    const { ts: _ts, ...rest } = line;
    assert.deepEqual(rest, {
      v: 1, evt: 'subscribe', id: r.out.trim(), forge: 'glab', host: GITLAB, project: 'team/tool', change: 7, until: 'merged', subscriber: 'ORCH-MAIN',
    });
    assert.deepEqual(calls('glab'), []);
    assert.deepEqual(calls('gh'), []);
  });
  it('is idempotent: the same subscription gives the same id and one line', () => {
    const first = subscribe();
    const second = subscribe();
    assert.equal(first, second);
    assert.equal(linesOf(paths().subscriptions).length, 1);
  });
  it('another subscriber, change, project or host is another subscription', () => {
    const base = subscribe();
    const ids = new Set([base]);
    for (const over of [{ '--subscriber': 'OTHER' }, { '--change': '8' }, { '--project': 'team/other' }, { '--host': 'other.example.com' }]) {
      ids.add(subscribe(over));
    }
    assert.equal(ids.size, 5);
    assert.equal(linesOf(paths().subscriptions).length, 5);
  });
  it('gives a new id once the first one has its verdict, `failed` for instance', () => {
    const first = subscribe();
    const [line] = objectsOf(paths().subscriptions);
    writeLines(paths().journal, [verdictLine(line, { verdict: 'failed', cause: 'job-failed', sha: HEAD, job: 'verify' })]);
    const second = subscribe();
    assert.match(second, ID);
    assert.notEqual(second, first);
    assert.equal(subscribe(), second, 'and the new one is idempotent in turn');
  });
  it('gives a new id after a remove', () => {
    const first = subscribe();
    assert.equal(run(['remove', first]).code, 0);
    const second = subscribe();
    assert.notEqual(second, first);
  });
  it('github.com is the host of `gh` unless --host says otherwise', () => {
    const a = run(['subscribe', '--forge', 'gh', '--project', 'org/repo', '--change', '5', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    assert.equal(a.code, 0, a.err);
    const b = run(['subscribe', '--forge', 'gh', '--host', 'ghe.example.com', '--project', 'org/repo', '--change', '5', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    assert.equal(b.code, 0, b.err);
    const [first, second] = objectsOf(paths().subscriptions);
    assert.equal(first['forge'], 'gh');
    assert.equal(first['host'], 'github.com');
    assert.equal(second['host'], 'ghe.example.com');
    assert.notEqual(a.out, b.out);
  });
  it('writes the state folder 0700 and the file 0600', () => {
    assert.equal(run(SUBSCRIBE).code, 0);
    assert.equal(mode(paths().root), 0o700);
    assert.equal(mode(paths().dir), 0o700);
    assert.equal(mode(paths().subscriptions), 0o600);
  });
  it('only appends: what is in the file stays, and the line goes into the file a link points to', () => {
    const external = join(tmp, 'cases', `external-${caseCount}.jsonl`);
    const old = subscription({ subscriber: 'OLD' });
    writeFileSync(external, `${JSON.stringify(old)}\nnot json\n`);
    mkdirSync(paths().dir, { recursive: true });
    symlinkSync(external, paths().subscriptions);
    assert.equal(run(SUBSCRIBE).code, 0);
    assert.ok(lstatSync(paths().subscriptions).isSymbolicLink(), 'the file was not replaced');
    const lines = readFileSync(external, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 3);
    assert.equal(lines[0], JSON.stringify(old));
    assert.equal(lines[1], 'not json');
    assert.equal(JSON.parse(lines[2])['subscriber'], 'ORCH-MAIN');
  });
  it('deduces the forge, the host and the project from the remote of a repository', () => {
    const cases = [
      ['https://git.example.com/team/tool.git', 'glab', GITLAB, 'team/tool'],
      ['ssh://git.example.com/team/sub/tool.git', 'glab', GITLAB, 'team/sub/tool'],
      ['https://git.example.com:8443/team/tool', 'glab', GITLAB, 'team/tool'],
      ['https://github.com/org/repo', 'gh', 'github.com', 'org/repo'],
      ['ssh://github.com/org/repo.git', 'gh', 'github.com', 'org/repo'],
    ];
    for (const [remote, forge, host, project] of cases) {
      const repo = join(tmp, 'cases', `repo-${++caseCount}`);
      mkdirSync(repo, { recursive: true });
      for (const args of [['init', '-q', repo], ['-C', repo, 'remote', 'add', 'origin', remote]]) {
        assert.equal(spawnSync('git', args, { encoding: 'utf8', env: environment() }).status, 0);
      }
      stateDir = join(tmp, 'cases', `state-${++caseCount}`);
      const r = run(['subscribe', '--repo', repo, '--change', '9', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
      assert.equal(r.code, 0, `${remote}: ${r.err}`);
      const [line] = objectsOf(paths().subscriptions);
      assert.equal(line['forge'], forge, remote);
      assert.equal(line['host'], host, remote);
      assert.equal(line['project'], project, remote);
      assert.equal(line['change'], 9);
    }
  });
  it('refuses a repository whose remote is local: no forge to ask, nothing is written', () => {
    const bare = join(tmp, 'cases', `bare-${caseCount}.git`);
    const repo = join(tmp, 'cases', `repo-local-${caseCount}`);
    mkdirSync(repo, { recursive: true });
    for (const args of [['init', '-q', '--bare', bare], ['init', '-q', repo], ['-C', repo, 'remote', 'add', 'origin', bare]]) {
      assert.equal(spawnSync('git', args, { encoding: 'utf8', env: environment() }).status, 0);
    }
    const r = run(['subscribe', '--repo', repo, '--change', '9', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    assert.equal(r.code, 4);
    assert.equal(r.out, '');
    assert.match(r.err, /^forge-watch: /);
    assert.deepEqual(linesOf(paths().subscriptions), []);
  });
  it('refuses a folder that is not a repository with a readable remote, and writes nothing', () => {
    const r = run(['subscribe', '--repo', join(tmp, 'does-not-exist'), '--change', '9', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    assert.notEqual(r.code, 0);
    assert.equal(r.out, '');
    assert.match(r.err, /^forge-watch: /);
    assert.deepEqual(linesOf(paths().subscriptions), []);
  });
  it('glab has no default host', () => {
    const r = run(['subscribe', '--forge', 'glab', '--project', 'team/tool', '--change', '7', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    assert.equal(r.code, 4);
    assert.match(r.err, /^forge-watch: .*host/);
    assert.deepEqual(linesOf(paths().subscriptions), []);
  });
  it('refuses a bad usage with exit 4, a message and the usage, and writes nothing', () => {
    const ok = ['--forge', 'glab', '--host', GITLAB, '--project', 'team/tool', '--change', '7', '--until', 'merged', '--subscriber', 'ORCH-MAIN'];
    const without = (flag) => { const i = ok.indexOf(flag); return ok.filter((_, k) => k !== i && k !== i + 1); };
    const replaced = (flag, value) => ok.map((item, i) => (ok[i - 1] === flag ? value : item));
    const bad = [
      ['no --change', without('--change')],
      ['--change 0', replaced('--change', '0')],
      ['--change abc', replaced('--change', 'abc')],
      ['--change 1.5', replaced('--change', '1.5')],
      ['no --until', without('--until')],
      ['--until closed', replaced('--until', 'closed')],
      ['--until mergeable', replaced('--until', 'mergeable')],
      ['no --subscriber', without('--subscriber')],
      ['subscriber of 65 characters', replaced('--subscriber', 'x'.repeat(65))],
      ['project with one segment', replaced('--project', 'tool')],
      ['project with a dot segment', replaced('--project', 'team/../tool')],
      ['--forge none', replaced('--forge', 'none')],
      ['--forge svn', replaced('--forge', 'svn')],
      ['--repo and --forge', [...ok, '--repo', tmp]],
      ['neither --repo nor --forge', ok.filter((_, i) => i > 1)],
      ['an unknown option', [...ok, '--force']],
      ['a positional argument', [...ok, 'extra']],
      ['gh with three segments', ['--forge', 'gh', '--project', 'a/b/c', '--change', '7', '--until', 'merged', '--subscriber', 'S']],
    ];
    for (const [label, args] of bad) {
      const r = run(['subscribe', ...args]);
      assert.equal(r.code, 4, label);
      assert.equal(r.out, '', label);
      assert.match(r.err, /^forge-watch: /, label);
      assert.match(r.err, /usage: forge-watch/, label);
      assert.deepEqual(linesOf(paths().subscriptions), [], label);
    }
  });
  it('a missing or unknown command is a usage error', () => {
    for (const args of [[], ['frobnicate'], ['--help-me']]) {
      const r = run(args);
      assert.equal(r.code, 4, JSON.stringify(args));
      assert.equal(r.out, '');
      assert.match(r.err, /usage: forge-watch/);
    }
  });
});

describe('where the state goes', () => {
  it('under XDG_STATE_HOME/jbr-orchestrator when MAGCC_STATE_DIR is not set', () => {
    const xdg = join(tmp, 'cases', `xdg-${caseCount}`);
    const r = run(SUBSCRIBE, { env: { MAGCC_STATE_DIR: undefined, XDG_STATE_HOME: xdg } });
    assert.equal(r.code, 0, r.err);
    assert.equal(objectsOf(join(xdg, 'jbr-orchestrator', 'forge-watch', 'subscriptions.jsonl')).length, 1);
  });
  it('under ~/.local/state/jbr-orchestrator when neither is set', () => {
    const r = run(SUBSCRIBE, { env: { MAGCC_STATE_DIR: undefined } });
    assert.equal(r.code, 0, r.err);
    assert.equal(objectsOf(join(home, '.local', 'state', 'jbr-orchestrator', 'forge-watch', 'subscriptions.jsonl')).length, 1);
    rmSync(join(home, '.local'), { recursive: true, force: true });
  });
  it('MAGCC_STATE_DIR wins over XDG_STATE_HOME', () => {
    const xdg = join(tmp, 'cases', `xdg-${caseCount}`);
    assert.equal(run(SUBSCRIBE, { env: { XDG_STATE_HOME: xdg } }).code, 0);
    assert.equal(objectsOf(paths().subscriptions).length, 1);
    assert.equal(existsSync(xdg), false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('wait', () => {
  const entries = [
    ['merged', {}, 0, `WATCHER merged team/tool !7 ${MERGE.slice(0, 8)} ${MR_URL}`],
    ['failed', { verdict: 'failed', cause: 'job-failed', sha: HEAD, job: 'verify', url: 'https://git.example.com/team/tool/-/jobs/305' }, 1,
      'WATCHER failed team/tool !7 job-failed https://git.example.com/team/tool/-/jobs/305'],
    ['failed (canceled)', { verdict: 'failed', cause: 'canceled', sha: HEAD, url: null }, 1, 'WATCHER failed team/tool !7 canceled -'],
    ['closed', { verdict: 'closed', sha: null }, 1, `WATCHER closed team/tool !7 - ${MR_URL}`],
    ['not-found', { verdict: 'not-found', sha: null, url: null }, 1, 'WATCHER not-found team/tool !7 - -'],
    ['expired', { verdict: 'expired', sha: null, url: null }, 1, 'WATCHER expired team/tool !7 - -'],
  ];

  it('prints the verdict of the subscription and exits with its code; it never runs a program', () => {
    for (const [label, extra, code, line] of entries) {
      rmSync(stateDir, { recursive: true, force: true });
      const sub = subscription();
      seed({ subs: [sub], journal: [verdictLine(sub, extra)] });
      const r = run(['wait', sub['id']]);
      assert.equal(r.code, code, label);
      assert.equal(r.out, `${line}\n`, label);
      assert.equal(r.err, '', label);
    }
    assert.deepEqual(calls('glab'), []);
    assert.deepEqual(calls('gh'), []);
  });
  it('--json prints the line of the journal', () => {
    const sub = subscription();
    const line = verdictLine(sub);
    seed({ subs: [sub], journal: [line] });
    const r = run(['wait', sub['id'], '--json']);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), line);
  });
  it('gives the same answer again, with no program run', () => {
    const sub = subscription();
    seed({ subs: [sub], journal: [verdictLine(sub, { verdict: 'closed', sha: null })] });
    const a = run(['wait', sub['id']]);
    const b = run(['wait', sub['id']]);
    assert.equal(a.code, 1);
    assert.match(a.out, /^WATCHER closed /);
    assert.deepEqual([b.code, b.out], [a.code, a.out]);
    assert.deepEqual(calls('glab'), []);
  });
  it('a verdict wins over a silent watcher', () => {
    const sub = subscription();
    seed({ subs: [sub], journal: [verdictLine(sub)] });
    assert.equal(run(['wait', sub['id']]).code, 0);
  });
  it('an unknown id, a malformed id and a removed id are exit 3, with nothing on stdout', () => {
    const sub = subscription();
    seed({ subs: [sub, { v: 1, evt: 'remove', ts: iso(), id: sub['id'] }], beat: heartbeat() });
    for (const [id, word] of [['w-deadbeef', /unknown/], ['not-an-id', /unknown/], [sub['id'], /removed/]]) {
      const r = run(['wait', id]);
      assert.equal(r.code, 3, id);
      assert.equal(r.out, '', id);
      assert.match(r.err, /^forge-watch: /, id);
      assert.match(r.err, word, id);
    }
  });
  it('a watcher that is absent, stale or in auth failure is exit 2, and the line says why', () => {
    const sub = subscription();
    const cases = [
      ['absent', null],
      ['stale', heartbeat({ ts: iso(300_000), next: iso(200_000) })],
      ['auth', heartbeat({ state: 'auth' })],
    ];
    for (const [cause, beat] of cases) {
      rmSync(stateDir, { recursive: true, force: true });
      seed({ subs: [sub], beat });
      const r = run(['wait', sub['id']]);
      assert.equal(r.code, 2, cause);
      assert.equal(r.out, `WATCHER watcher-silent team/tool !7 ${cause} -\n`, cause);
      const json = run(['wait', sub['id'], '--json']);
      assert.equal(json.code, 2);
      assert.deepEqual(JSON.parse(json.out), { verdict: 'watcher-silent', id: sub['id'], project: 'team/tool', change: 7, cause, url: null });
    }
    assert.deepEqual(calls('glab'), []);
  });
  it('an unreadable heartbeat is a silent watcher (absent) and a warning', () => {
    const sub = subscription();
    seed({ subs: [sub] });
    writeFileSync(paths().heartbeat, 'garbage');
    const r = run(['wait', sub['id']]);
    assert.equal(r.code, 2);
    assert.equal(r.out, 'WATCHER watcher-silent team/tool !7 absent -\n');
    assert.match(r.err, /^warning: /m);
  });
  it('a heartbeat that is late by less than 90 s is still a live watcher: it waits for the verdict', async () => {
    const sub = subscription();
    seed({ subs: [sub], beat: heartbeat({ ts: iso(40_000), next: iso(10_000) }) });
    const child = spawn(process.execPath, [SCRIPT, 'wait', sub['id']], { env: environment(quick), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const finished = new Promise((resolve) => child.on('close', (code) => resolve(code)));
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(out, '', 'still waiting');
    assert.equal(child.exitCode, null);
    const file = paths().journal;
    mkdirSync(paths().dir, { recursive: true });
    writeFileSync(file, `${JSON.stringify(verdictLine(sub))}\n`);
    const code = await Promise.race([finished, new Promise((resolve) => setTimeout(() => resolve('timeout'), 10_000))]);
    if (code === 'timeout') child.kill('SIGKILL');
    assert.equal(code, 0);
    assert.equal(out, `WATCHER merged team/tool !7 ${MERGE.slice(0, 8)} ${MR_URL}\n`);
  });
  it('drops a bad line of the files with one warning and still answers', () => {
    const sub = subscription();
    seed({ subs: [sub], journal: ['not json', JSON.stringify({ ...verdictLine(sub), verdict: 'watcher-silent' }), verdictLine(sub)] });
    const r = run(['wait', sub['id']]);
    assert.equal(r.code, 0);
    assert.match(r.err, /^warning: /m);
  });
  it('needs exactly one id', () => {
    for (const args of [['wait'], ['wait', 'w-00000001', 'w-00000002'], ['wait', 'w-00000001', '--nope']]) {
      const r = run(args);
      assert.equal(r.code, 4, JSON.stringify(args));
      assert.equal(r.out, '');
    }
  });
});

describe('list and remove', () => {
  it('lists the active subscriptions, the heartbeat and the last verdicts', () => {
    const active = subscription({ id: 'w-00000001', ts: '2026-12-13T18:00:00.000Z' });
    const judged = subscription({ id: 'w-00000002', change: 8, ts: '2026-12-13T17:00:00.000Z' });
    const removed = subscription({ id: 'w-00000003', change: 9 });
    seed({
      subs: [active, judged, removed, { v: 1, evt: 'remove', ts: iso(), id: 'w-00000003' }],
      journal: [{ ...verdictLine(judged, { verdict: 'failed', cause: 'canceled', sha: HEAD, url: null }), ts: '2026-12-13T17:30:00.000Z' }],
      beat: { v: 1, ts: '2026-12-13T18:00:00.000Z', next: '2026-12-13T18:00:30.000Z', state: 'ok', pid: 4242 },
    });
    const r = run(['list']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, [
      'heartbeat: ok 2026-12-13T18:00:00.000Z (next 2026-12-13T18:00:30.000Z, pid 4242)',
      'active: 1',
      '  w-00000001 team/tool !7 merged ORCH-MAIN since 2026-12-13T18:00:00.000Z',
      'last verdicts: 1',
      '  2026-12-13T17:30:00.000Z w-00000002 team/tool !8 failed canceled',
      '',
    ].join('\n'));
    const json = JSON.parse(run(['list', '--json']).out);
    assert.deepEqual(Object.keys(json).sort(), ['active', 'heartbeat', 'verdicts']);
    assert.deepEqual(json['active'].map((s) => s['id']), ['w-00000001']);
    assert.equal(json['heartbeat']['state'], 'ok');
    assert.deepEqual(json['verdicts'].map((v) => v['id']), ['w-00000002']);
    assert.deepEqual(calls('glab'), []);
  });
  it('says so when there is no heartbeat or no readable one, and when there is nothing', () => {
    let r = run(['list']);
    assert.equal(r.out, 'heartbeat: absent\nactive: 0\nlast verdicts: 0\n');
    assert.equal(JSON.parse(run(['list', '--json']).out)['heartbeat'], null);
    mkdirSync(paths().dir, { recursive: true });
    writeFileSync(paths().heartbeat, '{"v":1');
    r = run(['list']);
    assert.match(r.out, /^heartbeat: unreadable\n/);
    assert.match(r.err, /^warning: /m);
  });
  it('lists the 20 latest verdicts only', () => {
    const sub = subscription();
    const journal = Array.from({ length: 25 }, (_, i) => verdictLine(subscription({ id: `w-${(i + 100).toString(16).padStart(8, '0')}` }), { ts: `2026-12-13T10:${String(i).padStart(2, '0')}:00.000Z` }));
    seed({ subs: [sub], journal });
    const verdicts = JSON.parse(run(['list', '--json']).out)['verdicts'];
    assert.equal(verdicts.length, 20);
    assert.equal(verdicts[0]['ts'], '2026-12-13T10:05:00.000Z');
    assert.equal(verdicts[19]['ts'], '2026-12-13T10:24:00.000Z');
  });
  it('remove appends a remove line, once, and the subscription is no longer listed nor waited for', () => {
    const id = subscribe();
    let r = run(['remove', id]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, '');
    r = run(['remove', id]);
    assert.equal(r.code, 0);
    const lines = objectsOf(paths().subscriptions);
    assert.equal(lines.length, 2);
    assert.equal(lines[1]['evt'], 'remove');
    assert.equal(lines[1]['id'], id);
    assert.match(lines[1]['ts'], ISO);
    assert.equal(JSON.parse(run(['list', '--json']).out)['active'].length, 0);
    assert.equal(run(['wait', id]).code, 3);
  });
  it('remove of an unknown id is exit 3 and writes nothing', () => {
    const r = run(['remove', 'w-deadbeef']);
    assert.equal(r.code, 3);
    assert.match(r.err, /^forge-watch: .*unknown/);
    assert.deepEqual(linesOf(paths().subscriptions), []);
  });
  it('list and remove refuse a bad usage', () => {
    for (const args of [['list', 'extra'], ['remove'], ['remove', 'a', 'b'], ['list', '--nope']]) {
      const r = run(args);
      assert.equal(r.code, 4, JSON.stringify(args));
      assert.equal(r.out, '');
    }
  });
  it('drops a line of more than 4 KiB from the journal with a warning', () => {
    const sub = subscription();
    seed({ subs: [sub], journal: [verdictLine(sub, { url: `https://git.example.com/${'x'.repeat(4200)}` })] });
    const r = run(['list', '--json']);
    assert.deepEqual(JSON.parse(r.out)['verdicts'], []);
    assert.match(r.err, /^warning: /m);
  });
});

// ---------------------------------------------------------------------------------------------
describe('serve: one round', () => {
  const serveOnce = (extra = [], env = {}) => run(['serve', '--rounds', '1', '--interval', '7', ...extra], { env });
  const mrRoute = (body, extra = {}) => setRoutes('glab', { [MR_ENDPOINT]: http(200, body, extra) });
  const running = () => fixture('glab-mr-opened-running.json');
  const red = () => { const mr = running(); mr['head_pipeline']['status'] = 'failed'; return mr; };

  it('judges a merged merge request: the verdict is appended, with the program asked once', () => {
    const id = subscribe();
    mrRoute(fixture('glab-mr-merged.json'));
    const r = serveOnce();
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(calls('glab'), [['api', '--hostname', GITLAB, '-i', MR_ENDPOINT]]);
    const [line, ...others] = objectsOf(paths().journal);
    assert.deepEqual(others, []);
    assert.match(line['ts'], ISO);
    const { ts: _ts, ...rest } = line;
    assert.deepEqual(rest, {
      v: 1, id, forge: 'glab', host: GITLAB, project: 'team/tool', change: 7, until: 'merged', subscriber: 'ORCH-MAIN',
      verdict: 'merged', cause: null, sha: MERGE, url: MR_URL, job: null,
    });
    assert.equal(mode(paths().journal), 0o600);
    const waited = run(['wait', id]);
    assert.equal(waited.code, 0);
    assert.equal(waited.out, `WATCHER merged team/tool !7 ${MERGE.slice(0, 8)} ${MR_URL}\n`);
    assert.equal(calls('glab').length, 1, 'wait asked nobody');
  });
  it('a merge request that is still going gets no verdict; `--rounds 2` makes two rounds, one change read each', () => {
    subscribe();
    mrRoute(running());
    const r = run(['serve', '--rounds', '2', '--interval', '7'], { env: quick });
    assert.equal(r.code, 0, r.err);
    // `calls()` has already rejected any write. Per round: exactly one read of the change, plus at
    // most one read of the pipeline jobs (feeds the progress event stream), nothing else.
    const endpoints = endpointsOf('glab');
    const jobsReads = endpoints.filter((endpoint) => /^projects\/team%2Ftool\/pipelines\/\d+\/jobs\?/.test(endpoint));
    assert.equal(endpoints.filter((endpoint) => endpoint === MR_ENDPOINT).length, 2);
    assert.ok(jobsReads.length <= 2, `at most one pipeline-jobs read per round (${JSON.stringify(jobsReads)})`);
    assert.equal(endpoints.length, 2 + jobsReads.length, `only change and pipeline-jobs reads (${JSON.stringify(endpoints)})`);
    assert.deepEqual(linesOf(paths().journal), []);
  });
  it('a verdict is written once: another run does not ask again and adds nothing', () => {
    subscribe();
    mrRoute(fixture('glab-mr-merged.json'));
    assert.equal(serveOnce().code, 0);
    const before = readFileSync(paths().journal, 'utf8');
    resetCalls();
    assert.equal(serveOnce().code, 0);
    assert.equal(readFileSync(paths().journal, 'utf8'), before);
    assert.deepEqual(calls('glab'), []);
  });
  it('two subscribers of the same change cost one request; two changes cost one request each', () => {
    const a = subscribe();
    const b = subscribe({ '--subscriber': 'OTHER' });
    const c = subscribe({ '--change': '8' });
    setRoutes('glab', {
      [MR_ENDPOINT]: http(200, fixture('glab-mr-merged.json')),
      'projects/team%2Ftool/merge_requests/8': http(200, fixture('glab-mr-closed.json')),
    });
    assert.equal(serveOnce().code, 0);
    assert.deepEqual(endpointsOf('glab').sort(), [MR_ENDPOINT, 'projects/team%2Ftool/merge_requests/8']);
    const journal = objectsOf(paths().journal);
    assert.deepEqual(journal.map((line) => line['id']).sort(), [a, b, c].sort());
    assert.equal(journal.find((line) => line['id'] === b)['subscriber'], 'OTHER');
    assert.equal(journal.find((line) => line['id'] === c)['verdict'], 'closed');
  });
  it('serves both forges in one round, `gh` with the exact commands of its adapter', () => {
    subscribe();
    run(['subscribe', '--forge', 'gh', '--project', 'org/repo', '--change', '5', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    run(['subscribe', '--forge', 'gh', '--host', 'ghe.example.com', '--project', 'org/repo', '--change', '5', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    mrRoute(fixture('glab-mr-merged.json'));
    setRoutes('gh', { [PR_ENDPOINT]: http(200, fixture('gh-pr-merged.json')) });
    assert.equal(serveOnce().code, 0);
    sameSet(calls('gh').map((args) => JSON.stringify(args)), [
      JSON.stringify(['api', '-i', PR_ENDPOINT]),
      JSON.stringify(['api', '--hostname', 'ghe.example.com', '-i', PR_ENDPOINT]),
    ]);
    const journal = objectsOf(paths().journal);
    assert.equal(journal.length, 3);
    const github = journal.find((line) => line['host'] === 'github.com');
    assert.equal(github['verdict'], 'merged');
    assert.equal(github['sha'], MERGE);
    assert.equal(github['url'], PR_URL);
  });
  it('a 404 is `not-found`, whether the program exits 0 (glab) or 1 (gh)', () => {
    subscribe();
    run(['subscribe', '--forge', 'gh', '--project', 'org/repo', '--change', '5', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    setRoutes('glab', { [MR_ENDPOINT]: { stdout: http(404, { message: '404 Not found' }), code: 0 } });
    setRoutes('gh', { [PR_ENDPOINT]: { stdout: http(404, { message: 'Not Found' }), code: 1 } });
    assert.equal(serveOnce().code, 0);
    const journal = objectsOf(paths().journal);
    assert.deepEqual(journal.map((line) => line['verdict']), ['not-found', 'not-found']);
    for (const line of journal) assert.deepEqual([line['cause'], line['sha'], line['url'], line['job']], [null, null, null, null]);
  });
  it('a closed merge request is `closed`, with its address', () => {
    subscribe();
    mrRoute(fixture('glab-mr-closed.json'));
    assert.equal(serveOnce().code, 0);
    const [line] = objectsOf(paths().journal);
    assert.equal(line['verdict'], 'closed');
    assert.equal(line['url'], MR_URL);
    assert.equal(line['sha'], null);
  });
  it('a failed pipeline: the jobs and the bridges are read, and the first red job by id is named', () => {
    subscribe();
    setRoutes('glab', {
      [MR_ENDPOINT]: http(200, red()),
      [jobsEndpoint(1)]: http(200, fixture('glab-jobs-failed.json'), { 'X-Next-Page': '' }),
      [bridgesEndpoint(1)]: http(200, fixture('glab-bridges-failed.json'), { 'X-Next-Page': '' }),
    });
    assert.equal(serveOnce().code, 0);
    assert.equal(endpointsOf('glab')[0], MR_ENDPOINT, 'the merge request first');
    sameSet(endpointsOf('glab'), [MR_ENDPOINT, jobsEndpoint(1), bridgesEndpoint(1)]);
    const [line] = objectsOf(paths().journal);
    assert.equal(line['verdict'], 'failed');
    assert.equal(line['cause'], 'job-failed');
    assert.equal(line['job'], 'verify');
    assert.equal(line['sha'], HEAD);
    assert.equal(line['url'], 'https://git.example.com/team/tool/-/jobs/305');
  });
  it('follows the next page of the jobs until it is empty', () => {
    subscribe();
    const green = fixture('glab-jobs-failed.json').filter((job) => job['status'] === 'success');
    setRoutes('glab', {
      [MR_ENDPOINT]: http(200, red()),
      [jobsEndpoint(1)]: http(200, green, { 'X-Next-Page': '2' }),
      [jobsEndpoint(2)]: http(200, fixture('glab-jobs-failed.json').filter((job) => job['status'] === 'failed'), { 'X-Next-Page': '' }),
      [bridgesEndpoint(1)]: http(200, [], { 'X-Next-Page': '' }),
    });
    assert.equal(serveOnce().code, 0);
    const asked = endpointsOf('glab');
    sameSet(asked, [MR_ENDPOINT, jobsEndpoint(1), jobsEndpoint(2), bridgesEndpoint(1)]);
    assert.ok(asked.indexOf(jobsEndpoint(1)) < asked.indexOf(jobsEndpoint(2)), 'page 2 after page 1');
    assert.equal(objectsOf(paths().journal)[0]['job'], 'verify');
  });
  it('reads 10 pages at most, then judges on what it has read, with a warning', () => {
    subscribe();
    const green = fixture('glab-jobs-failed.json').filter((job) => job['status'] === 'success');
    setRoutes('glab', {
      [MR_ENDPOINT]: http(200, red()),
      'projects/team%2Ftool/pipelines/4242/jobs*': http(200, green, { 'X-Next-Page': '99' }),
      [bridgesEndpoint(1)]: http(200, fixture('glab-bridges-failed.json'), { 'X-Next-Page': '' }),
    });
    const r = serveOnce();
    assert.equal(r.code, 0, r.err);
    const jobPages = endpointsOf('glab').filter((endpoint) => endpoint.includes('/jobs?'));
    assert.deepEqual(jobPages, Array.from({ length: 10 }, (_, i) => jobsEndpoint(i + 1)));
    assert.match(r.err, /^warning: /m);
    const [line] = objectsOf(paths().journal);
    assert.equal(line['verdict'], 'failed');
    assert.equal(line['job'], 'downstream-gate');
  });
  it('gh: a failed check-run of the head commit gives `failed`; the check-runs are read only for an open pull request', () => {
    run(['subscribe', '--forge', 'gh', '--project', 'org/repo', '--change', '5', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    setRoutes('gh', {
      [PR_ENDPOINT]: http(200, fixture('gh-pr-open.json')),
      [checksEndpoint(1)]: http(200, fixture('gh-check-runs.json')),
    });
    assert.equal(serveOnce().code, 0);
    assert.deepEqual(calls('gh'), [['api', '-i', PR_ENDPOINT], ['api', '-i', checksEndpoint(1)]]);
    const [line] = objectsOf(paths().journal);
    assert.equal(line['verdict'], 'failed');
    assert.equal(line['cause'], 'job-failed');
    assert.equal(line['job'], 'tests');
    assert.equal(line['sha'], HEAD);
    assert.equal(line['url'], 'https://github.com/org/repo/runs/12');
  });
  it('gh: follows the Link header, and a failure on the second page counts', () => {
    run(['subscribe', '--forge', 'gh', '--project', 'org/repo', '--change', '5', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    const all = fixture('gh-check-runs.json')['check_runs'];
    const next = `<https://api.example.com/repositories/1/commits/x/check-runs?per_page=100&page=2>; rel="next"`;
    setRoutes('gh', {
      [PR_ENDPOINT]: http(200, fixture('gh-pr-open.json')),
      [checksEndpoint(1)]: http(200, { total_count: 3, check_runs: all.slice(0, 1) }, { Link: next }),
      [checksEndpoint(2)]: http(200, { total_count: 3, check_runs: all.slice(1) }),
    });
    assert.equal(serveOnce().code, 0);
    assert.deepEqual(endpointsOf('gh'), [PR_ENDPOINT, checksEndpoint(1), checksEndpoint(2)]);
    assert.equal(objectsOf(paths().journal)[0]['job'], 'tests');
  });
  it('gh: no verdict while a check-run is going, or when the only checks skipped', () => {
    run(['subscribe', '--forge', 'gh', '--project', 'org/repo', '--change', '5', '--until', 'merged', '--subscriber', 'ORCH-MAIN']);
    const runs = (list) => ({ total_count: list.length, check_runs: list });
    const base = fixture('gh-check-runs.json')['check_runs'];
    const going = [...base, { ...base[0], id: 14, name: 'deploy', status: 'in_progress', conclusion: null }];
    const skipped = [{ ...base[2], id: 15 }];
    for (const list of [going, skipped]) {
      setRoutes('gh', { [PR_ENDPOINT]: http(200, fixture('gh-pr-open.json')), [checksEndpoint(1)]: http(200, runs(list)) });
      assert.equal(serveOnce().code, 0);
      assert.deepEqual(linesOf(paths().journal), []);
    }
  });
});

describe('serve: the rhythm and the heartbeat', () => {
  const serveOnce = (env = {}) => run(['serve', '--rounds', '1', '--interval', '7'], { env });
  const beatOf = () => JSON.parse(readFileSync(paths().heartbeat, 'utf8'));
  const gapMs = (beat) => new Date(beat['next']).getTime() - new Date(beat['ts']).getTime();

  it('after a good round: state ok, the next beat is one interval later, the pid is the daemon, the file is 0600', () => {
    subscribe();
    setRoutes('glab', { [MR_ENDPOINT]: http(200, fixture('glab-mr-opened-running.json')) });
    const r = serveOnce();
    assert.equal(r.code, 0, r.err);
    const beat = beatOf();
    assert.deepEqual(Object.keys(beat).sort(), ['codeRoot', 'next', 'pid', 'startedAt', 'state', 'ts', 'v']);
    assert.equal(beat['v'], 1);
    assert.equal(beat['state'], 'ok');
    assert.equal(beat['pid'], r['pid']);
    assert.match(beat['ts'], ISO);
    assert.match(beat['next'], ISO);
    assert.equal(gapMs(beat), 7_000);
    assert.match(beat['startedAt'], ISO);
    assert.ok(new Date(beat['startedAt']).getTime() <= new Date(beat['ts']).getTime(), 'the daemon started no later than the beat');
    assert.equal(typeof beat['codeRoot'], 'string');
    assert.ok(isAbsolute(beat['codeRoot']), `codeRoot is an absolute path (${beat['codeRoot']})`);
    assert.ok(Math.abs(new Date(beat['ts']).getTime() - new Date().getTime()) < 120_000);
    assert.equal(mode(paths().heartbeat), 0o600);
    assert.deepEqual(readdirSync(paths().dir).filter((name) => name.endsWith('.tmp')), []);
  });
  it('a heartbeat is written even when there is nothing to watch', () => {
    assert.equal(serveOnce().code, 0);
    assert.equal(beatOf()['state'], 'ok');
    assert.deepEqual(calls('glab'), []);
  });
  it('replaces the heartbeat and leaves the target of a link alone', () => {
    const external = join(tmp, 'cases', `beat-${caseCount}.json`);
    writeFileSync(external, 'untouched\n');
    mkdirSync(paths().dir, { recursive: true });
    symlinkSync(external, paths().heartbeat);
    assert.equal(serveOnce().code, 0);
    assert.equal(readFileSync(external, 'utf8'), 'untouched\n');
    assert.equal(lstatSync(paths().heartbeat).isSymbolicLink(), false);
    assert.equal(beatOf()['state'], 'ok');
  });
  it('appends the verdict to the file a link points to, and keeps what was there', () => {
    const sub = subscription();
    const external = join(tmp, 'cases', `journal-${caseCount}.jsonl`);
    writeFileSync(external, 'an old line that is not json\n');
    seed({ subs: [sub] });
    symlinkSync(external, paths().journal);
    setRoutes('glab', { [MR_ENDPOINT]: http(200, fixture('glab-mr-merged.json')) });
    const r = serveOnce();
    assert.equal(r.code, 0, r.err);
    assert.equal(lstatSync(paths().journal).isSymbolicLink(), true);
    const lines = readFileSync(external, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], 'an old line that is not json');
    assert.equal(JSON.parse(lines[1])['verdict'], 'merged');
    assert.match(r.err, /^warning: /m, 'the old line is reported, not repaired');
  });
  it('a 5xx, a 429 or a program that fails: state backoff, the interval doubled', () => {
    const answers = [
      { stdout: http(503, { message: 'down' }) },
      { stdout: http(429, { message: 'slow down' }) },
      { stdout: '', stderr: 'could not connect', code: 1 },
    ];
    for (const route of answers) {
      rmSync(stateDir, { recursive: true, force: true });
      subscribe();
      setRoutes('glab', { [MR_ENDPOINT]: route });
      const r = serveOnce();
      assert.equal(r.code, 0, r.err);
      assert.equal(beatOf()['state'], 'backoff');
      assert.equal(gapMs(beatOf()), 14_000);
      assert.deepEqual(linesOf(paths().journal), []);
    }
  });
  it('honours Retry-After, and caps it at 600 s', () => {
    for (const [asked, expected] of [['3', 3_000], ['99999', 600_000]]) {
      rmSync(stateDir, { recursive: true, force: true });
      subscribe();
      setRoutes('glab', { [MR_ENDPOINT]: http(429, { message: 'slow down' }, { 'Retry-After': asked }) });
      assert.equal(serveOnce().code, 0);
      assert.equal(beatOf()['state'], 'backoff');
      assert.equal(gapMs(beatOf()), expected, asked);
    }
  });
  it('a refused token: state auth, 300 s, a warning, and a client sees a silent watcher', () => {
    const id = subscribe();
    setRoutes('glab', { [MR_ENDPOINT]: http(401, { message: '401 Unauthorized' }) });
    const r = serveOnce();
    assert.equal(r.code, 0);
    assert.equal(beatOf()['state'], 'auth');
    assert.equal(gapMs(beatOf()), 300_000);
    assert.match(r.err, /^warning: /m);
    assert.deepEqual(linesOf(paths().journal), []);
    const waited = run(['wait', id]);
    assert.equal(waited.code, 2);
    assert.equal(waited.out, 'WATCHER watcher-silent team/tool !7 auth -\n');
  });
  it('a change that cannot be read does not stop the others of the round', () => {
    subscribe();
    const other = subscribe({ '--change': '8' });
    setRoutes('glab', {
      [MR_ENDPOINT]: { stdout: 'garbage', code: 1 },
      'projects/team%2Ftool/merge_requests/8': http(200, fixture('glab-mr-merged.json')),
    });
    assert.equal(serveOnce().code, 0);
    assert.deepEqual(objectsOf(paths().journal).map((line) => line['id']), [other]);
    assert.equal(beatOf()['state'], 'backoff');
  });
  it('a subscription outside the tables is dropped with a warning, the others are served', () => {
    const good = subscription({ id: 'w-0000000a' });
    const odd = subscription({ id: 'w-0000000b', until: 'mergeable' });
    const noForge = subscription({ id: 'w-0000000c', forge: 'none' });
    seed({ subs: [odd, noForge, good] });
    setRoutes('glab', { [MR_ENDPOINT]: http(200, fixture('glab-mr-merged.json')) });
    const r = serveOnce();
    assert.equal(r.code, 0);
    assert.deepEqual(endpointsOf('glab'), [MR_ENDPOINT]);
    assert.deepEqual(objectsOf(paths().journal).map((line) => line['id']), ['w-0000000a']);
    assert.match(r.err, /^warning: /m);
  });
  it('refuses a bad usage with exit 4 and does nothing', () => {
    for (const args of [['--rounds', '0'], ['--rounds', 'abc'], ['--rounds', '1.5'], ['--rounds', '-1'], ['--interval', '0'], ['--interval', 'abc'], ['extra'], ['--nope']]) {
      const r = run(['serve', ...args]);
      assert.equal(r.code, 4, JSON.stringify(args));
      assert.equal(r.out, '');
      assert.match(r.err, /usage: forge-watch/);
    }
    assert.equal(existsSync(paths().heartbeat), false);
    assert.deepEqual(calls('glab'), []);
  });
});

describe('serve: expiry', () => {
  const serveOnce = () => run(['serve', '--rounds', '1', '--interval', '7']);
  const expiredFor = (agoMs, routeBody) => {
    rmSync(stateDir, { recursive: true, force: true });
    const sub = subscription({ ts: iso(agoMs) });
    seed({ subs: [sub] });
    setRoutes('glab', { [MR_ENDPOINT]: routeBody });
    const r = serveOnce();
    assert.equal(r.code, 0, r.err);
    return objectsOf(paths().journal);
  };

  it('a subscription of more than 24 h with no verdict from the forge is `expired`', () => {
    const [line, ...others] = expiredFor(25 * HOUR, http(200, fixture('glab-mr-opened-running.json')));
    assert.deepEqual(others, []);
    assert.equal(line['verdict'], 'expired');
    assert.deepEqual([line['cause'], line['sha'], line['url'], line['job']], [null, null, null, null]);
  });
  it('a subscription of less than 24 h is left alone', () => {
    assert.deepEqual(expiredFor(23 * HOUR, http(200, fixture('glab-mr-opened-running.json'))), []);
  });
  it('the forge speaks first: a merge request that is merged is `merged`, however old the subscription', () => {
    assert.equal(expiredFor(30 * HOUR, http(200, fixture('glab-mr-merged.json')))[0]['verdict'], 'merged');
  });
  it('expires when the forge is in backoff or refuses the token', () => {
    assert.equal(expiredFor(25 * HOUR, http(503, { message: 'down' }))[0]['verdict'], 'expired');
    assert.equal(expiredFor(25 * HOUR, http(401, { message: 'no' }))[0]['verdict'], 'expired');
  });
});

describe('serve: the daemon', () => {
  const PROC = existsSync('/proc/self/cmdline');

  /** A daemon without --rounds, in the background. */
  function daemon(env = {}) {
    const child = spawn(process.execPath, [SCRIPT, 'serve'], { env: environment(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
    return { child, exited, stderr: () => err };
  }
  const until = async (condition, ms = 10_000) => {
    const limit = new Date().getTime() + ms;
    while (new Date().getTime() < limit) {
      if (condition()) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  };

  it('holds the pid file while it runs, refuses a second daemon, and leaves cleanly when it is asked to stop', async () => {
    const first = daemon();
    try {
      assert.ok(await until(() => existsSync(paths().heartbeat) && existsSync(paths().pid)), 'the daemon came up');
      const daemonPid = first.child['pid'];
      assert.equal(readFileSync(paths().pid, 'utf8').trim(), String(daemonPid));
      assert.equal(mode(paths().pid), 0o600);
      const beat = readFileSync(paths().heartbeat, 'utf8');
      const second = run(['serve', '--rounds', '1']);
      assert.notEqual(second.code, 0, 'a second daemon is refused');
      assert.notEqual(second.err, '');
      assert.equal(readFileSync(paths().pid, 'utf8').trim(), String(daemonPid), 'the pid file is the first one');
      assert.equal(readFileSync(paths().heartbeat, 'utf8'), beat, 'and the heartbeat is not touched');
    } finally {
      first.child.kill();
    }
    const result = await Promise.race([first.exited, new Promise((resolve) => setTimeout(() => resolve('timeout'), 8_000))]);
    if (result === 'timeout') first.child.kill('SIGKILL');
    assert.deepEqual(result, { code: 0, signal: null }, first.stderr());
    assert.equal(existsSync(paths().pid), false, 'the pid file is released');
  });
  it('takes over a pid file whose process is dead, with a warning, and releases it at the end', () => {
    const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
    mkdirSync(paths().dir, { recursive: true });
    writeFileSync(paths().pid, `${dead['pid']}\n`);
    const r = run(['serve', '--rounds', '1']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /^warning: /m);
    assert.equal(existsSync(paths().pid), false);
  });
  it('takes over a pid file that names a live process which is not a daemon (a reused pid), where /proc tells', { skip: !PROC && 'needs /proc' }, async () => {
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
    try {
      mkdirSync(paths().dir, { recursive: true });
      writeFileSync(paths().pid, `${other['pid']}\n`);
      const r = run(['serve', '--rounds', '1']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.err, /^warning: /m);
    } finally {
      other.kill('SIGKILL');
    }
  });
  it('asks nobody when no subscription is active, and never writes a verdict', async () => {
    const d = daemon({ MAGCC_FORGE_WATCH_TEST_POLL_MS: '30' });
    try {
      assert.ok(await until(() => existsSync(paths().heartbeat)));
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      d.child.kill();
    }
    await Promise.race([d.exited, new Promise((resolve) => setTimeout(resolve, 8_000))]);
    assert.deepEqual(calls('glab'), []);
    assert.deepEqual(linesOf(paths().journal), []);
  });
});

// ---------------------------------------------------------------------------------------------
// Hardening: the corners the cases above leave open.

describe('usage: an option of another command', () => {
  it('is refused, with its name, and nothing is written or run', () => {
    const cases = [
      ['list', '--change', '3'],
      ['list', '--rounds', '2'],
      ['wait', 'w-00000001', '--interval', '5'],
      ['remove', 'w-00000001', '--json'],
      ['serve', '--repo', tmp, '--rounds', '1'],
      ['serve', '--change', '3', '--rounds', '1'],
      [...SUBSCRIBE, '--rounds', '1'],
      [...SUBSCRIBE, '--interval', '5'],
      [...SUBSCRIBE, '--json'],
    ];
    for (const args of cases) {
      const r = run(args);
      assert.equal(r.code, 4, JSON.stringify(args));
      assert.equal(r.out, '', JSON.stringify(args));
      assert.match(r.err, /^forge-watch: \S+: unexpected option --[a-z]+\n/, JSON.stringify(args));
      assert.match(r.err, /usage: forge-watch/);
    }
    assert.equal(existsSync(paths().dir), false, 'the state folder was not even created');
    assert.deepEqual(calls('glab'), []);
  });
});

describe('subscribe: --change is written with digits only', () => {
  it('refuses a number that a loose conversion would accept, and writes nothing', () => {
    for (const change of ['0x10', '1e1', '+7', ' 7', '7 ', '07.0', '1_0', '', 'Infinity']) {
      const r = run(subscribeArgs({ '--change': change }));
      assert.equal(r.code, 4, JSON.stringify(change));
      assert.equal(r.out, '', JSON.stringify(change));
      assert.match(r.err, /^forge-watch: --change needs a whole number/, JSON.stringify(change));
    }
    assert.deepEqual(linesOf(paths().subscriptions), []);
  });
  it('accepts plain digits, leading zeros included, as the number they write', () => {
    const id = run(subscribeArgs({ '--change': '007' })).out.trim();
    assert.match(id, ID);
    assert.equal(objectsOf(paths().subscriptions)[0]['change'], 7);
  });
});

describe('a line that is too long is not written', () => {
  it('a verdict whose address would make a line of more than 4 KiB is not journaled, and the other changes are served', () => {
    subscribe();
    const other = subscribe({ '--change': '8' });
    const huge = fixture('glab-mr-merged.json');
    huge['web_url'] = `https://git.example.com/${'x'.repeat(5000)}`;
    setRoutes('glab', {
      [MR_ENDPOINT]: http(200, huge),
      'projects/team%2Ftool/merge_requests/8': http(200, fixture('glab-mr-merged.json')),
    });
    const r = run(['serve', '--rounds', '1', '--interval', '7']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(objectsOf(paths().journal).map((line) => line['id']), [other]);
    assert.match(r.err, /^warning: team\/tool !7 failed \(a line of \d+ bytes \(more than 4096\) is not written\), next one$/m);
    for (const line of linesOf(paths().journal)) assert.ok(Buffer.byteLength(line) <= 4096);
  });
});

describe('a warning is one line', () => {
  it('a control character in what a program says is replaced by a space, never copied to stderr', () => {
    subscribe();
    setRoutes('glab', { [MR_ENDPOINT]: { code: 1, stderr: 'boom \u001b[31mred\u0007 end\u2028tail' } });
    const r = run(['serve', '--rounds', '1', '--interval', '7']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /^warning: glab gave no answer: boom  \[31mred  end tail$/m);
    assert.doesNotMatch(r.err, /[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/);
  });
});

describe('an id that is shown back is one line', () => {
  it('wait and remove print an unknown id with its control characters replaced by spaces', () => {
    const id = 'a\u0007b\u2028c';
    for (const command of ['wait', 'remove']) {
      const r = run([command, id]);
      assert.equal(r.code, 3, command);
      assert.equal(r.out, '', command);
      assert.equal(r.err, 'forge-watch: unknown id "a b c"\n', command);
    }
  });
});

describe('serve: the round, seen from inside', () => {
  const serveOnce = (env = {}) => run(['serve', '--rounds', '1', '--interval', '7'], { env });
  const beatOf = () => JSON.parse(readFileSync(paths().heartbeat, 'utf8'));

  it('a refused token ends the asking of the round: the next changes are not asked and get no verdict', () => {
    subscribe();
    subscribe({ '--change': '8' });
    setRoutes('glab', {
      [MR_ENDPOINT]: http(401, { message: '401 Unauthorized' }),
      'projects/team%2Ftool/merge_requests/8': http(200, fixture('glab-mr-merged.json')),
    });
    const r = serveOnce();
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(endpointsOf('glab'), [MR_ENDPOINT]);
    assert.deepEqual(linesOf(paths().journal), []);
    assert.equal(beatOf()['state'], 'auth');
  });

  // A fake `glab` that acts while the daemon is in the middle of a round, ahead of the shared one on the PATH.
  const HOOKED = `
const fs = require('node:fs');
const path = require('node:path');
const { HOOK_SNAPSHOT_FROM: from, HOOK_SNAPSHOT_TO: to, HOOK_PID_FILE: pidFile } = process['env'];
if (from && to) fs.copyFileSync(from, to);
if (pidFile) fs.writeFileSync(pidFile, '999999\\n');
process.stdout.write(fs.readFileSync(path.join(__dirname, 'answer.txt'), 'utf8'));
`;
  function hookedEnv(extra = {}) {
    const dir = join(tmp, 'cases', `hook-${caseCount}`);
    mkdirSync(dir, { recursive: true });
    writeFake(join(dir, 'glab'), HOOKED);
    writeFileSync(join(dir, 'answer.txt'), http(200, fixture('glab-mr-opened-running.json')));
    return { PATH: `${dir}${delimiter}${binDir}${delimiter}${process['env']['PATH']}`, ...extra };
  }

  it('the heartbeat of the start of a round covers the calls to come: three calls of 30 s per change, plus 90 s', () => {
    subscribe();
    subscribe({ '--change': '8' });
    const snapshot = join(tmp, 'cases', `snapshot-${caseCount}.json`);
    const r = serveOnce(hookedEnv({ HOOK_SNAPSHOT_FROM: paths().heartbeat, HOOK_SNAPSHOT_TO: snapshot }));
    assert.equal(r.code, 0, r.err);
    const early = JSON.parse(readFileSync(snapshot, 'utf8'));
    assert.equal(early['state'], 'ok');
    assert.equal(early['pid'], r['pid']);
    assert.equal(new Date(early['next']).getTime() - new Date(early['ts']).getTime(), 2 * 3 * 30_000 + 90_000);
    assert.equal(new Date(beatOf()['next']).getTime() - new Date(beatOf()['ts']).getTime(), 7_000, 'the end of the round gives the real delay');
  });

  it('leaves a pid file that another daemon took in the meantime: it frees only its own', () => {
    subscribe();
    const r = serveOnce(hookedEnv({ HOOK_PID_FILE: paths().pid }));
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(paths().pid, 'utf8'), '999999\n');
  });

  it('frees its own pid file at the end', () => {
    subscribe();
    const r = serveOnce(hookedEnv());
    assert.equal(r.code, 0, r.err);
    assert.equal(existsSync(paths().pid), false);
  });
});

describe('serve: who holds the pid file (in process, with the command line of the pid given)', () => {
  const SERVING = `node /somewhere/forge-watch.mjs serve --interval 5`;
  let sleeper;
  before(() => { sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); });
  after(() => sleeper.kill('SIGKILL'));

  /** The daemon called as a function, with a state folder of its own and the command line of every pid told by `cmdline`. */
  async function serveInProcess(pidText, cmdline) {
    const io = await import(new URL('lib/forge-watch-io.mjs', pathToFileURL(SCRIPT)));
    mkdirSync(paths().dir, { recursive: true });
    writeFileSync(paths().pid, pidText);
    const out = { stdout: '', stderr: '' };
    const deps = {
      exec: async () => ({ code: 1, stdout: '', stderr: '' }),
      clock: () => new Date().getTime(),
      sleep: async () => {},
      stateEnv: { MAGCC_STATE_DIR: stateDir, HOME: home },
      stdout: { write: (text) => { out.stdout += text; } },
      stderr: { write: (text) => { out.stderr += text; } },
      readCmdline: async () => cmdline,
    };
    const code = await io.serve({ rounds: 1, intervalMs: 7000 }, deps);
    return { code, ...out };
  }

  it('a live process that is this tool, serving, holds the file: the second daemon gives up', async () => {
    for (const cmdline of [SERVING, 'node forge-watch.mjs serve']) {
      const result = await serveInProcess(`${sleeper['pid']}\n`, cmdline);
      assert.equal(result.code, 1, cmdline);
      assert.match(result.stderr, new RegExp(`a daemon is already running \\(pid ${sleeper['pid']}\\)`), cmdline);
      assert.equal(readFileSync(paths().pid, 'utf8'), `${sleeper['pid']}\n`, 'the file is not touched');
      assert.equal(existsSync(paths().heartbeat), false);
      rmSync(paths().dir, { recursive: true, force: true });
    }
  });

  it('a live process that is this tool but is not serving, or is another program, does not hold it: taken over with a warning', async () => {
    const others = [
      'node /somewhere/forge-watch.mjs list',
      'node /somewhere/forge-watch.mjs wait w-00000001',
      'node /somewhere/forge-watch.mjs preserve',
      'node /somewhere/forge-watch.mjs observe',
      'node /somewhere/other-tool.mjs serve',
    ];
    for (const cmdline of others) {
      const result = await serveInProcess(`${sleeper['pid']}\n`, cmdline);
      assert.equal(result.code, 0, `${cmdline}: ${result.stderr}`);
      assert.match(result.stderr, /^warning: stale pid file/m, cmdline);
      assert.equal(existsSync(paths().pid), false, 'its own file is freed at the end');
      rmSync(paths().dir, { recursive: true, force: true });
    }
  });

  it('a pid file that names this very process is stale: a daemon never counts itself as the one that holds the file', async () => {
    const result = await serveInProcess(`${process['pid']}\n`, SERVING);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /^warning: stale pid file/m);
    assert.doesNotMatch(result.stderr, /already running/);
    assert.equal(existsSync(paths().heartbeat), true, 'the round ran');
  });

  // A process of another user is alive but cannot be signalled: kill(pid, 0) answers EPERM. Process 1 is that process
  // for any user that is not root, as long as the init process is not theirs.
  const eperm = (() => {
    try {
      process.kill(1, 0);
      return false;
    } catch (error) {
      return error['code'] === 'EPERM';
    }
  })();
  it('a live process that cannot be signalled (EPERM) is alive: its command line decides', { skip: !eperm && 'needs a process of another user at pid 1' }, async () => {
    const holding = await serveInProcess('1\n', SERVING);
    assert.equal(holding.code, 1, holding.stderr);
    assert.match(holding.stderr, /a daemon is already running \(pid 1\)/);
    assert.equal(readFileSync(paths().pid, 'utf8'), '1\n');
    rmSync(paths().dir, { recursive: true, force: true });
    const other = await serveInProcess('1\n', 'node /somewhere/other-tool.mjs');
    assert.equal(other.code, 0, other.stderr);
    assert.match(other.stderr, /^warning: stale pid file/m);
  });
});
