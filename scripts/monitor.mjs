#!/usr/bin/env node
// monitor: what an orchestrator would otherwise have to ask for, printed when it happens. Zero dependency, Node only.
//
//   node scripts/monitor.mjs [--once] [--threshold <tokens>] [--window <seconds>] [--harness claude-code|none]
//
// It is started in the background; it ENDS at its first batch, and its output wakes the orchestrator, which starts it
// again. Output, one batch in one write, in this order:
//   WATCHER <project> !<change> <verdict> <sha8 | cause | -> <url | ->   a verdict of the forge watcher, for the orchestrator
//   MERGED <project> !<change> <sha8>   instead of WATCHER when an approved change was merged
//   OPENED <name>                                                        a session that appeared in the harness list
//   CLOSED <name>                                                        a session that disappeared from the harness list
//   QUESTION <name> \u2014 <header>                                       a session asks its human and nobody answered yet
//   MESSAGE <from> (<name>) <id> \u2014 <text>                            a MESSAGE of the thread addressed to the orchestrator (S0)
//   SIGNAL <kind> <from> (<name>) <id>                                   a BLOCKED or ERROR line that a model wrote in the thread
//   DELIVERY-FAILED <address> <id>                                       a MESSAGE for an OpenCode session that 30 minutes of tries did not deliver
//   CONTEXT <n>k (threshold <s>k)                                        added to a batch when the context is above the threshold
//
// What it reads
//   the journal of the forge watcher    <state>/forge-watch/journal.jsonl   only the complete lines added since the last pass
//   the registry of the sessions        <registry>/journal.jsonl            the filters, and the address of the orchestrator
//   the list of the harness             through its adapter, read every 20 seconds (the registry has the same sessions
//                                       with other facts: `launched` and `closed` events by the tool itself)
//   the transcript of the orchestrator  the last call of the main conversation: input + cache read + cache written
//   the questions of the sessions       <state>/questions/asked.jsonl and answered.jsonl (written by the question hooks); only
//                                       the open sessions that the tool launched count, never the orchestrator. The questions of
//                                       an OpenCode session are not read: that needs the adapter of the harness, which has no
//                                       member for it yet
//   the thread                          <state>/thread/ (the lines added since the last pass)
//
// The messages sources (QUESTION, MESSAGE, SIGNAL, DELIVERY-FAILED) print each entry ONCE. With no cursor they replay the last 24
// hours; what a batch printed is remembered by key in `monitor/batches.jsonl` (member `seen`), so that a monitor that starts again,
// or that lost its cursor, does not print an entry twice. Texts are shown on one line, without control characters.
// Delivery: for each MESSAGE addressed to an open OpenCode session the monitor runs `sessions.mjs deliver --id <id> --json` (at most
// every 30 seconds), until it succeeds or 30 minutes have passed since the message: then it prints one DELIVERY-FAILED line per
// address that was not reached and stops. The deliveries still being tried are kept in the cursor.
//
// What it leaves out, and counts: `OPENED` for a session the registry says it launched; `CLOSED` for a session the
// registry closed less than 60 seconds ago; a verdict for another subscriber than the orchestrator. A registry that
// cannot be read keeps every verdict, with a warning.
//
// A session finishing work or becoming idle while still listed does not trigger a batch. Direct session messages,
// registry `report` entries, and `closable` verdicts do not trigger one either. Expect a worker's report through the
// direct message channel. Without a retained watcher verdict or list change, the background monitor keeps waiting.
//
// State (see lib/state-dir.mjs; the folder 0700, the files 0600)
//   monitor/cursor.json     replaced   where the last pass stopped. With no valid cursor, the monitor starts at the end
//                                      of the watcher journal and uses the current session list as its baseline. It
//                                      prints nothing for that baseline (the messages sources replay the last 24 hours, once
//                                      each). An invalid cursor gives a warning. It also holds the position in the questions
//                                      file and in the thread, and the deliveries being tried.
//   monitor/batches.jsonl   appended   one line per batch: { ts, emitted, retained, dropped, seen? } (counts by cause; `seen`: the
//                                      keys of the messages entries that the batch printed)
//
//   --once       one pass, now: the lines that are ready are printed, then the monitor ends (even with none)
//   --window     0 to 120 seconds, 45 by default: a batch is printed this long after its first line, so that what comes
//                together leaves together
//   --threshold  the size of the context above which a CONTEXT line is added (200000 by default; "above" is strict)
//   --harness    `claude-code` (the adapter of this repository; MAGCC_SESSIONS_HARNESS_BIN replaces its binary) or
//                `none` (no program is called, there is no session event)
//
// Exit codes: 0, 2 for a usage error (`monitor: <message>` on stderr, nothing on stdout, nothing written).
// MAGCC_MONITOR_TEST_POLL_MS shortens the pause between two passes and the time between two reads of the list (judges).
// MAGCC_MONITOR_TEST_NOW (an ISO instant) is the clock of the messages sources; MAGCC_MONITOR_TEST_DELIVER (a program) is run as
// `<program> --id <id> --json` in place of `sessions.mjs deliver --id <id> --json` (judges).

