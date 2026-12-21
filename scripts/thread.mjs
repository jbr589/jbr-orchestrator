#!/usr/bin/env node
// thread.mjs: the command line of the thread, the one file that the sessions of the tool talk through. The format and the
// refusals are described in `docs/thread.md`. Judges: `test/thread-cli.test.mjs`.
//
//   node scripts/thread.mjs say <S..> [<S..>...] --file F [--json]      a MESSAGE to 1 to 8 distinct, open sessions
//   node scripts/thread.mjs signal BLOCKED|ERROR [--file F] [--json]    a state line of the model
//   node scripts/thread.mjs read [--me] [--owned] [--kind K]... [--from S..] [--to S..] [--mr project!n] [--since ISO] [--limit n] [--json]
//   node scripts/thread.mjs wait [--me] [--owned] [--kind K]... [--timeout s] [--json]
//   node scripts/thread.mjs whoami [--json]
//
// Who is writing is never typed: `--from`, `--de` and `--name` are usage errors. The caller is found from the registry journal.
// Exit codes: 0 done, 1 refused (stderr `REFUSED <code>: <message>`; with --json, stdout `{"error":"<code>","message":...}`), 2 usage.
// `wait`: 0 a batch was delivered, 1 the delay expired, 2 the thread cannot be read, 3 identity refused, 4 usage, 5 a wait is already armed.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { registryDirectory, readRegistry } from './lib/registry-io.mjs';
import { validateChange, validateProject } from './lib/forge-watch-core.mjs';
import {
  KINDS, MAX_RECIPIENTS, ThreadRefusal, buildLine, formatLine, matches, modelKind, parseAddress,
} from './lib/thread-core.mjs';
import { addressNames, resolveRecipient, resolveThreadSender } from './lib/thread-identity.mjs';
import {
  appendLine, loadCursor, readPresence, readSince, readThread, saveCursor, threadPaths, writePresence,
} from './lib/thread-io.mjs';

class Usage extends Error {}

const text = { type: 'string' };
const flag = { type: 'boolean' };
const channels = { me: flag, owned: flag, kind: { ...text, multiple: true } };
const optionsByCommand = {
  say: { file: text },
  signal: { file: text },
  read: { ...channels, from: text, to: text, mr: text, since: text, limit: text },
  wait: { ...channels, timeout: text },
  whoami: {},
};

function boundedInteger(value, name, maximum, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^[0-9]+$/.test(value) || number < 1 || number > maximum) throw new Usage(`--${name} must be an integer from 1 to ${maximum}`);
  return number;
}

function parseCommand(command, args) {
  if (!Object.hasOwn(optionsByCommand, command ?? '')) throw new Usage('Expected say, signal, read, wait or whoami');
  let parsed;
  try {
    parsed = parseArgs({ args, options: { ...optionsByCommand[command], json: flag }, allowPositionals: true, tokens: true });
  } catch (error) { throw new Usage(error.message); }
  const { values, positionals, tokens } = parsed;
  if (tokens.some(({ kind, value }) => kind === 'positional' && value.startsWith('--'))) throw new Usage('Unexpected option after --');
  if (command === 'say') {
    if (!values.file || !positionals.length) throw new Usage('say requires a recipient and --file');
  } else if (command === 'signal') {
    if (positionals.length !== 1) throw new Usage('signal requires exactly one kind');
  } else if (positionals.length) throw new Usage(`${command} does not accept positional arguments`);

  const filter = { channels: { me: values.me || (command === 'wait' && !values.owned), owned: values.owned }, kinds: values.kind };
  if (values.kind?.some((kind) => !KINDS.includes(kind))) throw new Usage('--kind must be a known thread kind');
  for (const field of ['from', 'to']) {
    if (values[field] !== undefined && !parseAddress(values[field])) throw new Usage(`--${field} requires a session address`);
    filter[field] = values[field];
  }
  if (values.mr !== undefined) {
    const mr = /^(.+)!([0-9]+)$/.exec(values.mr);
    if (!mr || !validateProject(mr[1]) || !validateChange(Number(mr[2]))) throw new Usage('--mr requires a project and a change number (group/project!n)');
    filter.mr = { project: mr[1], number: Number(mr[2]) };
  }
  if (values.since !== undefined) {
    if (!/^\d{4}-\d\d-\d\dT/.test(values.since) || !Number.isFinite(Date.parse(values.since))) throw new Usage('--since requires an ISO timestamp');
    filter.since = new Date(values.since).toISOString();
  }
  const limit = boundedInteger(values.limit, 'limit', 1000, 50);
  const timeout = boundedInteger(values.timeout, 'timeout', 86_400, 86_400);
  return { values, positionals, filter, limit, timeout };
}

function gitWorktree() {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 10_000 });
  if (result.status !== 0 || !isAbsolute(result.stdout.trimEnd())) return null;
  try { return realpathSync(result.stdout.trimEnd()); } catch { return null; }
}

function currentSender(registry) {
  const claudeSessionId = process.env.CLAUDE_CODE_SESSION_ID || undefined;
  return resolveThreadSender({ claudeSessionId, worktree: claudeSessionId ? null : gitWorktree() }, registry.entries, registry.hookEntries);
}

