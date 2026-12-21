// forge-watch-core.mjs: the PURE core of the forge watcher (scripts/forge-watch.mjs).
//
// No disk, no network, no sub-process, no clock: the time and the environment are arguments. What touches the machine
// lives in `forge-watch-io.mjs`. Judges: `test/forge-watch-core.test.mjs` (and `test/forge-watch-cli.test.mjs`).
//
// Closed vocabularies: a value outside a table is never cast in silence. It is dropped (or replaced by a documented
// default) and a whole `warning: ...` line is given back in `warnings`, for the caller to print.

// ---------------------------------------------------------------------------------------------
// Limits and vocabularies

/** Time in milliseconds, except where the name says otherwise. */
export const LIMITS = Object.freeze({
  intervalMs: 30_000,
  backoffMaxMs: 300_000,
  toleranceMs: 90_000,
  waitPollMs: 5_000,
  expiryMs: 86_400_000,
  retryAfterMaxS: 600,
  maxPages: 10,
  lineMaxBytes: 4096,
});

/** What a subscription waits for. */
export const UNTIL = Object.freeze(['merged']);
/** The forges that are asked. */
export const FORGES = Object.freeze(['gh', 'glab']);
/** What the daemon writes to the journal. */
const APPROVAL_FAILURES = ['head-changed', 'arming-failed', 'merge-failed', 'no-pipeline', 'arming-disabled'];
export const VERDICTS = Object.freeze(['merged', 'failed', 'closed', 'not-found', 'expired', ...APPROVAL_FAILURES, 'conflict']);
/** Why a `failed` verdict was given. */
export const CAUSES = Object.freeze(['job-failed', 'canceled', 'skipped', 'manual', ...APPROVAL_FAILURES, 'conflict', 'rebase-required']);
/** Why a client sees a silent watcher (never written to the journal). */
export const SILENT_CAUSES = Object.freeze(['absent', 'stale', 'auth']);
/** The states of the daemon, written to the heartbeat. */
export const HEARTBEAT_STATES = Object.freeze(['ok', 'backoff', 'auth']);
/** Exit codes of the command line. */
export const EXIT = Object.freeze({ OK: 0, NEGATIVE: 1, SILENT: 2, UNKNOWN: 3, USAGE: 4 });

const SCHEMA = 1;
const ID_RE = /^w-[0-9a-f]{8}$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const PROJECT_RE = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_G = new RegExp('[\\u0000-\\u001f\\u007f\\u2028\\u2029]', 'g');
const PROJECT_MAX = 255;
const HOST_MAX = 253;

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';

// ---------------------------------------------------------------------------------------------
// Validators

/** `<group>[/<subgroup>...]/<project>`: two segments or more of letters, digits, dot, underscore, dash; no `.` or `..`. */
export function validateProject(project) {
  if (!isStr(project) || project.length > PROJECT_MAX || !PROJECT_RE.test(project)) return false;
  return !project.split('/').some((segment) => segment === '.' || segment === '..');
}

/** The number of a pull request or a merge request: an integer of 1 or more. */
export function validateChange(change) {
  return Number.isSafeInteger(change) && change >= 1;
}

/** The name of a host: letters, digits, dots and dashes, never a URL. */
export function validateHost(host) {
  return isStr(host) && host.length <= HOST_MAX && HOST_RE.test(host);
}

/** Exactly 40 hexadecimal digits. */
export function isSha(value) {
  return isStr(value) && SHA_RE.test(value);
}

/** 1 to 64 characters, no control character. */
export function isSubscriber(value) {
  return isStr(value) && value.length >= 1 && value.length <= 64 && !CONTROL_RE.test(value);
}

/** Does the project path fit the forge? GitHub has an owner and a repository, nothing more. */
export function projectFitsForge(forge, project) {
  if (!validateProject(project)) return false;
  return forge === 'gh' ? project.split('/').length === 2 : true;
}

/** A text on one line: line breaks and other control characters become a space. */
export function oneLine(value) {
  return String(value).replace(CONTROL_G, ' ');
}

const isIso = (value) => isStr(value) && ISO_RE.test(value) && Number.isFinite(Date.parse(value));

// ---------------------------------------------------------------------------------------------
// The HTTP answer of `api -i`

const STATUS_LINE_RE = /^HTTP\/\S+ (\d{3})(?: .*)?$/;

/**
 * The text printed by `api -i`: a status line (ended by a bare LF with some programs), headers in CRLF, a blank line,
 * the JSON body. CRLF or LF are both read everywhere. `{ status, headers, body }` (header names lower-cased; a
 * header met twice is joined with a comma; `body` is `null` when empty or unreadable), or `null` when the first line
 * is not an HTTP status line.
 */
