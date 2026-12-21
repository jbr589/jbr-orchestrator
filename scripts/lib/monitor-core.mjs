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
import { deliveryRecipients } from './message-core.mjs';
import { formatK } from './overview-core.mjs';
import { questionKey, questionList } from './questions-core.mjs';
import { orchestratorAddress } from './sessions-core.mjs';
import { addressNames } from './thread-identity.mjs';

/** Where the list of sessions comes from. */
export const HARNESSES = Object.freeze(['claude-code', 'none']);
export const DEFAULTS = Object.freeze({ thresholdTokens: 200_000, windowSeconds: 45 });
/** Time in milliseconds. */
export const TIMING = Object.freeze({ listEveryMs: 20_000, passMs: 5_000, closedFreshMs: 60_000, closedSkewMs: 20_000 });
export const WINDOW_MAX_SECONDS = 120;
/** The messages sources: what is replayed when there is no cursor, when a delivery is given up, and the pause between two tries. */
export const MESSAGES = Object.freeze({ replayMs: 24 * 60 * 60 * 1000, giveUpMs: 30 * 60 * 1000, retryMs: 30_000, textMax: 240 });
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

/**
 * The cursor of a first pass: the position in the journal and the sessions known (`null` when the list is unknown). Three more
 * members belong to the sources of the messages: `asked` (the position in the file of the questions, `null` for its start),
 * `thread` (the position in the thread, `null` for its oldest line) and `pending` (the deliveries still being tried).
 */
export function newCursor({ ident = null, offset = 0, sessions = null, asked = null, thread = null, pending = [] } = {}) {
  return { v: CURSOR_SCHEMA, journal: { ident, offset }, sessions, asked, thread, pending };
}

