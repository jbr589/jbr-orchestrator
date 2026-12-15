// monitor-core.mjs: the PURE core of the monitor (scripts/monitor.mjs).
//
// No disk, no sub-process, no clock: the time, the text of the files and the answers of the harness are arguments.
// What touches the machine lives in `scripts/monitor.mjs`. Judges: `test/monitor.test.mjs`.
//
// The monitor watches what the orchestrator would otherwise have to ask for, and ends at its FIRST batch: its output
// wakes the orchestrator, which starts it again. This module holds the options, the cursor, the decisions (what is
// said, what is left out, and why) and the lines of a batch.
//
// Closed vocabularies: a value outside a table is never cast in silence. It is dropped (or replaced by a documented
// default) and a whole `warning: ...` line is given back for the caller to print.

import { parseArgs } from 'node:util';

import { oneLine, readJournalLine, verdictDetail } from './forge-watch-core.mjs';
import { formatK } from './overview-core.mjs';
import { orchestratorAddress } from './sessions-core.mjs';

/** Where the list of sessions comes from. */
export const HARNESSES = Object.freeze(['claude-code', 'none']);
export const DEFAULTS = Object.freeze({ thresholdTokens: 200_000, windowSeconds: 45 });
/** Time in milliseconds. */
export const TIMING = Object.freeze({ listEveryMs: 20_000, passMs: 5_000, closedFreshMs: 60_000, closedSkewMs: 20_000 });
export const WINDOW_MAX_SECONDS = 120;
const CURSOR_SCHEMA = 1;

/** A bad command line: the message goes to stderr after `monitor: `, and the exit code is 2. */
export class UsageError extends Error {}

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';

// ---------------------------------------------------------------------------------------------
// Options

/** `monitor [--once] [--threshold <tokens>] [--window <seconds>] [--harness claude-code|none]` -> the options. */
export function readOptions(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { once: { type: 'boolean' }, threshold: { type: 'string' }, window: { type: 'string' }, harness: { type: 'string' } },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'bad arguments');
  }
  const { values, positionals } = parsed;
  if (positionals.length > 0) throw new UsageError(`unexpected argument ${JSON.stringify(positionals[0])}`);
  let thresholdTokens = DEFAULTS.thresholdTokens;
  if (values['threshold'] !== undefined) {
    const text = values['threshold'];
    thresholdTokens = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(thresholdTokens)) throw new UsageError('--threshold needs a whole number of tokens, 0 or more');
  }
  let windowSeconds = DEFAULTS.windowSeconds;
  if (values['window'] !== undefined) {
    const text = values['window'];
    windowSeconds = Number(text);
    if (!/^\d+(\.\d+)?$/.test(text) || !Number.isFinite(windowSeconds) || windowSeconds > WINDOW_MAX_SECONDS) {
      throw new UsageError(`--window needs a number of seconds from 0 to ${WINDOW_MAX_SECONDS}`);
    }
  }
  const harness = values['harness'] ?? 'claude-code';
  if (!HARNESSES.includes(harness)) throw new UsageError(`--harness needs one of: ${HARNESSES.join(', ')}`);
  return { once: values['once'] === true, thresholdTokens, windowMs: windowSeconds * 1000, harness };
}

// ---------------------------------------------------------------------------------------------
// The cursor: where the last pass stopped

/** The cursor of a first pass: the position in the journal and the sessions known (`null` when the list is unknown). */
export function newCursor({ ident = null, offset = 0, sessions = null } = {}) {
  return { v: CURSOR_SCHEMA, journal: { ident, offset }, sessions };
}

const isSession = (value) => isObj(value) && isStr(value['sessionId']) && value['sessionId'] !== '' && isStr(value['name']);

/**
 * The text of the cursor file (or `null` when there is none) -> `{ cursor, warning }`. A file that is not a valid cursor
 * gives `cursor: null` and a warning: the monitor arms itself again at the present end of what it reads.
 */
export function readCursor(text) {
  if (text === null || text === undefined) return { cursor: null, warning: null };
  const bad = (reason) => ({ cursor: null, warning: `warning: cursor.json: ${reason}, the monitor arms itself again` });
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return bad('not JSON');
  }
  if (!isObj(parsed) || parsed['v'] !== CURSOR_SCHEMA) return bad('not a cursor of this version');
  const { journal, sessions } = parsed;
  const position = isObj(journal)
    && (journal['ident'] === null || isStr(journal['ident']))
    && Number.isSafeInteger(journal['offset']) && journal['offset'] >= 0;
  if (!position) return bad('the position in the journal is not valid');
  if (sessions !== null && !(Array.isArray(sessions) && sessions.every(isSession))) return bad('the list of sessions is not valid');
  return {
    cursor: newCursor({
      ident: journal['ident'],
      offset: journal['offset'],
      sessions: sessions === null ? null : sessions.map(({ sessionId, name }) => ({ sessionId, name })),
    }),
    warning: null,
  };
}