export function readHttpResponse(text) {
  if (!isStr(text)) return null;
  let position = 0;
  const nextLine = () => {
    if (position >= text.length) return null;
    const end = text.indexOf('\n', position);
    const raw = end === -1 ? text.slice(position) : text.slice(position, end);
    position = end === -1 ? text.length : end + 1;
    return raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  };
  const first = nextLine();
  const found = first === null ? null : STATUS_LINE_RE.exec(first);
  if (!found) return null;
  const headers = new Map();
  for (let line = nextLine(); line !== null && line !== ''; line = nextLine()) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers.set(key, headers.has(key) ? `${headers.get(key)}, ${value}` : value);
  }
  const rest = text.slice(position).trim();
  let body = null;
  if (rest !== '') {
    try {
      body = JSON.parse(rest);
    } catch {
      body = null;
    }
  }
  return { status: Number(found[1]), headers, body };
}

/**
 * How to read one call of `api -i`: `{ kind, delayMs, warnings }`.
 *   ok          a 2xx with a JSON body
 *   backoff     429, 5xx, no answer at all, an unreadable answer, a 2xx without a body (`delayMs`: the Retry-After
 *               in whole seconds, 600 s at most, or `null`)
 *   auth        401 and 403
 *   not-found   404, whatever the exit code of the program (`gh` exits 1 on it, `glab` exits 0)
 *   error       any other status, with a warning; it is treated as a backoff by the daemon
 */
export function classifyHttp({ code, response } = {}) {
  const warnings = [];
  const result = (kind, delayMs = null) => ({ kind, delayMs, warnings });
  if (!response) return result('backoff');
  const { status, headers, body } = response;
  const asked = headers instanceof Map ? headers.get('retry-after') : undefined;
  const delayMs = isStr(asked) && /^\d+$/.test(asked) ? Math.min(Number(asked), LIMITS.retryAfterMaxS) * 1000 : null;
  if (status >= 200 && status < 300) return body !== null && body !== undefined ? result('ok') : result('backoff');
  if (status === 404) return result('not-found');
  if (status === 401 || status === 403) return result('auth');
  if (status === 429 || status >= 500) return result('backoff', delayMs);
  warnings.push(`warning: unexpected HTTP status ${status} (exit code ${code}), treated as a backoff`);
  return result('error', delayMs);
}

// ---------------------------------------------------------------------------------------------
// The rhythm of the daemon

/**
 * The pause after a round and the next backoff, from the outcome of the round (`ok`, `backoff` or `auth`).
 *   ok       the interval, and the backoff goes back to it
 *   backoff  the backoff doubles from the interval up to 300 s; the pause is the backoff, or the delay the forge asked
 *            for (`retryAfterMs`, even above 300 s)
 *   auth     300 s, and the backoff is left where it was
 */
export function roundDelay({ outcome, backoffMs, intervalMs, retryAfterMs }) {
  if (outcome === 'auth') return { delayMs: LIMITS.backoffMaxMs, backoffMs };
  if (outcome === 'backoff') {
    const doubled = Math.min(backoffMs * 2, LIMITS.backoffMaxMs);
    const asked = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) ? retryAfterMs : null;
    return { delayMs: asked ?? doubled, backoffMs: doubled };
  }
  return { delayMs: intervalMs, backoffMs: intervalMs };
}

/** True once the subscription is 24 h old or more (`subscription.ts` is ISO UTC, `nowMs` an argument). */
export function expired(subscription, nowMs) {
  const start = Date.parse(isObj(subscription) ? subscription['ts'] : undefined);
  if (!Number.isFinite(start) || !Number.isFinite(nowMs)) return false;
  return nowMs - start >= LIMITS.expiryMs;
}

// ---------------------------------------------------------------------------------------------
// The state files: JSON lines, one object per line, schema 1

/** A line that is blank, too long, not JSON or not an object is dropped; the rest is `{ object }`. */
function parseObject(line, file) {
  const drop = (reason) => ({ drop: { value: null, warnings: [`warning: ${file}: ${reason}, line dropped`] } });
  if (!isStr(line)) return drop('not a text');
  if (line.trim() === '') return { drop: { value: null, warnings: [] } };
  if (Buffer.byteLength(line) > LIMITS.lineMaxBytes) return drop(`more than ${LIMITS.lineMaxBytes} bytes`);
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return drop('not JSON');
  }
  if (!isObj(parsed)) return drop('not an object');
  return { object: parsed };
}