const validPosition = (value, key) => value === null || (isObj(value) && isStr(value[key]) && Number.isSafeInteger(value['offset']) && value['offset'] >= 0);
const validPending = (item) => isObj(item) && isStr(item['id']) && isStr(item['ts']) && Number.isFinite(Date.parse(item['ts']))
  && Array.isArray(item['to']) && item['to'].every(isStr) && (item['last'] === null || Number.isFinite(item['last']));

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
  // The members of the messages sources are optional: a cursor written before they existed is still valid.
  const asked = parsed['asked'] ?? null;
  const thread = parsed['thread'] ?? null;
  const pending = parsed['pending'] ?? [];
  if (!validPosition(asked, 'ident')) return bad('the position in the questions file is not valid');
  if (!validPosition(thread, 'identity')) return bad('the position in the thread is not valid');
  if (!(Array.isArray(pending) && pending.every(validPending))) return bad('the list of deliveries is not valid');
  return {
    cursor: newCursor({
      ident: journal['ident'],
      offset: journal['offset'],
      sessions: sessions === null ? null : sessions.map(({ sessionId, name }) => ({ sessionId, name })),
      asked: asked === null ? null : { ident: asked['ident'], offset: asked['offset'] },
      thread: thread === null ? null : { identity: thread['identity'], offset: thread['offset'] },
      pending: pending.map(({ id, ts, to, last }) => ({ id, ts, to: [...to], last })),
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
  const detail = verdictDetail(value);
  const message = verdict === 'merged' && value.action === 'arm'
    ? `MERGED ${project} !${change} ${detail}`
    : `WATCHER ${project} !${change} ${verdict} ${detail} ${url ?? '-'}`;
  return {
    decision: {
      cause: `WATCHER.${verdict}`,
      keep: true,
      group: 'WATCHER',
      line: oneLine(message),
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------
// The batch

/** The lines of a batch (the ones that were kept): the watcher first, then OPENED, CLOSED, and the messages sources. */
export function batchLines(kept) {
  return ['WATCHER', 'OPENED', 'CLOSED', 'QUESTION', 'MESSAGE', 'SIGNAL', 'DELIVERY-FAILED'].flatMap((group) => kept.filter((item) => item['group'] === group).map((item) => item['line']));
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

/**
 * The record of a batch in `batches.jsonl`: what was kept and what was left out, by cause. `seen` (only when there is one) lists
 * the keys of the entries of the messages sources that the batch printed: what a monitor that starts again does not print twice.
 */
export function batchRecord({ atMs, emitted, retained, dropped, seen = [] }) {
  const record = { ts: new Date(atMs).toISOString(), emitted, retained, dropped };
  if (seen.length > 0) record['seen'] = seen;
  return record;
}

/** The keys that the batches of `batches.jsonl` printed (the text of the file; a line that is not a batch says nothing). */
export function seenKeys(text) {
  const keys = new Set();
  if (!isStr(text)) return keys;
  for (const raw of text.split('\n')) {
    let value;
    try { value = JSON.parse(raw); } catch { continue; }
    if (isObj(value) && Array.isArray(value['seen'])) for (const key of value['seen']) if (isStr(key)) keys.add(key);
  }
  return keys;
}

// ---------------------------------------------------------------------------------------------
// The messages sources: questions, the thread, the deliveries

const flat = (text) => oneLine(text).replace(/\s+/g, ' ').trim();
const shorten = (text) => {
  const letters = Array.from(flat(text));
  return letters.length > MESSAGES.textMax ? `${letters.slice(0, MESSAGES.textMax - 1).join('')}\u2026` : letters.join('');
};

const recent = (ts, nowMs) => Number.isFinite(Date.parse(ts)) && nowMs - Date.parse(ts) < MESSAGES.replayMs;

/**
 * `QUESTION <name> \u2014 <header>` for each question that nobody answered, asked by an open session that the tool launched (never the
 * orchestrator), in the last 24 hours, and not printed yet (`seen` holds the keys). `askedLines` is what is new in the questions file.
 */
export function decideQuestions({ askedLines, answeredLines, entries, nowMs, seen }) {
  const decisions = [];
  for (const item of questionList({ askedLines, answeredLines, entries }).reverse()) {
    const key = questionKey(item);
    if (!recent(item.ts, nowMs) || seen.has(key)) continue;
    decisions.push({ cause: 'QUESTION', keep: true, group: 'QUESTION', key, line: `QUESTION ${shorten(item['name'])} \u2014 ${shorten(item.header)}` });
  }
  return decisions;
}

/**
 * One line of the thread -> a decision, or `null`:
 *   MESSAGE <from> (<name>) <id> \u2014 <text>   a MESSAGE whose recipients include S0
 *   SIGNAL <kind> <from> (<name>) <id>          a BLOCKED or ERROR written by the model (a BLOCKED that a report wrote is not one)
 * Lines older than 24 hours, and lines already printed, give `null`.
 */
export function decideThreadLine(record, { entries, nowMs, seen }) {
  if (!isObj(record) || !recent(record['ts'], nowMs) || seen.has(`m:${record['id']}`) || seen.has(`s:${record['id']}`)) return null;
  const names = addressNames(entries);
  const who = `${record['from']} (${shorten(names[record['from']] ?? '?')})`;
  if (record['kind'] === 'MESSAGE' && Array.isArray(record['to']) && record['to'].includes('S0')) {
    return { cause: 'MESSAGE', keep: true, group: 'MESSAGE', key: `m:${record['id']}`, line: `MESSAGE ${who} ${record['id']} \u2014 ${shorten(record['body'] ?? '')}` };
  }
  if (record['writer'] === 'model' && (record['kind'] === 'BLOCKED' || record['kind'] === 'ERROR')) {
    return { cause: 'SIGNAL', keep: true, group: 'SIGNAL', key: `s:${record['id']}`, line: `SIGNAL ${record['kind']} ${who} ${record['id']}` };
  }
  return null;
}

/**
 * The delivery to start for a MESSAGE of the thread: `{ id, ts, to, last }` for its open OpenCode recipients, or `null` when it has
 * none, is older than 24 hours, or was given up already (a `DELIVERY-FAILED` line was printed for each of them).
 */
export function pendingDelivery(record, { entries, nowMs, seen }) {
  if (!isObj(record) || record['kind'] !== 'MESSAGE' || !recent(record['ts'], nowMs)) return null;
  const to = deliveryRecipients(record, entries).filter(({ session }) => session !== null).map(({ address }) => address);
  if (to.length === 0 || to.every((address) => seen.has(`d:${record['id']}:${address}`))) return null;
  return { id: record['id'], ts: record['ts'], to, last: null };
}

/** May this delivery be tried now? Not twice within 30 seconds of the clock. */
export const deliveryDue = (item, nowMs) => item['last'] === null || nowMs - item['last'] >= MESSAGES.retryMs;

/**
 * The outcome of one try of `sessions.mjs deliver --id <id> --json` -> `{ failed }`, the addresses still not reached. Exit 0 means
 * all reached; otherwise the addresses that the answer lists as not delivered (an answer that cannot be read: all of them).
 */
export function deliveryOutcome(item, { code, out }) {
  if (code === 0) return { failed: [] };
  let results = null;
  try { results = JSON.parse(out)?.['results']; } catch { /* The answer is not JSON: every address stays failed. */ }
  if (!Array.isArray(results)) return { failed: [...item['to']] };
  const failed = results.filter((result) => isObj(result) && result['delivered'] !== true && result['reason'] !== 'already-delivered').map((result) => result['address']).filter(isStr);
  return { failed: failed.length > 0 ? failed : [...item['to']] };
}

/** Is it time to give up the delivery? 30 minutes after the message. */
export const deliveryExpired = (item, nowMs) => nowMs - Date.parse(item['ts']) >= MESSAGES.giveUpMs;

/** The decision for an address that could not be reached: `DELIVERY-FAILED <address> <id>`. */
export const deliveryFailed = (address, id) => ({
  cause: 'DELIVERY-FAILED', keep: true, group: 'DELIVERY-FAILED', key: `d:${id}:${address}`, line: `DELIVERY-FAILED ${address} ${id}`,
});
