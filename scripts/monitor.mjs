#!/usr/bin/env node
// monitor: what an orchestrator would otherwise have to ask for, printed when it happens. Zero dependency, Node only.
//
//   node scripts/monitor.mjs [--once] [--threshold <tokens>] [--window <seconds>] [--harness claude-code|none]
//
// It is started in the background; it ENDS at its first batch, and its output wakes the orchestrator, which starts it
// again. Output, one batch in one write, in this order:
//   WATCHER <project> !<change> <verdict> <sha8 | cause | -> <url | ->   a verdict of the forge watcher, for the orchestrator
//   MERGED <project> !<change> <sha8>   instead of WATCHER when an approved change was merged; said ONCE per change, ever
//   REPORT <name> verdict=<verdict>[ change=<project>!<number>][ sha=<sha8>][ integration=<old8>..<merge8>][ detail=<path>]
//                                        a report that a session wrote for the orchestrator (registry `report` line); when it names a
//                                        range of commits, the `diff --stat` of that range follows (see below)
//   CLOSE-REFUSED <name> \u2014 <reason>, ...                              the closure of a session on a `pushed` verdict was refused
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
// A session finishing work or becoming idle while still listed does not trigger a batch. Direct session messages
// and `closable` verdicts do not trigger one either. Without a retained line, the background monitor keeps waiting.
//
// REPORT: only a `report` line whose `to` is a name the orchestrator bore (a report to a launcher is not for it), written in the
// last 24 hours, once per report (key: session id and time of the line, kept in `batches.jsonl`). The fields are the ones the
// registry line carries, in a fixed order; a missing field is left out and a value outside its table is dropped with a warning.
// The range is the integration `{ old, merge }` when there is one, else the change at its SHA (the merge base of the base branch of
// the repository, `baseBranch` of `.orchestrator/repository.json` (default `main`), then the SHA); it is read with git in the worktree
// of the session. Then `  diff --stat:` and one line per file indented by four spaces (the first 40 files, then
// `\u2026 and <n> more file(s)`, then the totals line), or `  diff --stat: unavailable` when the range cannot be read.
//
// Closure on a `pushed` verdict: when the newest verdict of an open session that the orchestrator launched (its `launcherSessionId`
// is in the lineage of the orchestrator) is `pushed`, recorded by that session within the last 24 hours and not older than a `closed`
// line, the monitor runs `sessions.mjs close <name> --session-id <id> --work-pushed --json`. That close stops the session and deletes
// nothing, and its own guards (clean worktree, every commit on the remote) decide. The attempt is reserved BEFORE it runs, by `mkdir` of
// `monitor/closures/<sha256 of "<session id>|<ts of the verdict line>">`: two monitors, or a replay, never run it twice for one verdict.
// A success prints nothing. A refusal for transient reasons only (`session-active`, `state-unreadable`, `facts-unreadable`: the session is
// still finishing its turn) does not consume the closure: it is tried again every 30 seconds for 10 minutes after the first try, with no
// line (the state is `monitor/closures/<hash>.retry`). A durable refusal, or the end of the 10 minutes, prints one `CLOSE-REFUSED` line,
// once. A session that worked again since the verdict (a `working` or `blocked` state line, or a report, newer than it) is not closed.
// A registry with a line that cannot be read closes nothing. Only `pushed` closes: a report, even a clean one, never does.
//
// State (see lib/state-dir.mjs; the folder 0700, the files 0600)
//   monitor/cursor.json     replaced   where the last pass stopped. With no valid cursor, the monitor starts at the end
//                                      of the watcher journal and uses the current session list as its baseline. It
//                                      prints nothing for that baseline (the messages sources replay the last 24 hours, once
//                                      each). An invalid cursor gives a warning. It also holds the position in the questions
//                                      file and in the thread, and the deliveries being tried.
//   monitor/closures/<hash> created    one empty folder per closure that was tried and is consumed (the reservation)
//   monitor/closures/<hash>.retry  replaced  `{ first, last }`: a closure waiting for a retry (its folder is released meanwhile)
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
// `<program> --id <id> --json` in place of `sessions.mjs deliver --id <id> --json` (judges). MAGCC_MONITOR_TEST_CLOSE (a program) is run
// as `<program> close <name> --session-id <id> --work-pushed --json` in place of `sessions.mjs` (judges).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { readRepositoryConfig } from './lib/forge-config-io.mjs';
import { appendJsonLine, replaceFile, sayOnce } from './lib/forge-watch-io.mjs';
import { adapterFor } from './lib/harness/index.mjs';
import { readContext } from './lib/harness/claude-code-transcript.mjs';
import {
  CLOSE_RETRY, TIMING, UsageError, batchLines, batchRecord, closeArgv, closeKind, closeOutcome, closureReservation, contextLine, cursorText, decideClosures, decideQuestions,
  decideReports, decideSession, decideThreadLine, decideWatcher, deliveryDue, deliveryExpired, deliveryFailed, deliveryOutcome, diffStatLines,
  newCursor, pendingDelivery, readCursor, readOptions, registryView, seenKeys, sessionEvents, tally,
} from './lib/monitor-core.mjs';
import { parseLines } from './lib/questions-core.mjs';
import { chooseBase } from './lib/provision-core.mjs';
import { journalPath, parseJournal } from './lib/sessions-core.mjs';
import { statePaths } from './lib/state-dir.mjs';
import { readSince, threadPaths } from './lib/thread-io.mjs';