const reject = (file, reason) => ({ value: null, warnings: [`warning: ${file}: ${reason}, line dropped`] });
const shownValue = (value) => JSON.stringify(typeof value === 'string' ? oneLine(value) : value);

/** What a subscription and a verdict have in common (the target of the watch). `null` when fine, else the reason. */
function targetProblem(entry) {
  if (!FORGES.includes(entry['forge'])) return `forge ${shownValue(entry['forge'])} is not in the table`;
  if (!validateHost(entry['host'])) return 'host is not a host name';
  if (!projectFitsForge(entry['forge'], entry['project'])) return 'project is not valid for that forge';
  if (!validateChange(entry['change'])) return 'change is not a whole number of 1 or more';
  if (!UNTIL.includes(entry['until'])) return `until ${shownValue(entry['until'])} is not in the table`;
  if (!isSubscriber(entry['subscriber'])) return 'subscriber is not valid';
  return null;
}

/** The fields of the target, copied one by one (nothing else is kept). */
function targetOf(entry) {
  const { forge, host, project, change, until, subscriber } = entry;
  return { forge, host, project, change, until, subscriber };
}

/** A line of `subscriptions.jsonl` -> `{ value, warnings }` (`value` is `null` when blank or dropped). Never throws. */
export function readSubscriptionLine(line) {
  const file = 'subscriptions.jsonl';
  const parsed = parseObject(line, file);
  if (parsed.drop) return parsed.drop;
  const entry = parsed.object;
  const { v, ts, id, evt } = entry;
  if (v !== SCHEMA) return reject(file, `version ${shownValue(v)} is not in the table`);
  if (!isIso(ts)) return reject(file, 'ts is not an ISO UTC time');
  if (!isStr(id) || !ID_RE.test(id)) return reject(file, 'id is not valid');
  if (evt === 'remove') return { value: { v: SCHEMA, evt: 'remove', ts, id }, warnings: [] };
  if (evt !== 'subscribe') return reject(file, `evt ${shownValue(evt)} is not in the table`);
  const problem = targetProblem(entry);
  if (problem !== null) return reject(file, problem);
  const { action, sha, approvedBy } = entry;
  if (action !== undefined && action !== 'arm') return reject(file, 'action is not in the table');
  if (action === 'arm' && (!isSha(sha) || (approvedBy !== null && (!isStr(approvedBy) || !approvedBy.trim() || CONTROL_RE.test(approvedBy))))) {
    return reject(file, 'approval sha or caller is not valid');
  }
  const approval = action === 'arm' ? { action, sha, approvedBy } : {};
  return { value: { v: SCHEMA, evt: 'subscribe', ts, id, ...targetOf(entry), ...approval }, warnings: [] };
}

/** An identified launch may only approve if it belongs to the orchestrator's lineage. */
export function approvalBySession(entries, caller) {
  if (caller === null) return false;
  const launch = entries.findLast((entry) => entry.event === 'launched' && entry.sessionId === caller);
  return launch !== undefined && !entries.some((entry) => entry.event === 'orchestrator'
    && (entry.sessionId === caller || (launch.name && entry.name === launch.name)));
}

/** A line of `journal.jsonl` -> `{ value, warnings }` (`value` is `null` when blank or dropped). Never throws. */
export function readJournalLine(line) {
  const file = 'journal.jsonl';
  const parsed = parseObject(line, file);
  if (parsed.drop) return parsed.drop;
  const entry = parsed.object;
  const { v, ts, id, verdict, action } = entry;
  if (v !== SCHEMA) return reject(file, `version ${shownValue(v)} is not in the table`);
  if (!isIso(ts)) return reject(file, 'ts is not an ISO UTC time');
  if (!isStr(id) || !ID_RE.test(id)) return reject(file, 'id is not valid');
  const problem = targetProblem(entry);
  if (problem !== null) return reject(file, problem);
  if (!VERDICTS.includes(verdict)) return reject(file, `verdict ${shownValue(verdict)} is not in the table`);
  if (action !== undefined && action !== 'arm') return reject(file, 'action is not in the table');
  const cause = entry['cause'] ?? null;
  if (cause !== null && !CAUSES.includes(cause)) return reject(file, `cause ${shownValue(cause)} is not in the table`);
  const sha = entry['sha'] ?? null;
  if (sha !== null && !isSha(sha)) return reject(file, 'sha is not valid');
  const url = entry['url'] ?? null;
  if (url !== null && (!isStr(url) || url === '')) return reject(file, 'url is not valid');
  const job = entry['job'] ?? null;
  if (job !== null && (!isStr(job) || job === '')) return reject(file, 'job is not valid');
  const approval = action === 'arm' ? { action } : {};
  return { value: { v: SCHEMA, ts, id, ...targetOf(entry), ...approval, verdict, cause, sha, url, job }, warnings: [] };
}

