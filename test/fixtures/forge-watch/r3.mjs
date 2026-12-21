import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const scripts = fileURLToPath(new URL('../../../scripts/', import.meta.url));
export const host = 'git.example.com';
export const project = 'team/tool';
export const head = 'a'.repeat(40);
export const nextHead = 'b'.repeat(40);
export const mergeSha = 'c'.repeat(40);
export const caller = '12345678-1234-4321-8123-123456789abc';
export const mrPath = 'projects/team%2Ftool/merge_requests/7';
export const prPath = 'repos/team/tool/pulls/7';
export const mergePath = `${mrPath}/merge`;
export const url = `https://${host}/${project}/-/merge_requests/7`;
export const targets = (forge = 'glab') => ['--forge', forge, '--host', host, '--project', project, '--change', '7'];
export const iso = (ms = Date.now()) => new Date(ms).toISOString();
export const registryEvent = (event, name, extra = {}) => ({ schema: 1, ts: iso(), event, name, ...extra });

export function mr(status = 'running', fields = {}, pipeline = {}) {
  const sha = fields.diff_refs?.head_sha ?? head;
  return {
    state: 'opened', detailed_merge_status: 'mergeable', diff_refs: { head_sha: sha }, web_url: url,
    head_pipeline: status === null ? null : { id: 123, sha, status, web_url: `${url}/pipelines/123`, ...pipeline },
    ...fields,
  };
}

export function pr(fields = {}) {
  return {
    state: 'open', head: { sha: head, ref: 'topic' }, base: { ref: 'main' }, mergeable: 'MERGEABLE',
    html_url: `https://${host}/${project}/pull/7`, ...fields,
  };
}

export function subscription(fields = {}) {
  return {
    v: 1, evt: 'subscribe', ts: iso(), id: 'w-1234abcd', forge: 'glab', host, project,
    change: 7, until: 'merged', subscriber: 'ORCH', ...fields,
  };
}

export function jsonLines(file, lines) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
}

export const readLines = (file) => existsSync(file)
  ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  : [];

export function response(body, status = 200) {
  return { code: 0, stdout: `HTTP/2.0 ${status} X\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`, stderr: '' };
}

// Both the subprocess and injected seams replay the same `api -i` envelopes.
// Route by endpoint, independent of where the adapter puts its flags.
function replay(routes, args) {
  const route = routes.find(({ endpoint }) => args.some((arg) => arg === endpoint
    || (endpoint.endsWith('*') && arg.startsWith(endpoint.slice(0, -1)))));
  if (!route) return { code: 1, stdout: '', stderr: `no replay route for ${JSON.stringify(args)}` };
  const index = Math.min(route.count++, route.replies.length - 1);
  return route.replies[index];
}

const fake = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const replay = ${replay.toString()};
const args = process.argv.slice(2);
const file = path.join(__dirname, 'routes.json');
const routes = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify([path.basename(process.argv[1]), ...args]) + '\\n');
const result = replay(routes, args);
fs.writeFileSync(file, JSON.stringify(routes));
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
`;

export const writeArgs = (args) => args.some((arg) => (
  ['-X', '-f', '-F', '--method', '--field', '--raw-field', '--input', 'merge'].includes(arg)
  || /^(?:--(?:method|field|raw-field|input)=|-[XfF].)/.test(arg)
));

export function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'forge-watch-r3-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const bin = join(root, 'bin');
  const configHome = join(root, 'config');
  const defaultConfig = join(configHome, 'jbr-orchestrator', 'forge.json');
  const registry = join(root, 'registry', 'journal.jsonl');
  const stateRoot = join(root, 'state');
  const state = join(stateRoot, 'forge-watch');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MAGCC_|XDG_|GIT_|CLAUDE_CODE_SESSION_ID$|OPENCODE_SESSION_ID$)/.test(key))),
    HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: configHome,
    PATH: `${bin}${delimiter}${process.env['PATH']}`, MAGCC_STATE_DIR: stateRoot, MAGCC_SESSIONS_DIR: dirname(registry),
    MAGCC_FORGE_WATCH_TEST_POLL_MS: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  };
  mkdirSync(bin);
  for (const program of ['glab', 'gh']) writeFileSync(join(bin, program), fake, { mode: 0o755 });
  const routesFile = join(bin, 'routes.json');
  writeFileSync(routesFile, '[]');
  const config = (hosts = [host], file = defaultConfig) => jsonLines(file, [{ schemaVersion: 1, arming: { hosts } }]);
  function run(args, { script = join(scripts, 'forge-watch.mjs'), cwd = root, env: extra = {} } = {}) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 15_000 });
    assert.ifError(result.error);
    return { code: result.status, out: result.stdout, err: result.stderr };
  }
  const file = (name) => join(state, name);
  const lines = (name) => readLines(file(name));
  const seed = (subs) => jsonLines(file('subscriptions.jsonl'), subs);
  const calls = () => readLines(join(bin, 'calls.jsonl'));
  function routes(table) {
    const values = Object.entries(table).map(([endpoint, replies]) => ({ endpoint, count: 0, replies }));
    writeFileSync(routesFile, JSON.stringify(values));
    return values;
  }
  async function serve(table, { rounds = 1, clock = Date.now, onExec = () => {} } = {}) {
    const { serve: daemon } = await import('../../../scripts/lib/forge-watch-io.mjs');
    const values = routes(table);
    const argv = [];
    let err = '';
    const code = await daemon({ rounds }, {
      env, stateEnv: env, clock, sleep: async () => {},
      stdout: { write() {} }, stderr: { write(text) { err += text; } },
      async exec(args) {
        argv.push(args);
        onExec(args);
        return replay(values, args.slice(1));
      },
    });
    assert.equal(code, 0, err);
    return { argv, writes: argv.filter(writeArgs), err };
  }
  return { root, bin, defaultConfig, registry, state, env, config, run, routes, calls, file, lines, seed, serve };
}

export function assertPut(args, { arm = true, sha = head } = {}) {
  assert.ok(args, 'expected a SHA-bound PUT');
  assert.deepEqual(args.slice(0, 2), ['glab', 'api']);
  assert.ok(args.includes(mergePath), JSON.stringify(args));
  assert.ok(args.some((arg, index) => ['-X', '--method'].includes(arg) && args[index + 1] === 'PUT')
    || args.includes('--method=PUT'), JSON.stringify(args));
  assert.ok(args.some((arg, index) => ['-f', '--raw-field'].includes(arg) && args[index + 1] === `sha=${sha}`)
    || args.includes(`--raw-field=sha=${sha}`), JSON.stringify(args));
  const arming = args.some((arg, index) => ['-F', '--field'].includes(arg) && args[index + 1] === 'merge_when_pipeline_succeeds=true')
    || args.includes('--field=merge_when_pipeline_succeeds=true');
  assert.equal(arming, arm, JSON.stringify(args));
  if (!arm) assert.ok(!args.some((arg) => arg.includes('merge_when_pipeline_succeeds')), JSON.stringify(args));
  assert.ok(!args.includes('-d'), JSON.stringify(args));
}