function printRecords(records, registry, json) {
  if (!records.length) return Promise.resolve();
  const names = addressNames(registry.entries);
  const output = records.map((record) => (json ? JSON.stringify(record) : formatLine(record, { names })));
  return new Promise((resolve, reject) => {
    process.stdout.write(`${output.join('\n')}\n`, (error) => (error ? reject(error) : resolve()));
  });
}

async function wait(paths, registry, sender, { filter, values, timeout }) {
  const release = writePresence(paths, { ...sender, pid: process.pid });
  const stop = new AbortController();
  const signals = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
  const handlers = Object.entries(signals).map(([signal, code]) => [signal, () => stop.abort(code)]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    let cursor = loadCursor(paths, sender.address);
    const configuredPoll = Number(process.env.MAGCC_THREAD_TEST_POLL_MS);
    const poll = Number.isSafeInteger(configuredPoll) && configuredPoll > 0 ? configuredPoll : 1000;
    const deadline = performance.now() + timeout * 1000;
    while (!stop.signal.aborted) {
      const batch = readSince(paths, cursor);
      cursor = batch.cursor;
      for (const warning of batch.warnings) console.error(warning);
      const records = batch.records.filter((record) => matches(record, filter));
      if (records.length) {
        await printRecords(records, registry, values.json);
        saveCursor(paths, sender.address, cursor);
        return stop.signal.reason ?? 0;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new ThreadRefusal('expired', 'The wait expired');
      try { await delay(Math.min(poll, remaining), undefined, { signal: stop.signal }); } catch (error) {
        if (!stop.signal.aborted) throw error;
      }
    }
    return stop.signal.reason;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    release();
  }
}

function recipientsFor(paths, addresses, sender, registry) {
  if (addresses.length > MAX_RECIPIENTS) throw new ThreadRefusal('too-many-recipients', `At most ${MAX_RECIPIENTS} recipients are allowed`);
  if (new Set(addresses).size !== addresses.length) throw new ThreadRefusal('recipient-invalid', 'Expected unique recipient addresses');
  return addresses.map((address) => {
    const recipient = resolveRecipient(address, registry.entries);
    const { harness, session_id: sessionId } = recipient;
    if (address === sender.address) throw new ThreadRefusal('recipient-self', 'The sender cannot be a recipient');
    if (!recipient.open) throw new ThreadRefusal('recipient-closed', `${address} is closed`);
    const waiting = address !== 'S0' && harness === 'claude' ? sessionId !== null && readPresence(paths, address)?.session_id === sessionId : null;
    return { address, harness, waiting };
  });
}

async function run(command, args) {
  const options = parseCommand(command, args);
  const { values, positionals, filter, limit } = options;
  const paths = threadPaths();
  const registry = readRegistry(registryDirectory());
  for (const warning of registry.warnings) console.error(`WARN thread: registry: ${warning}`);
  const needsSender = command !== 'read' || filter.channels.me || filter.channels.owned;
  const sender = needsSender ? currentSender(registry) : null;
  if (sender) filter.me = sender.address;

  if (command === 'whoami') {
    const { address, name, harness, session_id: sessionId } = sender;
    console.log(values.json ? JSON.stringify(sender) : `${address} ${name} ${harness} ${sessionId}`);
    return 0;
  }
  if (command === 'read') {
    const { records, warnings } = readThread(paths);
    for (const warning of warnings) console.error(warning);
    await printRecords(records.filter((record) => matches(record, filter)).slice(-limit), registry, values.json);
    return 0;
  }
  if (command === 'wait') return wait(paths, registry, sender, options);

  if (sender.role === 'orchestrator') throw new ThreadRefusal('orchestrator-not-allowed', 'The orchestrator answers with the reply verb of sessions.mjs, not with the thread command');
  const isMessage = command === 'say';
  const kind = isMessage ? 'MESSAGE' : modelKind(positionals[0]);
  if (!isMessage && kind === 'MESSAGE') throw new ThreadRefusal('kind-not-allowed', 'Use say to send a MESSAGE');
  const recipients = isMessage ? recipientsFor(paths, positionals, sender, registry) : null;
  const id = `f-${randomBytes(8).toString('hex')}`;
  const body = values.file === undefined ? null : readFileSync(values.file, 'utf8');
  appendLine(paths, buildLine({
    id, ts: new Date().toISOString(), from: sender.address, session_id: sender.session_id, harness: sender.harness,
    writer: 'model', kind, to: recipients?.map(({ address }) => address), body,
  }));
  for (const { address, waiting } of recipients ?? []) {
    if (waiting === false) console.error(`NOT-WAITING: ${address} has no armed wait; the message stays in the thread`);
  }
  console.log(values.json ? JSON.stringify(recipients ? { id, recipients } : { id }) : id);
  return 0;
}

const [command, ...args] = process.argv.slice(2);
try {
  process.exitCode = await run(command, args);
} catch (error) {
  const waiting = command === 'wait';
  if (error instanceof Usage) {
    console.error(`Usage: ${error.message}`);
    process.exitCode = waiting ? 4 : 2;
  } else {
    const code = error instanceof ThreadRefusal ? error.code : 'io-error';
    const { message } = error;
    if (args.includes('--json')) console.log(JSON.stringify({ error: code, message }));
    else console.error(`REFUSED ${code}: ${message}`);
    if (!waiting || code === 'expired') process.exitCode = 1;
    else if (code.startsWith('sender-')) process.exitCode = 3;
    else if (code === 'already-waiting') process.exitCode = 5;
    else process.exitCode = 2;
  }
}
