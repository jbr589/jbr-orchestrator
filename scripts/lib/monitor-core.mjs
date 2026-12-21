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

import { parseArgs, stripVTControlCharacters } from 'node:util';

import { oneLine, readJournalLine, verdictDetail } from './forge-watch-core.mjs';
import { deliveryRecipients } from './message-core.mjs';
import { formatK } from './overview-core.mjs';
import { questionKey, questionList } from './questions-core.mjs';
import { VERDICTS as REPORT_VERDICTS } from './report-core.mjs';
import { orchestratorAddress } from './sessions-core.mjs';
import { addressNames, orchestratorOf } from './thread-identity.mjs';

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
  const merged = verdict === 'merged' && value.action === 'arm';
  const message = merged
    ? `MERGED ${project} !${change} ${detail}`
    : `WATCHER ${project} !${change} ${verdict} ${detail} ${url ?? '-'}`;
  return {
    decision: {
      cause: `WATCHER.${verdict}`,
      keep: true,
      group: 'WATCHER',
      // A merge is said once for a change, however many times the journal of the watcher says it.
      ...(merged ? { key: `g:${oneLine(project)}!${change}` } : {}),
      line: oneLine(message),
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------
// The batch

/** The group order of a batch. */
const GROUPS = Object.freeze(['WATCHER', 'REPORT', 'CLOSE-REFUSED', 'OPENED', 'CLOSED', 'QUESTION', 'MESSAGE', 'SIGNAL', 'DELIVERY-FAILED']);

/**
 * The lines of a batch (the ones that were kept): the watcher (and MERGED) first, then REPORT, CLOSE-REFUSED, OPENED, CLOSED, and the
 * messages sources. An item has one `line`, or `lines` when it goes on over several (a REPORT and its `diff --stat`).
 */
export function batchLines(kept) {
  return GROUPS.flatMap((group) => kept.filter((item) => item['group'] === group).flatMap((item) => (Array.isArray(item['lines']) ? item['lines'] : [item['line']])));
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

// ---------------------------------------------------------------------------------------------
// The reports of the sessions: REPORT, and the bound of its `diff --stat`

const SHA_RE = /^[0-9a-f]{7,64}$/;
const DIFF_FILES_MAX = 40;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const isSha = (value) => isStr(value) && SHA_RE.test(value);
const isChange = (value) => isObj(value) && isStr(value['project']) && value['project'] !== '' && Number.isSafeInteger(value['number']) && value['number'] > 0;
const isIntegration = (value) => isObj(value) && isSha(value['old']) && isSha(value['merge']);

/**
 * The range of commits that a report names: the integration (`{ old, merge }`) wins, else the change at its SHA (`{ kind: 'change',
 * head }`: the caller takes the merge base of the base branch and the SHA), else `null`. A value that is not a SHA is nothing, never a throw.
 */
export function reportRange(fields) {
  if (!isObj(fields)) return null;
  const { integration, change, sha } = fields;
  if (isIntegration(integration)) return { kind: 'integration', old: integration['old'], merge: integration['merge'] };
  if (isChange(change) && isSha(sha)) return { kind: 'change', head: sha };
  return null;
}

/**
 * The text of `git diff --stat` -> the lines to print: the first `maxFiles` file lines (the leading space of git dropped, control
 * characters removed), `\u2026 and <n> more file(s)` when some were left out, then the totals line. Nothing for an empty text.
 */
export function boundDiffStat(text, { maxFiles = DIFF_FILES_MAX } = {}) {
  if (!isStr(text)) return [];
  const lines = stripVTControlCharacters(text).split('\n').map((line) => line.replace(CONTROL_RE, '').replace(/^ /, '').trimEnd()).filter((line) => line.trim() !== '');
  if (lines.length === 0) return [];
  const hasTotals = /^\d+ files? changed/.test(lines.at(-1));
  const totals = hasTotals ? [lines.at(-1)] : [];
  const files = hasTotals ? lines.slice(0, -1) : lines;
  const kept = files.slice(0, maxFiles);
  const left = files.length - kept.length;
  return [...kept, ...(left > 0 ? [`\u2026 and ${left} more file(s)`] : []), ...totals];
}

/** The lines under a REPORT: `  diff --stat:` and the bound stat indented by four spaces, or `unavailable` when the range was not read (`null`). */
export function diffStatLines(text) {
  if (text === null || text === undefined) return ['  diff --stat: unavailable'];
  const lines = boundDiffStat(text);
  return lines.length === 0 ? ['  diff --stat: empty'] : ['  diff --stat:', ...lines.map((line) => `    ${line}`)];
}

const reportName = (value) => flat(isStr(value) ? value : '?');

/** The facts of a `report` line that a REPORT prints. A value outside its table is dropped with a warning, never cast. */
function reportFacts(entry, warnings) {
  const facts = {};
  let verdict = entry['verdict'];
  if (verdict === undefined && isStr(entry['summary'])) verdict = /^Verdict: (\S+)$/.exec(entry['summary'])?.[1];
  if (verdict !== undefined) {
    if (isStr(verdict) && REPORT_VERDICTS.includes(verdict)) facts['verdict'] = verdict;
    else warnings.push(`warning: registry: report verdict ${JSON.stringify(verdict)} is not in the table (${REPORT_VERDICTS.join('|')}), dropped`);
  }
  if (entry['change'] !== undefined) {
    if (isChange(entry['change'])) facts['change'] = { project: entry['change']['project'], number: entry['change']['number'] };
    else warnings.push('warning: registry: report change is not { project, number }, dropped');
  }
  if (entry['sha'] !== undefined) {
    if (isSha(entry['sha'])) facts['sha'] = entry['sha'];
    else warnings.push('warning: registry: report sha is not a SHA, dropped');
  }
  if (entry['integration'] !== undefined) {
    if (isIntegration(entry['integration'])) facts['integration'] = { old: entry['integration']['old'], merge: entry['integration']['merge'] };
    else warnings.push('warning: registry: report integration is not { old, merge } made of SHAs, dropped');
  }
  if (isStr(entry['detail']) && entry['detail'] !== '') facts['detail'] = entry['detail'];
  return facts;
}

/** `REPORT <name> verdict=<verdict>[ change=<project>!<number>][ sha=<8>][ integration=<old8>..<merge8>][ detail=<path>]`, in that order. */
export function reportLine(name, facts) {
  const parts = [`REPORT ${reportName(name)}`];
  if (facts['verdict']) parts.push(`verdict=${facts['verdict']}`);
  if (facts['change']) parts.push(`change=${flat(facts['change']['project'])}!${facts['change']['number']}`);
  if (facts['sha']) parts.push(`sha=${facts['sha'].slice(0, 8)}`);
  if (facts['integration']) parts.push(`integration=${facts['integration']['old'].slice(0, 8)}..${facts['integration']['merge'].slice(0, 8)}`);
  if (facts['detail']) parts.push(`detail=${flat(facts['detail'])}`);
  return parts.join(' ');
}

/** The last `launched` line that speaks of a session: by `sessionId`, else by name. */
function launchOf(entries, report) {
  const byId = isStr(report['sessionId']) && report['sessionId'] !== '';
  return entries.findLast((entry) => entry['event'] === 'launched' && (byId ? entry['sessionId'] === report['sessionId'] : isStr(report['name']) && entry['name'] === report['name'])) ?? null;
}

/**
 * The reports that the orchestrator has to be told, from the registry entries: a `report` line whose `to` is a name the orchestrator
 * bore (a report to a launcher is not for it), written in the last 24 hours, not printed yet (`seen` holds the keys). Returns
 * `{ decisions, warnings }`; a decision carries the `range` to read and the `launch` (worktree and repository) to read it in.
 */
export function decideReports({ entries, nowMs, seen }) {
  const warnings = [];
  const decisions = [];
  const list = Array.isArray(entries) ? entries : [];
  const names = new Set(list.filter((entry) => isObj(entry) && entry['event'] === 'orchestrator' && isStr(entry['name']) && entry['name'] !== '').map((entry) => entry['name']));
  for (const entry of list) {
    if (!isObj(entry) || entry['event'] !== 'report' || !isStr(entry['to']) || !names.has(entry['to']) || !recent(entry['ts'], nowMs)) continue;
    const key = `r:${isStr(entry['sessionId']) && entry['sessionId'] !== '' ? entry['sessionId'] : reportName(entry['name'])}|${entry['ts']}`;
    if (seen.has(key)) continue;
    const facts = reportFacts(entry, warnings);
    const launch = launchOf(list, entry);
    decisions.push({
      cause: 'REPORT',
      keep: true,
      group: 'REPORT',
      key,
      line: reportLine(entry['name'], facts),
      range: reportRange(facts),
      launch: launch === null ? null : { worktree: isStr(launch['worktree']) ? launch['worktree'] : null, repo: isStr(launch['repo']) ? launch['repo'] : null },
    });
  }
  return { decisions, warnings };
}

// ---------------------------------------------------------------------------------------------
// The closure on a `pushed` verdict

const CLOSE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CLOSE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;
const REASON_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ACTIVE = Object.freeze(['working', 'blocked']);

/**
 * The retry of a closure: a refusal whose reasons are ALL transient ("not yet": the session is still finishing its turn, or its
 * state cannot be read for a moment) does not consume the closure. It is tried again every `everyMs`, for `maxMs` after the first
 * try; a durable refusal, or the end of that time, says one line. Same table as the watcher of the private side.
 */
export const CLOSE_RETRY = Object.freeze({ maxMs: 10 * 60 * 1000, everyMs: 30_000 });
export const TRANSIENT_REASONS = Object.freeze(['session-active', 'state-unreadable', 'facts-unreadable']);

/** The newest verdict line of a session (by its time, a tie goes to the later line), or `null`. */
function newestVerdict(entries, sessionId) {
  let best = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (entry['event'] !== 'verdict' || entry['sessionId'] !== sessionId) continue;
    const ms = Date.parse(entry['ts']);
    if (Number.isFinite(ms) && ms >= bestMs) {
      best = entry;
      bestMs = ms;
    }
  }
  return best === null ? null : { entry: best, ms: bestMs };
}

/**
 * The sessions to close because their newest verdict is `pushed`. Every condition fails closed:
 *   - the session was launched by a session of the lineage of the orchestrator (`launcherSessionId`), and is not one itself;
 *   - its newest verdict is `pushed`, recorded by that session under its own name, after the launch and within the last 24 hours;
 *   - no `closed` line of the session is as new as that verdict (a closed session, or one that was closed since);
 *   - no `state` line (`working` or `blocked`) and no `report` line of the session is newer than that verdict (it worked again since);
 *   - the name and the session id are safe to pass as arguments.
 * `{ candidates: [{ name, sessionId, ts }], warnings }`. A registry with a line that could not be read must not be given: the caller
 * closes nothing then.
 */
export function decideClosures({ entries, nowMs }) {
  const warnings = [];
  const candidates = [];
  const list = Array.isArray(entries) ? entries.filter(isObj) : [];
  const { lineage } = orchestratorOf(list);
  const launches = new Map();
  for (const entry of list) if (entry['event'] === 'launched' && isStr(entry['sessionId']) && entry['sessionId'] !== '') launches.set(entry['sessionId'], entry);
  for (const [sessionId, launch] of launches) {
    const found = newestVerdict(list, sessionId);
    if (found === null || found.entry['verdict'] !== 'pushed') continue;
    const { entry: verdict, ms } = found;
    if (!isStr(launch['launcherSessionId']) || !lineage.has(launch['launcherSessionId']) || lineage.has(sessionId)) continue;
    if (verdict['name'] !== launch['name'] || !(ms > Date.parse(launch['ts']))) continue;
    const age = nowMs - ms;
    if (age >= MESSAGES.replayMs || age < -TIMING.closedSkewMs) continue;
    const closedSince = list.some((entry) => entry['event'] === 'closed' && speaksOf(entry, sessionId) && !(Date.parse(entry['ts']) < ms));
    if (closedSince) continue;
    // A verdict is the state of the work when it was written: a session that worked again since (a state line `working` or `blocked`,
    // or a report of its own, newer than the verdict) has said nothing about what it did after; the verdict is stale and closes nothing.
    const resumed = list.some((entry) => speaksOf(entry, sessionId) && ((entry['event'] === 'state' && ACTIVE.includes(entry['state'])) || entry['event'] === 'report')
      && Date.parse(entry['ts']) > ms);
    if (resumed) continue;
    if (!isStr(launch['name']) || !CLOSE_NAME_RE.test(launch['name']) || !CLOSE_ID_RE.test(sessionId)) {
      warnings.push('warning: registry: a pushed verdict names a session whose name or id cannot be passed as an argument, skipped');
      continue;
    }
    candidates.push({ name: launch['name'], sessionId, ts: verdict['ts'] });
  }
  return { candidates, warnings };
}

/** What a reservation is made of: the session and the time of the verdict line (the caller hashes it into a folder name). */
export const closureReservation = ({ sessionId, ts }) => `${sessionId}|${ts}`;

/** The arguments of the closure of the work of a session (after the program). */
export const closeArgv = ({ name, sessionId }) => ['close', name, '--session-id', sessionId, '--work-pushed', '--json'];

/** The reasons of a refusal that `close --json` printed (`ok: false`), `null` when the answer is not that. */
function refusalReasons(out) {
  try {
    const parsed = JSON.parse(out);
    if (isObj(parsed) && parsed['ok'] === false && Array.isArray(parsed['reasons'])) return parsed['reasons'].filter((reason) => isStr(reason) && REASON_RE.test(reason));
  } catch { /* The answer is not JSON: the failure is said by the caller. */ }
  return null;
}

/** What an answer of `close` is: `success` (exit 0), `transient` (a refusal with transient reasons only: try again), or `durable`. */
export function closeKind({ code, out }) {
  if (code === 0) return 'success';
  const reasons = refusalReasons(out);
  return code === 1 && reasons !== null && reasons.length > 0 && reasons.every((reason) => TRANSIENT_REASONS.includes(reason)) ? 'transient' : 'durable';
}

/**
 * The outcome of a closure -> the decision to keep (a `CLOSE-REFUSED <name> \u2014 <reasons>` line), or `null` for a success (exit 0 says
 * nothing). A refusal is `{ ok: false, reasons }`; anything else that is not a success is said too, with a reason of its own.
 */
export function closeOutcome(candidate, { code, out }) {
  if (code === 0) return null;
  let reasons = refusalReasons(out);
  if (reasons === null || reasons.length === 0) reasons = [code === 1 ? 'refused-unreadable' : 'close-failed'];
  return {
    cause: 'CLOSE-REFUSED',
    keep: true,
    group: 'CLOSE-REFUSED',
    key: `c:${closureReservation(candidate)}`,
    line: `CLOSE-REFUSED ${candidate['name']} \u2014 ${reasons.join(', ')}`,
  };
}