import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { appendJsonLine, replaceFile, sayOnce } from './lib/forge-watch-io.mjs';
import { adapterFor } from './lib/harness/index.mjs';
import { readContext } from './lib/harness/claude-code-transcript.mjs';
import {
  TIMING, UsageError, batchLines, batchRecord, contextLine, cursorText, decideQuestions, decideSession, decideThreadLine, decideWatcher,
  deliveryDue, deliveryExpired, deliveryFailed, deliveryOutcome, newCursor, pendingDelivery, readCursor, readOptions, registryView, seenKeys,
  sessionEvents, tally,
} from './lib/monitor-core.mjs';
import { parseLines } from './lib/questions-core.mjs';
import { journalPath, parseJournal } from './lib/sessions-core.mjs';
import { statePaths } from './lib/state-dir.mjs';
import { readSince, threadPaths } from './lib/thread-io.mjs';

// ---------------------------------------------------------------------------------------------
// Environment and clock: read here and nowhere else.

const {
  MAGCC_STATE_DIR, XDG_STATE_HOME, HOME, MAGCC_SESSIONS_DIR, MAGCC_SESSIONS_HARNESS_BIN, MAGCC_MONITOR_TEST_POLL_MS: TEST_POLL,
  MAGCC_MONITOR_TEST_NOW: TEST_NOW, MAGCC_MONITOR_TEST_DELIVER: TEST_DELIVER,
} = process.env;
const { now: clock } = Date;
/** The clock of the messages sources: MAGCC_MONITOR_TEST_NOW when it is a valid instant (judges), else the real one. */
const messageClock = () => (typeof TEST_NOW === 'string' && Number.isFinite(Date.parse(TEST_NOW)) ? Date.parse(TEST_NOW) : clock());
const SESSIONS_SCRIPT = fileURLToPath(new URL('./sessions.mjs', import.meta.url));

const READ_MAX = 8 * 1024 * 1024;
/** What is read of `batches.jsonl` to know which entries were printed: its last bytes (24 hours of batches are far below). */
const SEEN_TAIL = 2 * 1024 * 1024;

const shown = (value) => String(value).replace(new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]', 'g'), '?');

// ---------------------------------------------------------------------------------------------
// Sub-processes: ONE call point, an argument list, never a shell.

function execute(argv) {
  const [program, ...args] = argv;
  const r = spawnSync(program, args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return { code: r.status ?? -1, out: r.stdout ?? '' };
}

// ---------------------------------------------------------------------------------------------
// Reading

/** The text of a file, `null` when it is not there; any other failure is a warning and `null`. */
function readTextOrNull(path, warn) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error['code'] !== 'ENOENT') warn([`warning: ${shown(path)} cannot be read (${shown(error['code'] ?? error['message'])})`]);
    return null;
  }
}

/**
 * The complete lines added to a file since `previous` (`{ ident, offset }`): a line that is still being written is
 * left for the next pass. A file that is another file (its identity changed) or shorter is read from its start.
 * With `atEnd`, nothing is read: the position is the present end of the file.
 */
