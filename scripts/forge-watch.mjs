#!/usr/bin/env node
// forge-watch: a watcher of the forge, so that an orchestrator does not have to ask for the state of a change again
// and again. A daemon asks the forge (read only, one request per change and per round) and writes a verdict to a
// journal; a client reads the journal. Zero dependency, Node only.
//
//   node scripts/forge-watch.mjs serve     [--interval <seconds>] [--rounds <n>]
//   node scripts/forge-watch.mjs subscribe (--repo <path> | --forge gh|glab --host <host> --project <path>)
//                                          --change <n> --until merged --subscriber <name>
//   node scripts/forge-watch.mjs wait      <id> [--json]
//   node scripts/forge-watch.mjs list      [--json]
//   node scripts/forge-watch.mjs remove    <id>
//
// `serve` runs in the foreground: whoever starts it supervises it (a systemd user unit, a terminal multiplexer, ...).
// It holds a pid file, writes a heartbeat at the start and at the end of every round, and leaves cleanly when it is asked
// to stop (the usual stop signals). `subscribe` prints the id of the subscription (the same subscription gives the same id) and writes nothing
// but a line of `subscriptions.jsonl`. `wait` reads local files only and never starts a program: it prints the verdict
// when there is one, `WATCHER <verdict> <project> !<change> <sha8 | cause | -> <url | ->`.
//
// Exit codes: 0 OK (merged), 1 negative (failed, closed, not-found, expired), 2 silent watcher (no daemon, a late
// heartbeat, or a forge that refuses the token), 3 unknown id, 4 usage. A problem in a state file or an answer of the
// forge is a `warning: ...` line on stderr; the forge is only ever read.
//
// State (see lib/state-dir.mjs): MAGCC_STATE_DIR, else $XDG_STATE_HOME/jbr-orchestrator, else
// ~/.local/state/jbr-orchestrator. For the judges: MAGCC_FORGE_WATCH_TEST_POLL_MS shortens every sleep.

import { homedir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { EXIT } from './lib/forge-watch-core.mjs';
import { USAGE, execReal, list, remove, serve, subscribe, wait } from './lib/forge-watch-io.mjs';

// ---------------------------------------------------------------------------------------------
// Environment and clock: read here and nowhere else.

const { MAGCC_STATE_DIR, XDG_STATE_HOME, HOME, MAGCC_FORGE_WATCH_TEST_POLL_MS: TEST_POLL } = process.env;
const { now: clock } = Date;
const TIMER_MAX_MS = 2_147_483_647;
// The signals that ask the daemon to stop, so that it can free its pid file: the daemon stops on its OWN signals,
// this is not a way to stop a session.
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'];

const OPTIONS = {
  serve: ['interval', 'rounds'],
  subscribe: ['repo', 'forge', 'host', 'project', 'change', 'until', 'subscriber'],
  wait: ['json'],
  list: ['json'],
  remove: [],
};
const POSITIONALS = { serve: 0, subscribe: 0, wait: 1, list: 0, remove: 1 };

const wholeNumber = (text) => (/^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null);

async function main(argv) {
  const controller = new AbortController();
  const testPoll = typeof TEST_POLL === 'string' && /^\d+$/.test(TEST_POLL) && Number(TEST_POLL) > 0 ? Number(TEST_POLL) : null;
  const deps = {
    exec: (command) => execReal(command, { signal: controller.signal }),
    clock: () => clock(),
    // A sleep that a stop request cuts short: the daemon sees the request and leaves.
    sleep: (ms) => pause(testPoll ?? Math.min(ms, TIMER_MAX_MS), undefined, { signal: controller.signal }).catch(() => {}),
    stateEnv: { MAGCC_STATE_DIR, XDG_STATE_HOME, HOME: HOME || homedir() },
    stdout: process.stdout,
    stderr: process.stderr,
    signal: controller.signal,
  };
  const usage = (message) => {
    process.stderr.write(`forge-watch: ${message}\n${USAGE}`);
    return EXIT.USAGE;
  };

  const [command, ...tail] = argv;
  if (command === undefined) return usage('a command is needed');
  if (!Object.hasOwn(OPTIONS, command)) return usage(`unknown command ${JSON.stringify(command)}`);
  let parsed;
  try {
    parsed = parseArgs({
      args: tail,
      allowPositionals: true,
      options: {
        interval: { type: 'string' }, rounds: { type: 'string' }, repo: { type: 'string' }, forge: { type: 'string' },
        host: { type: 'string' }, project: { type: 'string' }, change: { type: 'string' }, until: { type: 'string' },
        subscriber: { type: 'string' }, json: { type: 'boolean' },
      },
    });
  } catch (error) {
    return usage(error instanceof Error ? error.message : 'bad arguments');
  }
  const { values, positionals } = parsed;
  for (const name of Object.keys(values)) {
    if (!OPTIONS[command].includes(name)) return usage(`${command}: unexpected option --${name}`);
  }
  if (positionals.length !== POSITIONALS[command]) {
    return usage(POSITIONALS[command] === 0 ? `${command}: unexpected argument` : `${command}: one <id> is needed`);
  }

  switch (command) {
    case 'serve': {
      const intervalSeconds = values['interval'] === undefined ? undefined : wholeNumber(values['interval']);
      const rounds = values['rounds'] === undefined ? undefined : wholeNumber(values['rounds']);
      if (intervalSeconds === null || intervalSeconds === 0) return usage('--interval needs a whole number of seconds, 1 or more');
      if (rounds === null || rounds === 0) return usage('--rounds needs a whole number, 1 or more');
      // Only the daemon takes over the stop signals: it must free its pid file.
      for (const signal of STOP_SIGNALS) process.on(signal, () => controller.abort());
      return serve({ rounds, intervalMs: intervalSeconds === undefined ? undefined : intervalSeconds * 1000 }, deps);
    }
    case 'subscribe':
      return subscribe(values, deps);
    case 'wait':
      return wait({ id: positionals[0], json: values['json'] === true }, deps);
    case 'list':
      return list({ json: values['json'] === true }, deps);
    default:
      return remove({ id: positionals[0] }, deps);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`forge-watch: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