export const cursorText = (cursor) => `${JSON.stringify(cursor)}\n`;

// ---------------------------------------------------------------------------------------------
// The sessions of the harness

/**
 * The sessions that came into the list and that left it, from the list known (`null`: not known, nothing is said) and
 * the list read now. `OPENED` first, then `CLOSED`, each in the order of its list.
 */
export function sessionEvents(previous, current) {
  if (!Array.isArray(previous)) return [];
  const before = new Set(previous.map((session) => session['sessionId']));
  const after = new Set(current.map((session) => session['sessionId']));
  return [
    ...current.filter((session) => !before.has(session['sessionId'])).map(({ sessionId, name }) => ({ type: 'OPENED', sessionId, name })),
    ...previous.filter((session) => !after.has(session['sessionId'])).map(({ sessionId, name }) => ({ type: 'CLOSED', sessionId, name })),
  ];
}

// ---------------------------------------------------------------------------------------------
// The registry of the sessions

/** What the filters need from the registry entries: the address of the orchestrator, the launches, the closes. */
export function registryView(entries) {
  const list = Array.isArray(entries) ? entries : [];
  return {
    orchestrator: orchestratorAddress(list),
    launched: list.filter((entry) => entry['event'] === 'launched'),
    closed: list.filter((entry) => entry['event'] === 'closed'),
  };
}

/** Does a registry entry speak of that session? By `sessionId`, else (an entry with none) by the short `ref`. */
function speaksOf(entry, sessionId) {
  if (isStr(entry['sessionId']) && entry['sessionId'] !== '') return entry['sessionId'] === sessionId;
  return isStr(entry['ref']) && entry['ref'] !== '' && entry['ref'] === sessionId.slice(0, 8);
}

/**
 * What to do with a session event: `{ cause, keep, group, line }`.
 *   OPENED  left out for a session that the registry says it launched
 *   CLOSED  left out for a session that the registry closed less than 60 s ago (a close may be written a little after
 *           the harness stops listing the session: up to 20 s of skew is allowed)
 * Without a registry (`view` is `null`) nothing is left out.
 */
export function decideSession(event, view, nowMs) {
  const { type, sessionId, name } = event;
  const kept = { cause: type, keep: true, group: type, line: oneLine(`${type} ${name}`) };
  if (view === null) return kept;
  if (type === 'OPENED') {
    return view['launched'].some((entry) => speaksOf(entry, sessionId)) ? { cause: 'OPENED.launched-by-tool', keep: false } : kept;
  }
  const byTool = view['closed'].some((entry) => {
    const age = nowMs - Date.parse(entry['ts']);
    return speaksOf(entry, sessionId) && age >= -TIMING.closedSkewMs && age < TIMING.closedFreshMs;
  });
  return byTool ? { cause: 'CLOSED.closed-by-tool', keep: false } : kept;
}

// ---------------------------------------------------------------------------------------------
// The journal of the forge watcher

/**
 * One line of the journal of the forge watcher -> `{ decision, warnings }` (`decision` is `null` for a blank line).
 * A line that is not a valid verdict is dropped with a warning. A verdict for another subscriber than the orchestrator
 * is left out. Without a registry, or when it names no orchestrator, every verdict is kept: a wake-up too many is better
 * than a verdict lost.
 */
export function decideWatcher(line, view) {
  const { value, warnings } = readJournalLine(line);
  if (value === null) return { decision: warnings.length > 0 ? { cause: 'WATCHER.invalid', keep: false } : null, warnings };
  const address = view === null ? null : view['orchestrator'];
  if (address !== null && value['subscriber'] !== address['name']) return { decision: { cause: 'WATCHER.other-subscriber', keep: false }, warnings };
  const { project, change, verdict, url } = value;
  return {
    decision: {
      cause: `WATCHER.${verdict}`,
      keep: true,
      group: 'WATCHER',
      line: oneLine(`WATCHER ${project} !${change} ${verdict} ${verdictDetail(value)} ${url ?? '-'}`),
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------
// The batch

/** The lines of a batch (the ones that were kept): the watcher first, then OPENED, then CLOSED. */
export function batchLines(kept) {
  return ['WATCHER', 'OPENED', 'CLOSED'].flatMap((group) => kept.filter((item) => item['group'] === group).map((item) => item['line']));
}

/** Adds one to the count of a cause. */
export function tally(counts, cause) {
  counts[cause] = (counts[cause] ?? 0) + 1;
}

/** `CONTEXT <n>k (threshold <s>k)` when the context is strictly above the threshold, else `null`. */
export function contextLine(tokens, thresholdTokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= thresholdTokens) return null;
  return `CONTEXT ${formatK(tokens)} (threshold ${formatK(thresholdTokens)})`;
}

/** The record of a batch in `batches.jsonl`: what was kept and what was left out, by cause. */
export function batchRecord({ atMs, emitted, retained, dropped }) {
  return { ts: new Date(atMs).toISOString(), emitted, retained, dropped };
}
