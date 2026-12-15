#!/usr/bin/env node
// monitor: what an orchestrator would otherwise have to ask for, printed when it happens. Zero dependency, Node only.
//
//   node scripts/monitor.mjs [--once] [--threshold <tokens>] [--window <seconds>] [--harness claude-code|none]
//
// It is started in the background; it ENDS at its first batch, and its output wakes the orchestrator, which starts it
// again. Output, one batch in one write, in this order:
//   WATCHER <project> !<change> <verdict> <sha8 | cause | -> <url | ->   a verdict of the forge watcher, for the orchestrator
//   OPENED <name>                                                        a session that appeared in the harness list
//   CLOSED <name>                                                        a session that disappeared from the harness list
//   CONTEXT <n>k (threshold <s>k)                                        added to a batch when the context is above the threshold
//
// What it reads
//   the journal of the forge watcher    <state>/forge-watch/journal.jsonl   only the complete lines added since the last pass
//   the registry of the sessions        <registry>/journal.jsonl            the filters, and the address of the orchestrator
//   the list of the harness             through its adapter, read every 20 seconds (the registry has the same sessions
//                                       with other facts: `launched` and `closed` events by the tool itself)
//   the transcript of the orchestrator  the last call of the main conversation: input + cache read + cache written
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
//                                      prints nothing for that baseline. An invalid cursor gives a warning.
//   monitor/batches.jsonl   appended   one line per batch: { ts, emitted, retained, dropped } (counts by cause)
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

import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

import { appendJsonLine, replaceFile, sayOnce } from './lib/forge-watch-io.mjs';
import { adapterFor } from './lib/harness/index.mjs';
import { readContext } from './lib/harness/claude-code-transcript.mjs';
import {
  TIMING, UsageError, batchLines, batchRecord, contextLine, cursorText, decideSession, decideWatcher, newCursor, readCursor,
  readOptions, registryView, sessionEvents, tally,
} from './lib/monitor-core.mjs';
import { journalPath, parseJournal } from './lib/sessions-core.mjs';
import { statePaths } from './lib/state-dir.mjs';

// ---------------------------------------------------------------------------------------------
// Environment and clock: read here and nowhere else.

const {
  MAGCC_STATE_DIR, XDG_STATE_HOME, HOME, MAGCC_SESSIONS_DIR, MAGCC_SESSIONS_HARNESS_BIN, MAGCC_MONITOR_TEST_POLL_MS: TEST_POLL,
} = process.env;
const { now: clock } = Date;

const READ_MAX = 8 * 1024 * 1024;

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

  // The cursor, or a first pass that arms the monitor at the present end of what it reads.
  const { cursor: found, warning } = readCursor(readTextOrNull(paths.cursor, warn));
  if (warning !== null) warn([warning]);
  let memory = found;
  let savedText = found === null ? null : cursorText(found);
  let lastListMs = Number.NEGATIVE_INFINITY;
  if (memory === null) {
    const { position } = readIncrement(paths.journal, null, { atEnd: true }, warn);
    memory = newCursor({ ident: position['ident'], offset: position['offset'], sessions: readList() });
    savedText = cursorText(memory);
    await replaceFile(paths.cursor, savedText);
    if (once) return 0;
    lastListMs = clock();
  }

  const retained = {};
  const dropped = {};
  const kept = [];
  let dueMs = null;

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
    memory = newCursor({ ident: increment['position']['ident'], offset: increment['position']['offset'], sessions });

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
      if (kept.length > 0 && dueMs === null) dueMs = nowMs + windowMs;
    }

    const printing = once || (dueMs !== null && nowMs >= dueMs);
    if (printing) {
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
        await appendJsonLine(paths.batches, batchRecord({ atMs: nowMs, emitted: lines.length > 0, retained, dropped }));
      }
      await replaceFile(paths.cursor, cursorText(memory));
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