// ---------------------------------------------------------------------------------------------
// Environment and clock: read here and nowhere else.

const {
  MAGCC_STATE_DIR, XDG_STATE_HOME, HOME, MAGCC_SESSIONS_DIR, MAGCC_SESSIONS_HARNESS_BIN, MAGCC_MONITOR_TEST_POLL_MS: TEST_POLL,
  MAGCC_MONITOR_TEST_NOW: TEST_NOW, MAGCC_MONITOR_TEST_DELIVER: TEST_DELIVER, MAGCC_MONITOR_TEST_CLOSE: TEST_CLOSE,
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

function execute(argv, { timeout = 60_000 } = {}) {
  const [program, ...args] = argv;
  const r = spawnSync(program, args, { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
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
// The range of a report: read with git, in the worktree of the session

const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const HEX_RE = /^[0-9a-f]{7,64}$/;

/** The standard output of a git call in a folder, `null` when it fails. */
function gitText(dir, args) {
  const r = execute(['git', '-C', dir, ...args], { timeout: 30_000 });
  return r.code === 0 ? r.out : null;
}

/** The base branch of a repository: `baseBranch` of its repository file, else `main`; `null` when the file is broken or the name unsafe. */
function baseBranchOf(repo) {
  const { config, error } = readRepositoryConfig(repo);
  if (error !== undefined) return null;
  const { base } = chooseBase({ configured: config['baseBranch'] });
  return BRANCH_RE.test(base) ? base : null;
}

/**
 * The text of `git diff --stat` for the range of a report, `null` when it cannot be read (no worktree, no commit, no base branch).
 * An integration is the diff between its two commits; a change at its SHA is the diff from the merge base of the base branch to the SHA.
 */
function readDiffStat(range, launch) {
  const dir = [launch?.['worktree'], launch?.['repo']].find((path) => typeof path === 'string' && isAbsolute(path));
  if (dir === undefined) return null;
  const stat = (from, to) => gitText(dir, ['diff', '--no-color', '--no-ext-diff', '--stat=160', from, to, '--']);
  if (range['kind'] === 'integration') return stat(range['old'], range['merge']);
  const base = baseBranchOf(typeof launch['repo'] === 'string' && isAbsolute(launch['repo']) ? launch['repo'] : dir);
  if (base === null) return null;
  for (const candidate of [`origin/${base}`, base]) {
    const found = gitText(dir, ['merge-base', candidate, range['head']])?.trim();
    if (found && HEX_RE.test(found)) return stat(found, range['head']);
  }
  return null;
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

  /** One try of the closure of the work of a session: the program that the judges give, else `sessions.mjs close ... --work-pushed`. */
  const tryClosure = (candidate) => {
    const argv0 = TEST_CLOSE ? [TEST_CLOSE, ...closeArgv(candidate)] : [process.execPath, SESSIONS_SCRIPT, ...closeArgv(candidate)];
    return execute(argv0, { timeout: 120_000 });
  };

  /**
   * Keeps a decision that a source claimed: its key is printed once, here and in every later batch.
   * `false` when it was claimed before.
   */
  const keep = (decision) => {
    const printed = knownKeys();
    if (typeof decision['key'] === 'string') {
      if (printed.has(decision['key'])) return false;
      printed.add(decision['key']);
    }
    tally(retained, decision['cause']);
    kept.push(decision);
    return true;
  };

  /**
   * The registry as a source: the reports addressed to the orchestrator (REPORT and its `diff --stat`), and the closure of the sessions
   * whose newest verdict is `pushed`. Read when the file changed since the last pass, or while a closure waits for a retry. A closure is
   * RESERVED (a folder, made by `mkdir`, named after the hash of the session and the time of its verdict) before it runs, so that two
   * monitors never run it twice; a registry with a line that cannot be read closes nothing.
   *
   * A refusal for transient reasons only (the session is still finishing its turn) does not consume the closure: the reservation is
   * released and `<hash>.retry` (`{ first, last }`, in milliseconds) says when it was first tried and last tried. It is tried again
   * every `CLOSE_RETRY.everyMs` for `CLOSE_RETRY.maxMs` after the first try, with no line; a success, a durable refusal or the end of
   * that time consumes the closure, and the refusals say one line.
   */
  let registryStamp = null;
  const closuresFolder = join(dirname(paths.batches), 'closures');
  const retryFileOf = (hash) => join(closuresFolder, `${hash}.retry`);
  const retryFiles = () => {
    try {
      return readdirSync(closuresFolder).filter((file) => file.endsWith('.retry'));
    } catch {
      return [];
    }
  };
  const readRetry = (file) => {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      return Number.isFinite(value?.first) && Number.isFinite(value?.last) ? { first: value.first, last: value.last } : null;
    } catch {
      return null;
    }
  };
  const takeRegistry = () => {
    let stamp = null;
    try {
      const info = statSync(registryFile);
      stamp = `${info.size}:${info.mtimeMs}`;
    } catch { /* No registry: read below, which says nothing for a missing file. */ }
    if (stamp !== null && stamp === registryStamp && retryFiles().length === 0) return;
    const text = readTextOrNull(registryFile, warn);
    registryStamp = stamp;
    if (text === null) return;
    const { entries, warnings } = parseJournal(text);
    warn(warnings);
    const nowMs = messageClock();
    const reports = decideReports({ entries, nowMs, seen: knownKeys() });
    warn(reports.warnings);
    for (const decision of reports.decisions) {
      const { range, launch, ...item } = decision;
      if (!knownKeys().has(item['key'])) {
        const stat = range === null ? undefined : readDiffStat(range, launch);
        keep({ ...item, lines: [item['line'], ...(stat === undefined ? [] : diffStatLines(stat))] });
      }
    }
    if (warnings.length > 0) return;
    const { candidates, warnings: closureWarnings } = decideClosures({ entries, nowMs });
    warn(closureWarnings);
    const waiting = new Set();
    for (const candidate of candidates) {
      const hash = createHash('sha256').update(closureReservation(candidate)).digest('hex');
      const retry = readRetry(retryFileOf(hash));
      if (retry !== null) waiting.add(hash);
      if (retry !== null && nowMs - retry.last < CLOSE_RETRY.everyMs) continue;
      try {
        mkdirSync(closuresFolder, { recursive: true, mode: 0o700 });
        mkdirSync(join(closuresFolder, hash), { mode: 0o700 });
      } catch (error) {
        if (error['code'] !== 'EEXIST') warn([`warning: the closure of ${shown(candidate['name'])} cannot be reserved (${shown(error['code'] ?? error['message'])}), not run`]);
        continue;
      }
      const result = tryClosure(candidate);
      const first = retry?.first ?? nowMs;
      if (closeKind(result) === 'transient' && nowMs - first < CLOSE_RETRY.maxMs) {
        // Not yet: the closure is not consumed. The retry state is written before the reservation is released.
        try {
          writeFileSync(retryFileOf(hash), `${JSON.stringify({ first, last: nowMs })}\n`, { mode: 0o600 });
          rmSync(join(closuresFolder, hash), { recursive: true });
          waiting.add(hash);
        } catch (error) {
          warn([`warning: the closure of ${shown(candidate['name'])} cannot be kept for a retry (${shown(error['code'] ?? error['message'])}), not run again`]);
        }
        continue;
      }
      rmSync(retryFileOf(hash), { force: true });
      waiting.delete(hash);
      const refusal = closeOutcome(candidate, result);
      if (refusal !== null) keep(refusal);
    }
    // A retry of a session that is no longer a candidate (closed meanwhile, a newer verdict) has nothing left to wait for.
    for (const file of retryFiles()) if (!waiting.has(file.slice(0, -'.retry'.length))) rmSync(join(closuresFolder, file), { force: true });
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
      takeRegistry();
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
        if (decision['keep']) {
          // A merge is said once per change (MERGED carries a key): the same line again, in this pass or a later one, is left out.
          if (!keep(decision)) tally(dropped, `${decision['cause']}.already-said`);
        } else {
          tally(dropped, decision['cause']);
        }
      }
    }
    takeMessages();
    takeRegistry();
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