function readIncrement(file, previous, { atEnd = false } = {}, warn = () => {}) {
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch (error) {
    if (error['code'] !== 'ENOENT') warn([`warning: ${shown(file)} cannot be read (${shown(error['code'] ?? error['message'])})`]);
    return { position: { ident: null, offset: 0 }, lines: [] };
  }
  try {
    const { dev, ino, size } = fstatSync(fd);
    const ident = `${dev}:${ino}`;
    if (atEnd) return { position: { ident, offset: size }, lines: [] };
    const same = previous !== null && previous['ident'] === ident && previous['offset'] <= size;
    const start = same ? previous['offset'] : 0;
    const wanted = Math.min(size - start, READ_MAX);
    const buffer = Buffer.alloc(wanted);
    let filled = 0;
    while (filled < wanted) {
      const got = readSync(fd, buffer, filled, wanted - filled, start + filled);
      if (got === 0) break;
      filled += got;
    }
    const last = buffer.subarray(0, filled).lastIndexOf(10);
    if (last < 0) {
      if (filled === READ_MAX) {
        warn(['warning: a line of the journal is longer than 8 MiB, skipped']);
        return { position: { ident, offset: start + filled }, lines: [] };
      }
      return { position: { ident, offset: start }, lines: [] };
    }
    const lines = buffer.subarray(0, last).toString('utf8').split('\n');
    return { position: { ident, offset: start + last + 1 }, lines };
  } finally {
    closeSync(fd);
  }
}