const ACTION_RESULTS = new Map([
  ['arm', ['attempted', 'ok', 'unconfirmed', 'refused', 'draft', 'conflict']],
  ['merge', ['attempted', 'ok', 'unconfirmed', 'refused', 'draft', 'conflict']],
  ['no-pipeline', ['absent']],
  ['pipeline-seen', ['seen']],
]);

export function readActionLine(line) {
  const file = 'actions.jsonl';
  const parsed = parseObject(line, file);
  if (parsed.drop) return parsed.drop;
  const { v, ts, id, gesture, result, sha, http = null } = parsed.object;
  if (v !== SCHEMA || !isIso(ts) || !isStr(id) || !ID_RE.test(id) || !isSha(sha)) return reject(file, 'invalid version, timestamp, id or sha');
  if (!ACTION_RESULTS.get(gesture)?.includes(result)) return reject(file, 'gesture or result is not in the table');
  if (http !== null && (!Number.isInteger(http) || http < 100 || http > 599)) return reject(file, 'invalid http status');
  return { value: { v, ts, id, gesture, result, sha, http }, warnings: [] };
}

/** The kinds of the events that the watcher writes (and reads back). */
export const EVENT_KINDS = new Set([
  'ci.waiting', 'ci.running', 'ci.failed', 'ci.canceled', 'ci.success', 'change.armed', 'change.merged', 'change.closed', 'ci.other',
]);
const EVENT_CANCELED = ['canceled', 'skipped', 'manual'];
const EVENT_FIELDS = ['kind', 'sha', 'stage', 'done', 'total', 'job'];
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const nullableText = (value) => value === null || (isStr(value) && value !== '');

export function readEventLine(line) {
  const file = 'events.jsonl';
  const parsed = parseObject(line, file);
  if (parsed.drop) return parsed.drop;
  const { schema, ts, project, change, sha, kind, pipeline, stage, done, total, job, url, cause } = parsed.object;
  if (schema !== SCHEMA) return reject(file, 'unknown schema');
  if (!EVENT_KINDS.has(kind)) return reject(file, 'unknown kind');
  const causes = kind === 'ci.failed' ? ['job-failed'] : kind === 'ci.canceled' ? EVENT_CANCELED : [null];
  if (!causes.includes(cause)) return reject(file, 'cause is not in the table for this kind');
  if (!isIso(ts) || !validateProject(project) || !validateChange(change) || (sha !== null && !isSha(sha))
    || (pipeline !== null && !validateChange(pipeline)) || ![stage, job, url].every(nullableText)
    || (total === null ? done !== null : !count(total) || !count(done) || done > total)) {
    return reject(file, 'invalid event fields');
  }
  return { value: { schema, ts, project, change, sha, kind, pipeline, stage, done, total, job, url, cause }, warnings: [] };
}

export const terminalEvent = ({ kind }) => kind === 'change.merged' || kind === 'change.closed';
export const sameObservation = (last, next) => last !== undefined && EVENT_FIELDS.every((field) => last[field] === next[field]);

/** Project only public observation fields, stripping any credentials and URL parameters. */
export function eventSnapshot({ ts, project, change, sha, url }) {
  return {
    schema: SCHEMA, ts, project, change, sha: isSha(sha) ? sha : null, kind: 'ci.waiting',
    pipeline: null, stage: null, done: null, total: null, job: null, url: eventUrl(url), cause: null,
  };
}

export function eventUrl(raw) {
  if (!isStr(raw)) return null;
  try {
    const url = new URL(raw);
    return ['https:', 'http:'].includes(url.protocol) ? `${url.origin}${url.pathname}` : null;
  } catch {
    return null;
  }
}

export const approvalFailure = (verdict, sha, url) => ({ terminal: true, verdict, cause: verdict, sha, url });

/** Histories are already scoped to this subscription and approved SHA. */
export function approvalStep({ sha, url, pipeline, armed, actions }) {
  let absent = 0;
  for (const { gesture } of actions) absent = gesture === 'no-pipeline' ? absent + 1 : 0;
  if (pipeline === null) {
    return absent >= 2 ? approvalFailure('no-pipeline', sha, url) : { observation: 'no-pipeline' };
  }
  const observation = absent > 0 ? 'pipeline-seen' : null;
  const writing = new Map([['running', 'arm'], ['success', 'merge']]);
  const gesture = writing.get(pipeline.status);
  if (!gesture || (gesture === 'arm' && armed)) return { observation };
  let failures = 0;
  let pending = false;
  for (const action of actions) {
    if (action.gesture !== gesture) continue;
    if (action.result === 'attempted') {
      if (pending) failures++;
      pending = true;
    } else {
      if ((pending && action.result !== 'ok') || action.result === 'draft' || action.result === 'conflict') failures++;
      pending = false;
    }
  }
  if (pending) failures++;
  if (failures >= 2) return approvalFailure(gesture === 'arm' ? 'arming-failed' : 'merge-failed', sha, url);
  return { gesture, observation };
}