/** The last `max` bytes of a file as text (from the first whole line), `null` when it is not there. */
function readTail(file, max, warn) {
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch (error) {
    if (error['code'] !== 'ENOENT') warn([`warning: ${shown(file)} cannot be read (${shown(error['code'] ?? error['message'])})`]);
    return null;
  }
  try {
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - max);
    const buffer = Buffer.alloc(size - start);
    let filled = 0;
    while (filled < buffer.length) {
      const got = readSync(fd, buffer, filled, buffer.length - filled, start + filled);
      if (got === 0) break;
      filled += got;
    }
    const text = buffer.subarray(0, filled).toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------------------------

async function main(argv) {
  const options = readOptions(argv);
  const { once, thresholdTokens, windowMs } = options;
  const home = HOME || homedir();
  const paths = statePaths({ MAGCC_STATE_DIR, XDG_STATE_HOME, HOME: home });
  const registryFile = journalPath(MAGCC_SESSIONS_DIR || join(home, '.magcc', 'sessions'));
  const adapter = options.harness === 'none' ? null : adapterFor('claude-code');
  const testPoll = typeof TEST_POLL === 'string' && /^\d+$/.test(TEST_POLL) && Number(TEST_POLL) > 0 ? Number(TEST_POLL) : null;
  const listEveryMs = testPoll ?? TIMING.listEveryMs;
  const passMs = testPoll ?? TIMING.passMs;

  const seen = new Set();
  const warn = (warnings) => sayOnce({ stderr: process.stderr }, warnings, seen);

  /** The sessions the harness lists, or `null` with a warning when its list cannot be read. */
  const readList = () => {
    if (adapter === null) return null;
    const argv0 = adapter.listArgv();
    const words = MAGCC_SESSIONS_HARNESS_BIN ? [MAGCC_SESSIONS_HARNESS_BIN, ...argv0.slice(1)] : argv0;
    const r = execute(words);
    if (r.code !== 0) {
      warn([`warning: the session list of the harness cannot be read (exit ${r.code})`]);
      return null;
    }
    let data;
    try {
      data = JSON.parse(r.out);
    } catch {
      data = null;
    }
    if (!Array.isArray(data)) {
      warn(['warning: the session list of the harness is not a list']);
      return null;
    }
    const { sessions, warnings } = adapter.parseSessions(r.out);
    warn(warnings);
    return sessions.map((session) => ({ sessionId: session['sessionId'], name: session['name'] || session['ref'] }));
  };

  /** The filters of the registry, or `null` when it cannot be read as a whole (then nothing is left out). */
  const readRegistry = () => {
    const text = readTextOrNull(registryFile, warn);
    if (text === null) return null;
    const { entries, warnings } = parseJournal(text);
    warn(warnings);
    return warnings.length > 0 ? null : registryView(entries);
  };

  const askedFile = join(paths.root, 'questions', 'asked.jsonl');
  const answeredFile = join(paths.root, 'questions', 'answered.jsonl');
  const retained = {};
  const dropped = {};
  const kept = [];
  let dueMs = null;
  let memory = null;

  // The keys that earlier batches printed (read once: a single monitor runs at a time), and what this run took already.
  let printedKeys = null;
  const knownKeys = () => {
    printedKeys ??= seenKeys(readTail(paths.batches, SEEN_TAIL, warn) ?? '');
    return printedKeys;
  };

  /** One try of the delivery of a message: the program that the judges give, else `sessions.mjs deliver`. */
  const tryDelivery = (id) => {
    const argv0 = TEST_DELIVER ? [TEST_DELIVER, '--id', id, '--json'] : [process.execPath, SESSIONS_SCRIPT, 'deliver', '--id', id, '--json'];
    return execute(argv0);
  };

  /**
   * The messages sources, one pass: new questions, new lines of the thread, the deliveries to try. Returns the decisions and the
   * new position of each source (the cursor is saved by the caller). With no registry nothing is said: the filters need it.
   */
  const gatherMessages = (cursor) => {
    const nowMs = messageClock();
    const unchanged = { decisions: [], asked: cursor['asked'], thread: cursor['thread'], pending: cursor['pending'] };
    const increment = readIncrement(askedFile, cursor['asked'], {}, warn);
    const asked = increment['position']['ident'] === null ? null : increment['position'];
    let read = { records: [], warnings: [], cursor: cursor['thread'] };
    try {
      read = readSince(threadPaths({ MAGCC_STATE_DIR, XDG_STATE_HOME, HOME: home }), cursor['thread'], { cleanBody: true });
      warn(read.warnings);
    } catch (error) {
      warn([`warning: the thread cannot be read (${shown(error instanceof Error ? error.message : error)})`]);
    }
    const thread = read.cursor ?? null;
    // The registry is read only when there is something to judge: a new question, a new line, or a delivery being tried.
    if (increment['lines'].length === 0 && read.records.length === 0 && cursor['pending'].length === 0) return { ...unchanged, asked, thread };
    const registry = readTextOrNull(registryFile, warn);
    // Without a registry nothing can be judged: the positions stay where they were, the next pass reads the same lines again.
    if (registry === null) return unchanged;
    const { entries, warnings } = parseJournal(registry);
    warn(warnings);

    const printed = knownKeys();
    const decisions = [];
    const claim = (decision) => {
      if (printed.has(decision['key'])) return;
      printed.add(decision['key']);
      decisions.push(decision);
    };
    if (increment['lines'].length > 0) {
      const answered = parseLines(readTextOrNull(answeredFile, warn) ?? '');
      for (const decision of decideQuestions({ askedLines: parseLines(increment['lines'].join('\n')), answeredLines: answered, entries, nowMs, seen: printed })) claim(decision);
    }
    const pending = cursor['pending'].map((item) => ({ ...item, to: [...item['to']] }));
    for (const record of read.records) {
      const decision = decideThreadLine(record, { entries, nowMs, seen: printed });
      if (decision !== null) claim(decision);
      const item = pendingDelivery(record, { entries, nowMs, seen: printed });
      if (item !== null && !pending.some(({ id }) => id === item['id'])) pending.push(item);
    }

    const waiting = [];
    for (const item of pending) {
      if (!deliveryDue(item, nowMs)) {
        waiting.push(item);
        continue;
      }
      const { failed } = deliveryOutcome(item, tryDelivery(item['id']));
      if (failed.length === 0) continue;
      if (deliveryExpired(item, nowMs)) {
        for (const address of failed) claim(deliveryFailed(address, item['id']));
      } else {
        waiting.push({ ...item, to: failed, last: nowMs });
      }
    }
    return { decisions, asked, thread, pending: waiting };
  };

  /** Runs the messages sources and keeps what they decide. */
  const takeMessages = () => {
    const result = gatherMessages(memory);
    memory = newCursor({
      ident: memory['journal']['ident'], offset: memory['journal']['offset'], sessions: memory['sessions'],
      asked: result['asked'], thread: result['thread'], pending: result['pending'],
    });
    for (const decision of result['decisions']) {
      tally(retained, decision['cause']);
      kept.push(decision);
    }
  };

  /** Prints the batch (when there are lines), records it, and saves the cursor. */
  const flush = async (nowMs) => {
    const lines = batchLines(kept);
    if (lines.length > 0) {
      const address = readRegistry()?.['orchestrator'] ?? null;
      let tokens = null;
      if (address === null || typeof address['sessionId'] !== 'string') {
        warn(['warning: the registry does not give the orchestrator, no CONTEXT line']);
      } else {
        tokens = readContext({ home, sessionId: address['sessionId'], warn: (line) => warn([line]) });
        if (tokens === null) warn(['warning: the transcript of the orchestrator cannot be read, no CONTEXT line']);
      }
      const context = contextLine(tokens, thresholdTokens);
      if (context !== null) lines.push(context);
      await new Promise((resolve, reject) => {
        process.stdout.write(`${lines.join('\n')}\n`, (error) => (error ? reject(error) : resolve()));
      });
    }
    if (lines.length > 0 || Object.keys(retained).length > 0 || Object.keys(dropped).length > 0) {
      const keys = kept.map((item) => item['key']).filter((key) => typeof key === 'string');
      await appendJsonLine(paths.batches, batchRecord({ atMs: nowMs, emitted: lines.length > 0, retained, dropped, seen: keys }));
    }
    await replaceFile(paths.cursor, cursorText(memory));
  };

  // The cursor, or a first pass that arms the monitor at the present end of what it reads.
  const { cursor: found, warning } = readCursor(readTextOrNull(paths.cursor, warn));
  if (warning !== null) warn([warning]);
  memory = found;
  let savedText = found === null ? null : cursorText(found);
  let lastListMs = Number.NEGATIVE_INFINITY;
  if (memory === null) {
    const { position } = readIncrement(paths.journal, null, { atEnd: true }, warn);
    memory = newCursor({ ident: position['ident'], offset: position['offset'], sessions: readList() });
    savedText = cursorText(memory);
    await replaceFile(paths.cursor, savedText);
    if (once) {
      // The watcher and the list are only armed; the messages sources replay the last 24 hours, once each.
      takeMessages();
      await flush(clock());
      return 0;
    }
    lastListMs = clock();
  }

  for (;;) {
    const nowMs = clock();
    const increment = readIncrement(paths.journal, memory['journal'], {}, warn);
    let events = [];
    let sessions = memory['sessions'];
    if (adapter !== null && (once || nowMs - lastListMs >= listEveryMs)) {
      lastListMs = nowMs;
      const list = readList();
      if (list !== null) {
        events = sessionEvents(memory['sessions'], list);
        sessions = list;
      }
    }
    memory = newCursor({
      ident: increment['position']['ident'], offset: increment['position']['offset'], sessions,
      asked: memory['asked'], thread: memory['thread'], pending: memory['pending'],
    });

    if (increment['lines'].length > 0 || events.length > 0) {
      const view = readRegistry();
      const decisions = [];
      for (const line of increment['lines']) {
        const { decision, warnings } = decideWatcher(line, view);
        warn(warnings);
        if (decision !== null) decisions.push(decision);
      }
      for (const event of events) decisions.push(decideSession(event, view, nowMs));
      for (const decision of decisions) {
        tally(decision['keep'] ? retained : dropped, decision['cause']);
        if (decision['keep']) kept.push(decision);
      }
    }
    takeMessages();
    if (kept.length > 0 && dueMs === null) dueMs = nowMs + windowMs;

    const printing = once || (dueMs !== null && nowMs >= dueMs);
    if (printing) {
      await flush(nowMs);
      return 0;
    }

    // While a batch is forming the saved cursor stays where it was: if the monitor is stopped, the next one replays it.
    if (dueMs === null) {
      const text = cursorText(memory);
      if (text !== savedText) {
        await replaceFile(paths.cursor, text);
        savedText = text;
      }
    }
    await pause(passMs);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`monitor: ${shown(error.message)}\n`);
    process.exitCode = 2;
  } else {
    process.stderr.write(`monitor: ${shown(error instanceof Error ? error.message : error)}\n`);
    process.exitCode = 1;
  }
}