/** A JSON-lines text read with `reader` (`readSubscriptionLine` or `readJournalLine`) -> `{ values, warnings }`. */
export function readJsonl(text, reader) {
  const values = [];
  const warnings = [];
  for (const line of String(text ?? '').split('\n')) {
    const result = reader(line.endsWith('\r') ? line.slice(0, -1) : line);
    warnings.push(...result.warnings);
    if (result.value !== null) values.push(result.value);
  }
  return { values, warnings };
}

/**
 * The active subscriptions = subscribed - removed - already judged, in order of subscription. A `remove` written
 * before its `subscribe` still removes; an id met twice counts once (the first wins). A verdict is written once per id.
 */
export function activeSubscriptions(subscriptions, journal) {
  const removed = new Set();
  for (const entry of subscriptions ?? []) if (entry?.['evt'] === 'remove') removed.add(entry['id']);
  const judged = new Set((journal ?? []).map((entry) => entry?.['id']));
  const seen = new Set();
  const active = [];
  for (const entry of subscriptions ?? []) {
    if (entry?.['evt'] !== 'subscribe' || seen.has(entry['id'])) continue;
    seen.add(entry['id']);
    if (removed.has(entry['id']) || judged.has(entry['id'])) continue;
    active.push(entry);
  }
  return active;
}

// ---------------------------------------------------------------------------------------------
// The heartbeat

/**
 * The text of `heartbeat.json` (or `null` when there is no file) -> `{ present, value, warnings }`. A heartbeat that is
 * present but not valid gives `value: null` and a warning.
 */
export function readHeartbeat(text) {
  if (text === null || text === undefined) return { present: false, value: null, warnings: [] };
  const bad = (reason) => ({ present: true, value: null, warnings: [`warning: heartbeat.json: ${reason}, read as unreadable`] });
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return bad('not JSON');
  }
  if (!isObj(parsed)) return bad('not an object');
  const { v, ts, next, state, pid, startedAt, codeRoot } = parsed;
  if (v !== SCHEMA) return bad(`version ${shownValue(v)} is not in the table`);
  if (!isIso(ts) || !isIso(next)) return bad('ts and next must be ISO UTC times');
  if (!HEARTBEAT_STATES.includes(state)) return bad(`state ${shownValue(state)} is not in the table`);
  if (!Number.isSafeInteger(pid) || pid < 1) return bad('pid is not valid');
  const identity = isIso(startedAt) && isStr(codeRoot) && codeRoot ? { startedAt, codeRoot } : {};
  return { present: true, value: { v: SCHEMA, ts, next, state, pid, ...identity }, warnings: [] };
}

/**
 * Why a client should see a silent watcher, or `null` when the daemon is alive: `absent` (no valid heartbeat), `auth`
 * (the daemon says the forge refuses its token; it wins over stale), `stale` (the next beat is more than 90 s late).
 */
export function silenceCause(heartbeat, nowMs) {
  if (!isObj(heartbeat)) return 'absent';
  if (heartbeat['state'] === 'auth') return 'auth';
  if (nowMs > Date.parse(heartbeat['next']) + LIMITS.toleranceMs) return 'stale';
  return null;
}

// ---------------------------------------------------------------------------------------------
// The line a client prints

/** The detail of a verdict: the 8 first characters of the merge commit for `merged`, else the cause, else a dash. */
export function verdictDetail(entry) {
  if (entry['verdict'] === 'merged' && isStr(entry['sha']) && entry['sha'] !== '') return entry['sha'].slice(0, 8);
  return entry['cause'] ?? '-';
}

/** `WATCHER <verdict> <project> !<change> <sha8 | cause | -> <url | ->`, for `wait` (a journal entry or a silent watcher). */
export function waitLine(entry) {
  const { verdict, project, change } = entry;
  const url = isStr(entry['url']) && entry['url'] !== '' ? entry['url'] : '-';
  return oneLine(`WATCHER ${verdict} ${project} !${change} ${verdictDetail(entry)} ${url}`);
}
