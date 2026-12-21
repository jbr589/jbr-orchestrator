// sessions-core.mjs: the PURE core of the session tooling.
//
// No disk, no environment, no sub-process: everything that touches the disk, git, a forge or the binary
// of a harness lives in `scripts/sessions.mjs`. This module decides (states, permission guard,
// directory guard, journal events, snapshot, close guard) and builds argv arrays, never a shell string.
// Judges: `test/sessions-core.test.mjs`.
//
// Closed vocabularies: a value outside a table is never cast in silence. It is dropped (or replaced by
// a documented default) and a "warning: ..." line is returned in `warnings`.

import path from 'node:path';
import { sessionsSchema } from './config-core.mjs';


const posix = path.posix;

// ---------------------------------------------------------------------------------------------
// Vocabularies

/** Events of the journal (closed table). */
export const EVENTS = Object.freeze([
  'launched', 'state', 'close-refused', 'closed', 'verdict', 'orchestrator', 'report', 'cleaned', 'window', 'assigned', 'proposal-withdrawn', 'close-forced',
]);
/** States of a session (closed table). `closed` means closed by the tool. */
export const STATES = Object.freeze(['working', 'blocked', 'idle', 'stopped', 'done', 'failed', 'closed', 'unknown']);
/** States in which a session can still act: never closable. */
export const ACTIVE_STATES = Object.freeze(['working', 'blocked', 'idle']);
/** States that the close guard lets through (`closed` = already closed, handled by the caller). */
const TERMINAL_STATES = new Set(['stopped', 'done', 'failed', 'closed']);
/** Verdicts a session records at the end of its plan. */
export const VERDICTS = Object.freeze(['closable', 'remaining', 'pushed']);
/** Verdicts of a report (the `Verdict:` label of `report-core.mjs`). */
export const REPORT_VERDICTS = Object.freeze(['done', 'blocked', 'question']);
/** How a `closed` line says the session was stopped (when it is not by the plain guard). */
export const CLOSE_MODES = Object.freeze(['work-pushed', 'relieved', 'forced']);
/** What a stop leaves in place (`left` of a `closed` line). */
export const LEFT_TYPES = Object.freeze(['worktree', 'branch']);
/** Reasons why a close is refused (closed table); twelve belong to `close-and-clean`, the last three to the options of `close`. */
export const REASONS = Object.freeze([
  'not-registered', 'session-active', 'state-unreadable', 'plan-not-done', 'change-open', 'worktree-dirty',
  'unpushed-commits', 'unknown-branch', 'verdict-missing', 'verdict-remaining', 'verdict-stale', 'facts-unreadable',
  'session-not-found', 'session-ambiguous', 'self', 'not-linked-worktree', 'worktree-shared', 'protected-branch',
  'change-not-merged', 'not-integrated', 'other-work-not-integrated', 'cost-unreadable', 'stop-failed', 'partial-cleanup',
  'attribution-doubtful', 'successor-not-found', 'plan-different',
]);

/**
 * The only refusals that `close --force --reason` may lift: judgment calls about work that stays in place, since a stop deletes
 * nothing. Never in this list, whatever the reason given: the identity of the session (`not-registered`, `session-not-found`,
 * `session-ambiguous`, `self`, `stop-failed`, `facts-unreadable`), a session that is acting, the verdict, the plan, an open change and
 * any commit that is not pushed.
 */
export const FORCE_LIFTABLE = Object.freeze(['worktree-dirty', 'other-work-not-integrated', 'attribution-doubtful']);

/** `reasons` -> `{ lifted, remaining }`: what `--force` lifts and what still refuses, order kept. Anything but a list is nothing. */
export function splitForced(reasons) {
  const list = Array.isArray(reasons) ? reasons : [];
  return { lifted: list.filter((reason) => FORCE_LIFTABLE.includes(reason)), remaining: list.filter((reason) => !FORCE_LIFTABLE.includes(reason)) };
}

/** The longest reason of a forced close, in characters. */
export const FORCE_REASON_MAX = 300;
/** The longest `left` list of a `closed` line. */
const LEFT_MAX = 20;
const PROPOSAL_ID = /^p-[0-9a-f]{8}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const REPORT_SHA = /^[0-9a-f]{7,40}$/i;

export const SCHEMA = 1;
const SUMMARY_MAX = 200;

/** Largest final prompt, in bytes: below the 128 KiB limit of one argument on Linux. */
export const PROMPT_MAX = 120 * 1024;

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_G = /[\u0000-\u001f\u007f]/g;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
// Assembled from parts: written in one piece, the name would read as a dotted host name.
const GITHUB_HOST = ['github', 'com'].join('.');

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';
const isPosInt = (value) => typeof value === 'number' && Number.isInteger(value) && value > 0;
const isTs = (value) => isStr(value) && value !== '' && !Number.isNaN(Date.parse(value));
const clean = (text) => text.replace(CONTROL_G, ' ').trim();
const isAbsolutePath = (value) => isStr(value) && value !== '' && posix.isAbsolute(value);
const normalizePath = (value) => posix.normalize(value).replace(/\/+$/, '');
const toDate = (now) => {
  const date = now instanceof Date ? now : new Date(now);
  return Number.isNaN(date.getTime()) ? new Date() : date;
};
const last = (list, predicate) => {
  for (let i = list.length - 1; i >= 0; i--) if (predicate(list[i])) return list[i];
  return undefined;
};

// ---------------------------------------------------------------------------------------------
// Journal

/** Path of the append-only journal: `<folder>/journal.jsonl`, never a `.json` file at the root of the folder. */
export function journalPath(dir) {
  return path.join(dir, 'journal.jsonl');
}

const TEXT_FIELDS = ['name', 'ref', 'sessionId', 'plan', 'repo', 'worktree'];

/** A window identity is tied to one birth of the named tmux server. */
export function parseTmuxIdentity(value) {
  if (!isObj(value) || Object.keys(value).length !== 5) return null;
  const { socket, server_pid, server_started, window_id, pane_id } = value;
  if (!isStr(socket) || !/^[A-Za-z0-9._-]{1,64}$/.test(socket)
    || !Number.isSafeInteger(server_pid) || server_pid <= 0 || !Number.isSafeInteger(server_started) || server_started <= 0
    || !isStr(window_id) || !/^@\d+$/.test(window_id) || !isStr(pane_id) || !/^%\d+$/.test(pane_id)) return null;
  return { socket, server_pid, server_started, window_id, pane_id };
}

const isCount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
/** The cost of a cleaned line: `{ durationMs >= 0, costUsd >= 0, lowerBound: boolean }`. */
const validCost = (cost) => isObj(cost) && isCount(cost['durationMs']) && isCount(cost['costUsd']) && typeof cost['lowerBound'] === 'boolean';

/** First non-empty line of a text, cleaned, at most 200 characters. */
function firstLine(text) {
  if (!isStr(text)) return '';
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '') ?? '';
  return clean(first).slice(0, SUMMARY_MAX);
}

/**
 * `fields` ({ event, name, ... }) -> { line, warnings }. Closed schema: only the fields of the contract are
 * copied, with no control character (one line is one event). `event` and `verdict` outside their table drop
 * the line; `state` outside its table becomes `unknown`; every warning is a whole "warning: ..." line.
 * `reasons` only on `close-refused`, `verdict` only on `verdict`, `to`, `summary` and `detail` (an absolute path) only on `report`, `branch`,
 * `cost` and `partial` only on `cleaned` (a `cost` or a `partial` of another shape is dropped with a warning). The additive fields of
 * `launched` are `sessionNumber` (an integer of 1 or more), `harness` (an adapter id: `claude-code` or `opencode`) and `launcherSessionId`: a value
 * outside its table is dropped with a warning, never cast.
 */
export function journalEvent(fields, { now = new Date() } = {}) {
  const warnings = [];
  const input = isObj(fields) ? fields : {};
  const event = input['event'];
  if (!EVENTS.includes(event)) {
    warnings.push(`warning: journal: event ${JSON.stringify(event) ?? 'undefined'} is not in the table (${EVENTS.join('|')}), line dropped`);
    return { line: null, warnings };
  }
  if (!isStr(input['name']) || clean(input['name']) === '') {
    warnings.push(`warning: journal: event ${event} has no session name, line dropped`);
    return { line: null, warnings };
  }
  const line = { schema: SCHEMA, ts: toDate(now).toISOString(), event };
  for (const key of TEXT_FIELDS) {
    const value = input[key];
    if (isStr(value) && clean(value) !== '') line[key] = clean(value);
  }
  if (event === 'window') {
    const tmux = parseTmuxIdentity(input.tmux);
    if (!tmux || !line.sessionId) {
      return { line: null, warnings: ['warning: journal: window requires a session id and a valid tmux identity, line dropped'] };
    }
    line.tmux = tmux;
  }
  if (event === 'launched' && input['harness'] !== undefined) {
    const harness = input['harness'];
    if (isStr(harness) && Object.hasOwn(sessionsSchema.harnesses.fields, harness)) line['harness'] = harness;
    else warnings.push('warning: journal: harness outside the vocabulary, dropped');
  }
  if (isPosInt(input['pid'])) line['pid'] = input['pid'];
  const state = input['state'];
  if (state !== undefined && state !== null) {
    if (isStr(state) && STATES.includes(state)) line['state'] = state;
    else {
      warnings.push(`warning: journal: state ${JSON.stringify(state)} is not in the table, recorded as unknown`);
      line['state'] = 'unknown';
    }
  }
  if (event === 'launched') {
    const launcher = input['launcherSessionId'];
    if (isStr(launcher) && clean(launcher) !== '') line['launcherSessionId'] = clean(launcher);
    const number = input['sessionNumber'];
    if (number !== undefined && number !== null) {
      if (isPosInt(number)) line['sessionNumber'] = number;
      else warnings.push(`warning: journal: sessionNumber ${JSON.stringify(number)} is not an integer of 1 or more, dropped`);
    }
  }
  if (event === 'launched' || event === 'proposal-withdrawn') {
    const proposal = input['proposal'];
    if (proposal !== undefined && proposal !== null) {
      if (isStr(proposal) && PROPOSAL_ID.test(proposal)) line['proposal'] = proposal;
      else warnings.push(`warning: journal: proposal ${JSON.stringify(proposal)} is not p-<8 hex>, dropped`);
    }
  }
  if (event === 'proposal-withdrawn' && line['proposal'] === undefined) {
    return { line: null, warnings: [...warnings, 'warning: journal: proposal-withdrawn requires a proposal id, line dropped'] };
  }
  if (event === 'assigned' || event === 'closed') {
    const branch = input['branch'];
    if (isStr(branch) && clean(branch) !== '') {
      if (validBranchName(clean(branch))) line['branch'] = clean(branch);
      else warnings.push(`warning: journal: branch ${JSON.stringify(branch)} is not a valid branch name, dropped`);
    }
  }
  if (event === 'assigned' && line['worktree'] === undefined && line['branch'] === undefined) {
    return { line: null, warnings: [...warnings, 'warning: journal: assigned requires a worktree or a branch, line dropped'] };
  }
  if (event === 'closed') {
    const mode = input['mode'];
    if (mode !== undefined && mode !== null) {
      if (isStr(mode) && CLOSE_MODES.includes(mode)) line['mode'] = mode;
      else warnings.push(`warning: journal: close mode ${JSON.stringify(mode)} is not in the table (${CLOSE_MODES.join('|')}), dropped`);
    }
    const sha = input['sha'];
    if (sha !== undefined && sha !== null) {
      if (isStr(sha) && FULL_SHA.test(sha)) line['sha'] = sha;
      else warnings.push('warning: journal: sha of a closed line is not 40 lowercase hexadecimal digits, dropped');
    }
    const relievedBy = input['relievedBy'];
    if (isStr(relievedBy) && NAME_RE.test(relievedBy)) line['relievedBy'] = relievedBy;
    else if (relievedBy !== undefined && relievedBy !== null) warnings.push('warning: journal: relievedBy is not a session name, dropped');
    const left = input['left'];
    if (left !== undefined && left !== null) {
      const kept = [];
      for (const item of Array.isArray(left) ? left : []) {
        if (isObj(item) && isStr(item['type']) && LEFT_TYPES.includes(item['type']) && isStr(item['target']) && clean(item['target']) !== '' && kept.length < LEFT_MAX) {
          kept.push({ type: item['type'], target: clean(item['target']) });
        } else warnings.push('warning: journal: an item of `left` is not { type: worktree|branch, target }, dropped');
      }
      line['left'] = kept;
    }
  }
  if (event === 'close-forced') {
    const lifted = [];
    for (const reason of Array.isArray(input['lifted']) ? input['lifted'] : []) {
      if (isStr(reason) && FORCE_LIFTABLE.includes(reason)) lifted.push(reason);
      else warnings.push(`warning: journal: lifted reason ${JSON.stringify(reason)} is not liftable, dropped`);
    }
    const reason = isStr(input['reason']) ? clean(input['reason']).slice(0, FORCE_REASON_MAX) : '';
    if (lifted.length === 0 || reason === '') {
      return { line: null, warnings: [...warnings, 'warning: journal: close-forced requires a liftable reason and a free-text reason, line dropped'] };
    }
    line['lifted'] = lifted;
    line['reason'] = reason;
  }
  if (event === 'close-refused') {
    const valid = [];
    for (const reason of Array.isArray(input['reasons']) ? input['reasons'] : []) {
      if (isStr(reason) && REASONS.includes(reason)) valid.push(reason);
      else warnings.push(`warning: journal: reason ${JSON.stringify(reason)} is not in the table, dropped`);
    }
    line['reasons'] = valid;
  }
  if (event === 'verdict') {
    const verdict = input['verdict'];
    if (!isStr(verdict) || !VERDICTS.includes(verdict)) {
      warnings.push(`warning: journal: verdict ${JSON.stringify(verdict) ?? 'undefined'} is not in the table (${VERDICTS.join('|')}), line dropped`);
      return { line: null, warnings };
    }
    line['verdict'] = verdict;
  }
  if (event === 'report') {
    const destination = input['to'];
    if (isStr(destination) && clean(destination) !== '') line['to'] = clean(destination);
    if (isStr(input['summary'])) line['summary'] = firstLine(input['summary']);
    const detail = input['detail'];
    if (isStr(detail) && isAbsolutePath(detail) && !CONTROL_RE.test(detail)) line['detail'] = detail;
    const verdict = input['verdict'];
    if (verdict !== undefined && verdict !== null) {
      if (isStr(verdict) && REPORT_VERDICTS.includes(verdict)) line['verdict'] = verdict;
      else warnings.push(`warning: journal: report verdict ${JSON.stringify(verdict)} is not in the table (${REPORT_VERDICTS.join('|')}), dropped`);
    }
    const sha = input['sha'];
    if (sha !== undefined && sha !== null) {
      if (isStr(sha) && REPORT_SHA.test(sha)) line['sha'] = sha;
      else warnings.push('warning: journal: report sha is not 7 to 40 hexadecimal digits, dropped');
    }
    const change = input['change'];
    if (change !== undefined && change !== null) {
      if (isObj(change) && isStr(change['project']) && clean(change['project']) !== '' && isPosInt(change['number'])) line['change'] = { project: clean(change['project']), number: change['number'] };
      else warnings.push('warning: journal: report change is not { project, number }, dropped');
    }
    const integration = input['integration'];
    if (integration !== undefined && integration !== null) {
      if (isObj(integration) && isStr(integration['old']) && isStr(integration['merge']) && REPORT_SHA.test(integration['old']) && REPORT_SHA.test(integration['merge'])) {
        line['integration'] = { old: integration['old'], merge: integration['merge'] };
      } else warnings.push('warning: journal: report integration is not { old, merge } (hexadecimal digits), dropped');
    }
  }
  if (event === 'cleaned') {
    const branch = input['branch'];
    if (isStr(branch) && clean(branch) !== '') line['branch'] = clean(branch);
    const cost = input['cost'];
    if (cost !== undefined && cost !== null) {
      if (validCost(cost)) line['cost'] = { durationMs: cost['durationMs'], costUsd: cost['costUsd'], lowerBound: cost['lowerBound'] };
      else warnings.push('warning: journal: the cost of a cleaned line is not { durationMs, costUsd, lowerBound }, dropped');
    }
    const partial = input['partial'];
    if (partial !== undefined && partial !== null) {
      if (typeof partial === 'boolean') line['partial'] = partial;
      else warnings.push(`warning: journal: partial ${JSON.stringify(partial)} is not a boolean, dropped`);
    }
  }
  return { line, warnings };
}

/** A line -> the text appended to the journal: one JSON line ended by a newline. */
export function serializeLine(line) {
  return `${JSON.stringify(line)}\n`;
}

/**
 * Text of the journal -> { entries, warnings }. Tolerant: empty lines are skipped; invalid JSON, a non-object,
 * a schema other than 1 or an `event` outside the table drop the line with a warning. Valid lines come back
 * untouched, in order.
 */
export function parseJournal(text) {
  const warnings = [];
  const entries = [];
  if (!isStr(text)) return { entries, warnings };
  text.split('\n').forEach((raw, index) => {
    if (raw.trim() === '') return;
    const where = `journal line ${index + 1}`;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      warnings.push(`warning: ${where}: invalid JSON, dropped`);
      return;
    }
    if (!isObj(parsed)) {
      warnings.push(`warning: ${where}: an object is expected, dropped`);
      return;
    }
    if (parsed['schema'] !== SCHEMA) {
      warnings.push(`warning: ${where}: unknown schema ${JSON.stringify(parsed['schema'])}, dropped`);
      return;
    }
    if (!EVENTS.includes(parsed['event'])) {
      warnings.push(`warning: ${where}: event ${JSON.stringify(parsed['event'])} is not in the table, dropped`);
      return;
    }
    if (parsed.event === 'window' && (!isStr(parsed.name) || !parsed.name || !isStr(parsed.sessionId)
      || !parsed.sessionId || !parseTmuxIdentity(parsed.tmux))) {
      warnings.push(`warning: ${where}: invalid window identity, dropped`);
      return;
    }
    entries.push(parsed);
  });
  return { entries, warnings };
}

/** Address of the orchestrator: the LAST `orchestrator` event that has a name (a rename wins). */
export function orchestratorAddress(entries) {
  if (!Array.isArray(entries)) return null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (isObj(entry) && entry['event'] === 'orchestrator' && isStr(entry['name']) && entry['name'] !== '') {
      return {
        name: entry['name'],
        ref: isStr(entry['ref']) ? entry['ref'] : null,
        sessionId: isStr(entry['sessionId']) ? entry['sessionId'] : null,
        pid: isPosInt(entry['pid']) ? entry['pid'] : null,
        setAt: isStr(entry['ts']) ? entry['ts'] : null,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Snapshot

/**
 * Groups the journal lines by recorded session (a `launched` or an `orchestrator` line creates the identity).
 * A line attaches by `sessionId`, else by `ref`, else by `name` (the most recent identity of that name).
 */
function group(entries) {
  const groups = [];
  const bySessionId = new Map();
  const lines = Array.isArray(entries) ? entries.filter((l) => isObj(l) && EVENTS.includes(l['event'])) : [];
  for (const line of lines) {
    if (line['event'] !== 'launched' && line['event'] !== 'orchestrator') continue;
    const sessionId = isStr(line['sessionId']) && line['sessionId'] !== '' ? line['sessionId'] : null;
    let g = sessionId ? bySessionId.get(sessionId) : undefined;
    if (!g) {
      g = {
        label: isStr(line['name']) ? line['name'] : '',
        ref: isStr(line['ref']) ? line['ref'] : null,
        sessionId,
        lines: [],
      };
      groups.push(g);
      if (sessionId) bySessionId.set(sessionId, g);
    }
  }
  const find = (line) => {
    const sessionId = isStr(line['sessionId']) && line['sessionId'] !== '' ? line['sessionId'] : null;
    if (sessionId && bySessionId.has(sessionId)) return bySessionId.get(sessionId);
    if (isStr(line['ref']) && line['ref'] !== '') {
      const byRef = groups.find((g) => g.ref === line['ref'] && g.sessionId === null);
      if (byRef) return byRef;
    }
    if (isStr(line['name'])) {
      for (let i = groups.length - 1; i >= 0; i--) if (groups[i].label === line['name']) return groups[i];
    }
    return undefined;
  };
  for (const line of lines) {
    const g = find(line);
    if (!g) continue;
    g.lines.push(line);
    if (g.sessionId === null && isStr(line['sessionId']) && line['sessionId'] !== '') g.sessionId = line['sessionId'];
    if (g.ref === null && isStr(line['ref']) && line['ref'] !== '') g.ref = line['ref'];
    if (line['event'] === 'orchestrator' && isStr(line['name'])) g.label = line['name']; // a rename: the last address wins
  }
  return groups;
}

/**
 * Journal + hook entries + live sessions of the harness -> the snapshot (`schema: 1`). A session is joined by
 * `sessionId`, never by `pid` (the pid of a hook entry is the one of a throwaway wrapper) and never by name.
 * A live session that is not in the journal is `unmanaged` and never closable. A recorded session that left
 * the live list is `closed` after a `closed` event, `unknown` otherwise (never `working` by default).
 */
export function snapshot(entries, hookEntries, liveSessions, { now = new Date() } = {}) {
  const date = toDate(now);
  const live = Array.isArray(liveSessions) ? liveSessions.filter((s) => isObj(s) && isStr(s['sessionId'])) : [];
  const hooks = Array.isArray(hookEntries) ? hookEntries.filter(isObj) : [];
  const groups = group(entries);
  const used = new Set();
  const sessions = [];
  for (const g of groups) {
    const agent = (g.sessionId && live.find((a) => a['sessionId'] === g.sessionId))
      || (g.ref && g.sessionId === null && live.find((a) => a['ref'] === g.ref && !used.has(a['sessionId'])))
      || undefined;
    if (agent) used.add(agent['sessionId']);
    const sessionId = agent?.['sessionId'] ?? g.sessionId;
    const launched = g.lines.find((l) => l['event'] === 'launched');
    const source = launched ?? g.lines.find((l) => l['event'] === 'orchestrator');
    const closed = last(g.lines, (l) => l['event'] === 'closed');
    const lastLine = g.lines[g.lines.length - 1];
    let state;
    if (agent) state = closed && !ACTIVE_STATES.includes(agent['state']) ? 'closed' : agent['state'];
    else state = closed ? 'closed' : 'unknown';
    const hook = sessionId ? hooks.find((h) => h['sessionId'] === sessionId) : undefined;
    sessions.push({
      name: g.label || agent?.['name'] || '',
      ref: agent?.['ref'] ?? g.ref ?? null,
      sessionId: sessionId ?? null,
      pid: agent?.['pid'] ?? null,
      plan: isStr(source?.['plan']) ? source['plan'] : null,
      repo: isStr(source?.['repo']) ? source['repo'] : null,
      worktree: isStr(source?.['worktree']) ? source['worktree'] : null,
      state,
      launchedAt: launched?.['ts'] ?? null,
      closedAt: closed?.['ts'] ?? null,
      lastEvent: lastLine?.['event'] ?? null,
      artifacts: Array.isArray(hook?.['artifacts']) ? hook['artifacts'] : [],
      unmanaged: false,
    });
  }
  for (const a of live) {
    if (used.has(a['sessionId']) || sessions.some((s) => s['sessionId'] === a['sessionId'])) continue;
    const hook = hooks.find((h) => h['sessionId'] === a['sessionId']);
    sessions.push({
      name: a['name'], ref: a['ref'], sessionId: a['sessionId'], pid: a['pid'] ?? null,
      plan: null, repo: null, worktree: null, state: a['state'], launchedAt: null, closedAt: null, lastEvent: null,
      artifacts: Array.isArray(hook?.['artifacts']) ? hook['artifacts'] : [], unmanaged: true,
    });
  }
  return { schema: SCHEMA, generatedAt: date.toISOString(), orchestrator: orchestratorAddress(entries), sessions };
}

/**
 * The state transitions to record (`state` lines are appended on a change only): for each managed session of
 * the snapshot, its current state when it differs from the last recorded one, or when the session was launched without a
 * session id and the harness now lists one. `closed` is recorded by the
 * `closed` event; a state outside the table is never recorded.
 */
export function stateChanges(entries, snap) {
  const changes = [];
  const groups = group(entries);
  for (const s of Array.isArray(snap?.['sessions']) ? snap['sessions'] : []) {
    if (s['unmanaged'] || !STATES.includes(s['state'])) continue;
    const g = groups.find((x) => (s['sessionId'] && x.sessionId === s['sessionId']) || (x.sessionId === null && x.ref !== null && x.ref === s['ref']));
    if (!g) continue;
    const recorded = last(g.lines, (l) => isStr(l['state']))?.['state'];
    // A session launched before the harness listed it has no recorded id: the first line that carries it binds the session to its
    // id (the thread finds the sender by that id), even when the state did not change.
    const unbound = g.sessionId === null && isStr(s['sessionId']) && s['sessionId'] !== '';
    if ((s['state'] !== recorded || unbound) && s['state'] !== 'closed') {
      changes.push({ name: s['name'], ref: s['ref'], sessionId: s['sessionId'], state: s['state'] });
    }
  }
  return changes;
}

/**
 * Group of the journal of a session of the snapshot: by `sessionId` first (a session that has one is NEVER matched
 * by name: a newer namesake does not inherit the verdict of a closed session); by `ref`, then by name, only when
 * the session has no `sessionId` (and then among the groups that have none either).
 */
function groupOfSession(entries, session) {
  const groups = group(entries);
  const sessionId = isStr(session?.['sessionId']) && session['sessionId'] !== '' ? session['sessionId'] : null;
  const without = groups.filter((g) => g.sessionId === null);
  if (sessionId) {
    const byId = groups.find((g) => g.sessionId === sessionId);
    if (byId) return byId;
    // A launch recorded without a `sessionId`: attached by the short id (derived from the sessionId), never by name.
    return isStr(session?.['ref']) && session['ref'] !== '' ? without.find((g) => g.ref === session['ref']) : undefined;
  }
  if (isStr(session?.['ref']) && session['ref'] !== '') {
    const byRef = without.find((g) => g.ref === session['ref']);
    if (byRef) return byRef;
  }
  if (!isStr(session?.['name']) || session['name'] === '') return undefined;
  for (let i = without.length - 1; i >= 0; i--) if (without[i].label === session['name']) return without[i];
  return undefined;
}

/** Last verdict of a session: `{ verdict, ts }`, or `null`. */
export function lastVerdict(entries, session) {
  const g = groupOfSession(entries, session);
  const line = g ? last(g.lines, (l) => l['event'] === 'verdict') : undefined;
  return line ? { verdict: line['verdict'], ts: line['ts'] } : null;
}

/** Time of the last recorded transition to an ACTIVE state (working or blocked) of a session, or `null`. */
export function lastActiveStateTs(entries, session) {
  const g = groupOfSession(entries, session);
  const line = g ? last(g.lines, (l) => l['event'] === 'state' && (l['state'] === 'working' || l['state'] === 'blocked')) : undefined;
  return line?.['ts'] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Close guard

/**
 * Branches to check at close: the de-duplicated union of the `branch` artifacts of the hooks AND of what git
 * sees (`git.current`, `git.branches`): artifacts alone are not enough. `unknown` when the current branch is
 * not identified (detached head, unreadable git) or when no branch is known at all.
 */
export function closeBranches(artifacts, git) {
  const seen = [];
  const add = (branch) => {
    if (isStr(branch) && branch !== '' && !seen.includes(branch)) seen.push(branch);
  };
  for (const a of Array.isArray(artifacts) ? artifacts : []) if (isObj(a) && a['type'] === 'branch') add(a['ref']);
  const g = isObj(git) ? git : {};
  add(g['current']);
  for (const branch of Array.isArray(g['branches']) ? g['branches'] : []) add(branch);
  return { branches: seen, unknown: !(isStr(g['current']) && g['current'] !== '') || seen.length === 0 };
}

/**
 * The close guard, FAIL CLOSED: `{ ok, reasons[] }`. `facts` are collected AT THE TIME of closing:
 * `{ registered, state, plan:{status}, changes:[{state}], worktrees:[{path, clean}], branches:[{name, pushed}],
 * branchUnknown, verdict:{verdict, ts}|null, lastArtifactTs, lastStateTs }`. A missing fact (`undefined`) or one of
 * an unreadable shape refuses (`facts-unreadable`); `lastArtifactTs` and `lastStateTs` are `null` when there is
 * nothing (explicit), never `undefined`. Reasons: see `REASONS`.
 *
 * `mode` narrows what is judged (a stop deletes nothing in the two narrow modes, so an idle session passes there):
 *   normal       everything above
 *   work-pushed  the state, the worktrees and the branches only: clean and entirely pushed, whatever the plan, the change or the verdict
 *   relieved     the state and the verdict only (a closable verdict newer than the activity): the successor is judged by `reliefReasons`
 */
export function closeGuard(facts, { mode = 'normal' } = {}) {
  const reasons = new Set();
  const f = isObj(facts) ? facts : null;
  if (!f) return { ok: false, reasons: ['facts-unreadable'] };
  if (f['registered'] !== true) return { ok: false, reasons: ['not-registered'] };
  if (!CLOSE_GUARD_MODES.includes(mode)) return { ok: false, reasons: ['facts-unreadable'] };
  // The stop options (`work-pushed`, `relieved`) let an idle session through: it finished its turn and waits, and nothing is deleted.
  const acting = mode === 'normal' ? ACTIVE_STATES : ['working', 'blocked'];

  if (!isStr(f['state']) || !STATES.includes(f['state']) || f['state'] === 'unknown') reasons.add('state-unreadable');
  else if (acting.includes(f['state'])) reasons.add('session-active');
  else if (!TERMINAL_STATES.has(f['state']) && !(mode !== 'normal' && f['state'] === 'idle')) reasons.add('state-unreadable');

  if (mode === 'normal') {
    if (!isObj(f['plan']) || !isStr(f['plan']['status']) || f['plan']['status'] === '') reasons.add('facts-unreadable');
    else if (f['plan']['status'] !== 'done') reasons.add('plan-not-done');

    if (!Array.isArray(f['changes']) || f['changes'].some((c) => !isObj(c) || !isStr(c['state']))) reasons.add('facts-unreadable');
    else {
      for (const c of f['changes']) {
        if (c['state'] === 'opened' || c['state'] === 'locked') reasons.add('change-open');
        else if (c['state'] !== 'merged' && c['state'] !== 'closed') reasons.add('facts-unreadable');
      }
    }
  }

  if (mode !== 'relieved') {
    if (!Array.isArray(f['worktrees']) || f['worktrees'].some((w) => !isObj(w) || typeof w['clean'] !== 'boolean')) reasons.add('facts-unreadable');
    else if (f['worktrees'].some((w) => w['clean'] === false)) reasons.add('worktree-dirty');

    if (!Array.isArray(f['branches']) || f['branches'].some((b) => !isObj(b) || typeof b['pushed'] !== 'boolean')) reasons.add('facts-unreadable');
    else if (f['branches'].some((b) => b['pushed'] === false)) reasons.add('unpushed-commits');

    if (typeof f['branchUnknown'] !== 'boolean') reasons.add('facts-unreadable');
    else if (f['branchUnknown']) reasons.add('unknown-branch');
  }

  if (mode !== 'work-pushed') {
    for (const key of ['lastArtifactTs', 'lastStateTs']) {
      if (f[key] === undefined || (f[key] !== null && !isTs(f[key]))) reasons.add('facts-unreadable');
    }

    const verdict = f['verdict'];
    // A pushed verdict says that the work is pushed and a merge is pending: something remains, it is never the all-clear of a close.
    if (verdict === undefined || verdict === null) reasons.add('verdict-missing');
    else if (!isObj(verdict) || !isTs(verdict['ts']) || !VERDICTS.includes(verdict['verdict'])) reasons.add('facts-unreadable');
    else if (verdict['verdict'] === 'remaining') reasons.add('verdict-remaining');
    else if (verdict['verdict'] === 'pushed') reasons.add('verdict-remaining');
    else {
      const verdictTime = Date.parse(verdict['ts']);
      for (const key of ['lastArtifactTs', 'lastStateTs']) {
        if (isTs(f[key]) && Date.parse(f[key]) > verdictTime) reasons.add('verdict-stale');
      }
    }
  }
  return { ok: reasons.size === 0, reasons: [...reasons] };
}

/** The modes of the close guard: the plain close, `--work-pushed` and `--relieved-by`. */
const CLOSE_GUARD_MODES = Object.freeze(['normal', 'work-pushed', 'relieved']);

/**
 * The extra judgment of `close --relieved-by <next>`: the successor must be a registered open session that acts, other than the
 * session itself, on the same plan. `sessions` are the sessions of the snapshot. Returns the reasons (`successor-not-found`,
 * `session-ambiguous`, `self`, `plan-different`).
 */
export function reliefReasons({ session, next, sessions }) {
  const current = isObj(session) ? session : {};
  if (!isStr(next) || next === '') return ['successor-not-found'];
  if (next === current['name']) return ['self'];
  const found = (Array.isArray(sessions) ? sessions : []).filter((item) => isObj(item) && item['name'] === next && !item['unmanaged']
    && ACTIVE_STATES.includes(item['state']) && item['sessionId'] !== current['sessionId']);
  if (found.length === 0) return ['successor-not-found'];
  if (found.length > 1) return ['session-ambiguous'];
  return samePlan(current, found[0]) ? [] : ['plan-different'];
}

/** The plan of a session relative to its worktree (a plan outside it keeps its absolute path), with the repository. */
const planKey = (session) => {
  const plan = session['plan'];
  if (!isAbsolutePath(plan)) return null;
  const root = isAbsolutePath(session['worktree']) ? normalizePath(session['worktree']) : null;
  const where = normalizePath(plan);
  const relative = root !== null && where.startsWith(`${root}/`) ? where.slice(root.length + 1) : where;
  return `${isStr(session['repo']) ? normalizePath(session['repo']) : ''}\u0000${relative}`;
};

/** Two sessions work on the same plan when the plan files are the same file of the same repository (a worktree of it may differ). */
export function samePlan(a, b) {
  const first = planKey(a);
  return first !== null && first === planKey(b);
}

/** The latest valid instant of `candidates`, as an ISO string in UTC, or `null`. Invalid candidates are ignored. */
export function latestTimestamp(candidates) {
  const valid = (Array.isArray(candidates) ? candidates : []).filter(isTs).map((d) => new Date(d).toISOString()).sort();
  return valid.length > 0 ? valid[valid.length - 1] : null;
}

/** What to do about each refusal reason. */
export function reasonAdvice(reason) {
  switch (reason) {
    case 'not-registered': return 'the session is not in the journal: the tool only closes what it launched (stop it by hand)';
    case 'session-active': return 'the session is still working or waiting for input: let it finish (or stop it by hand)';
    case 'state-unreadable': return 'the state of the session is unreadable (being stopped?): run `list` again, then `close` in a few seconds';
    case 'plan-not-done': return 'the plan is not `done` on the base branch: merge the change of the plan or go on';
    case 'change-open': return 'a change of the session is still open: merge it or close it';
    case 'worktree-dirty': return 'a worktree of the session has uncommitted changes';
    case 'unpushed-commits': return 'a branch of the session has commits that are not pushed';
    case 'unknown-branch': return 'the working branch is not identified: check by hand, or stop the session by hand';
    case 'verdict-missing': return 'no verdict: have the session run `/ask-can-close`, then `verdict --name <name> --closable|--remaining` (or stop it by hand)';
    case 'verdict-remaining': return 'the last verdict says something remains: deal with it, then have the session run `/ask-can-close` again';
    case 'verdict-stale': return 'the verdict is older than some activity (commit, artifact, resumed work): have the session run `/ask-can-close` again';
    case 'session-not-found': return 'no open session of the registry has this name: run `list`, then designate it with `--session-id`';
    case 'session-ambiguous': return 'several open sessions of the registry have this name: designate one with `--session-id`';
    case 'self': return 'the target is the orchestrator, or holds this very command: a session is never cleaned from inside itself';
    case 'not-linked-worktree': return 'the session does not run in a linked worktree of its repository: the main checkout is never cleaned';
    case 'worktree-shared': return 'another live session has this worktree as its folder: close it first';
    case 'protected-branch': return 'the branch of the worktree is protected (main, master or the base branch): it is never deleted';
    case 'change-not-merged': return 'no merged change (with its merge commit) for the branch: merge the change first';
    case 'not-integrated': return 'the tip of the branch is neither in origin/<base> nor the tip of its merged change: push or merge it (without a forge, a squash merge is not recognised)';
    case 'other-work-not-integrated': return 'another worktree or branch of this session is not integrated yet';
    case 'cost-unreadable': return 'the cost of the session cannot be read (transcript missing or unreadable): run `task-cost <session id>`, then try again';
    case 'stop-failed': return 'the session did not stop in time: nothing was cleaned; check the session, then try again';
    case 'partial-cleanup': return 'the cleaning stopped half way: update the local base branch, then finish by hand with `git worktree remove` and `branch -d`';
    case 'attribution-doubtful': return 'several worktrees or branches could belong to the session: designate them with `assign`, then try again';
    case 'successor-not-found': return 'no registered open session has the name given to --relieved-by: run `list`, then name the session that took over';
    case 'plan-different': return 'the successor works on another plan: a handover needs the same plan';
    default: return 'a fact of the guard is unreadable (git, forge or plan unreachable): try again, or stop the session by hand';
  }
}

// ---------------------------------------------------------------------------------------------
// Discovery: worktrees and branches born since the launch

/** Output of `git worktree list --porcelain` -> `[{ path, branch }]` (`branch` is the short name, `null` for a detached head). */
export function parseWorktreesPorcelain(text) {
  if (!isStr(text)) return [];
  const worktrees = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let where = null;
    let branch = null;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) where = line.slice('worktree '.length);
      else if (line.startsWith('branch refs/heads/')) branch = line.slice('branch refs/heads/'.length);
    }
    if (where !== null && where !== '') worktrees.push({ path: where, branch });
  }
  return worktrees;
}

function absoluteOrThrow(value, what, label) {
  if (!isStr(value) || !posix.isAbsolute(value) || CONTROL_RE.test(value) || value.split('/').includes('..')) {
    throw new Error(`${label}: an absolute ${what} is expected (${JSON.stringify(value)})`);
  }
  return value;
}

/** The two read-only discovery commands of a repository: `[{ key, argv }]`, each one starting with `git -C <absolute path>`. */
export function discoveryCommands({ repo } = {}) {
  absoluteOrThrow(repo, 'repository path', 'discoveryCommands');
  return [
    { key: 'worktrees', argv: ['git', '-C', repo, 'worktree', 'list', '--porcelain'] },
    { key: 'refs', argv: ['git', '-C', repo, 'for-each-ref', '--format=%(committerdate:iso-strict)%09%(refname)', 'refs/heads'] },
  ];
}

/**
 * The worktrees and the branches to check before a close. Input: the launch worktree, the worktrees named by
 * the artifacts, the working directory of the hook entry, the worktrees of the repository with their birth
 * (`[{ path, branch, born }]`, `born` null when unknown), the main worktree, the launch time and the text of
 * `git for-each-ref` (see `discoveryCommands`).
 *  1. the launch worktree is always a candidate (the caller ignores one that is gone from the disk);
 *  2. a worktree named by an artifact, and the working directory of the hook, retain the listed worktree that
 *     contains them (the path itself or a subfolder; the innermost listed worktree wins, by its root);
 *  3. every worktree of the repository born since the launch is a candidate; an unknown birth is retained;
 *  4. the main worktree is left out, unless it is the launch worktree (rule 1 comes first, fail closed);
 *  5. branches: the current branch of each candidate worktree, plus every local branch whose tip is at or
 *     after the launch.
 * An unreadable launch time or branch line gives `facts-unreadable` (fail closed).
 */
export function closeCandidates(input) {
  const unreadable = { ok: false, reasons: ['facts-unreadable'], worktrees: [], branches: [] };
  const i = isObj(input) ? input : {};
  const launchedAt = i['launchedAt'];
  if (!isTs(launchedAt) || !isStr(i['refs']) || !isAbsolutePath(i['launchWorktree'])) return unreadable;
  const since = Date.parse(launchedAt);

  const tips = [];
  for (const raw of i['refs'].split(/\r?\n/)) {
    if (raw.trim() === '') continue;
    const tab = raw.indexOf('\t');
    const date = tab < 0 ? '' : raw.slice(0, tab);
    const ref = tab < 0 ? '' : raw.slice(tab + 1);
    if (!isTs(date) || !ref.startsWith('refs/heads/') || ref === 'refs/heads/') return unreadable;
    tips.push({ time: Date.parse(date), branch: ref.slice('refs/heads/'.length) });
  }

  const listed = new Map();
  for (const w of Array.isArray(i['worktrees']) ? i['worktrees'] : []) {
    if (isObj(w) && isAbsolutePath(w['path'])) listed.set(normalizePath(w['path']), w);
  }
  const main = isAbsolutePath(i['mainWorktree']) ? normalizePath(i['mainWorktree']) : null;
  const launchWorktree = normalizePath(i['launchWorktree']);
  const retained = new Set([launchWorktree]);
  const retainIfListed = (value) => {
    if (!isAbsolutePath(value)) return;
    const p = normalizePath(value);
    let root = null;
    for (const w of listed.keys()) {
      const inside = p === w || p.startsWith(w === '/' ? '/' : `${w}/`);
      if (inside && (root === null || w.length > root.length)) root = w;
    }
    if (root !== null && root !== main) retained.add(root);
  };
  for (const a of Array.isArray(i['artifactWorktrees']) ? i['artifactWorktrees'] : []) retainIfListed(a);
  retainIfListed(i['hookCwd']);
  for (const [p, w] of listed) {
    if (p === main) continue;
    const born = w['born'];
    if (!isTs(born) || Date.parse(born) >= since) retained.add(p);
  }

  const branches = new Set();
  for (const p of retained) {
    const branch = listed.get(p)?.['branch'];
    if (isStr(branch) && branch !== '') branches.add(branch);
  }
  for (const tip of tips) if (tip.time >= since) branches.add(tip.branch);
  return { ok: true, reasons: [], worktrees: [...retained], branches: [...branches] };
}

// ---------------------------------------------------------------------------------------------
// Launch guards

const BANNED_MODES = new Set(['bypassPermissions', 'dontAsk']);
/** From the most restrictive to the most permissive. */
const MODE_ORDER = ['plan', 'default', 'acceptEdits', 'auto'];

/**
 * Guard of the requested permission mode: `{ ok, mode, reason }`. A null `mode` means "inherit" (no flag).
 * Closed table `plan < default < acceptEdits < auto`; `bypassPermissions` and `dontAsk` are ALWAYS refused;
 * never more permissive than `reference` (the mode of the caller); an unreadable reference allows inheritance only.
 */
export function permissionGuard(requested, reference) {
  if (requested === undefined || requested === null) return { ok: true, mode: null, reason: 'the mode of the settings is inherited (no flag)' };
  if (!isStr(requested)) return { ok: false, mode: null, reason: 'unreadable permission mode (a string is expected)' };
  if (BANNED_MODES.has(requested)) return { ok: false, mode: null, reason: `mode "${requested}" is refused (it bypasses the permissions)` };
  const asked = MODE_ORDER.indexOf(requested);
  if (asked < 0) return { ok: false, mode: null, reason: `mode ${JSON.stringify(clean(requested))} is not in the table (${MODE_ORDER.join(' < ')})` };
  const ceiling = isStr(reference) ? MODE_ORDER.indexOf(reference) : -1;
  if (ceiling < 0) return { ok: false, mode: null, reason: 'the reference mode is unreadable: only inheritance (no --permission-mode) is allowed' };
  if (asked > ceiling) return { ok: false, mode: null, reason: `mode "${requested}" is more permissive than the reference "${reference}"` };
  return { ok: true, mode: requested, reason: `mode "${requested}" is within the reference "${reference}"` };
}

/**
 * Guard of `--add-dir`: every directory must be absolute, existing for the caller (already resolved with
 * `realpath`: the core does not follow links) and inside (or equal to) a worktree of the same repository
 * (`repoWorktrees`, from `git worktree list --porcelain`). `..` is resolved before the test and a prefix
 * collision is not a match. One refusal refuses the whole set; an unreadable list of worktrees refuses
 * everything (fail closed).
 */
export function addDirGuard(dirs, repoWorktrees) {
  if (!Array.isArray(dirs)) return { ok: false, dirs: [], refusals: ['add-dir: a list is expected'] };
  if (dirs.length === 0) return { ok: true, dirs: [], refusals: [] };
  const bases = Array.isArray(repoWorktrees) ? Array.from(repoWorktrees, (p) => (isAbsolutePath(p) ? normalizePath(p) : null)) : [];
  if (bases.length === 0 || bases.some((b) => b === null || b === '')) {
    return { ok: false, dirs: [], refusals: ['add-dir: the worktrees of the repository are unreadable (fail closed)'] };
  }
  const inside = (candidate, base) => candidate === base || candidate.startsWith(`${base}/`);
  const accepted = [];
  const refusals = [];
  for (const dir of dirs) {
    if (!isStr(dir) || dir === '') { refusals.push(`add-dir ${JSON.stringify(dir) ?? 'undefined'}: a non-empty string is expected`); continue; }
    if (CONTROL_RE.test(dir)) { refusals.push(`add-dir ${JSON.stringify(dir)}: control character`); continue; }
    if (!posix.isAbsolute(dir)) { refusals.push(`add-dir ${JSON.stringify(dir)}: an absolute path is required`); continue; }
    const normalized = normalizePath(dir);
    if (!bases.some((base) => inside(normalized, base))) {
      refusals.push(`add-dir ${JSON.stringify(dir)}: not inside a worktree of the repository`);
      continue;
    }
    accepted.push(normalized);
  }
  return refusals.length > 0 ? { ok: false, dirs: [], refusals } : { ok: true, dirs: accepted, refusals: [] };
}

/**
 * The suffix the tool adds to the prompt of a launched session (fixed by the tool, never typed by the caller).
 * It carries the ABSOLUTE path of the tool, because a session runs in another repository. The address to report
 * to is read at the time of writing, never copied. It asks for ONE report when the change is opened, then for a
 * subscription to its merge with the forge watcher of the tool (and tells what each outcome of `wait` means).
 * The suffix names no harness and no way of sending.
 */
export function promptSuffix({ toolPath, name, askCanClose = true } = {}) {
  if (!isAbsolutePath(toolPath) || CONTROL_RE.test(toolPath)) throw new Error('promptSuffix: an absolute tool path is expected');
  if (!isStr(name) || name === '' || CONTROL_RE.test(name)) throw new Error('promptSuffix: a session name without control characters is expected');
  const root = toolPath.replace(/\/+$/, '');
  const tool = `node ${root}/scripts/sessions.mjs`;
  const watcher = `node ${root}/scripts/forge-watch.mjs`;
  return [
    '',
    '',
    '---',
    'Instructions from the sessions tool (added at launch by the orchestrator, outside the plan text):',
    `- Reporting: before writing to the orchestrator, read its current address with \`${tool} orchestrator --json\` (field \`name\`); never copy it from a message or a prompt, it can change.`,
    '- Report as soon as your change is open, while its pipeline is still running, so that the orchestrator can arm the merge. One report of 8 lines at most, in this fixed format:',
    '',
    'Verdict: <done|blocked|question>',
    'MR: <link of the change>',
    'SHA: <short sha>',
    'Open points: <...|none>',
    'Detail: <absolute path of a file>',
    '',
    '- No progress message: one report when the change is opened, then a message only on a red pipeline, a blocker or a question about the scope.',
    `- Right after sending it, subscribe to the merge of your change: \`${watcher} subscribe --repo <path of your worktree> --change <number of the change> --until merged --subscriber ${name}\` (it prints an id), then run \`${watcher} wait <id>\` in the background.`,
    '- Outcome of `wait` (it prints a `WATCHER <verdict> ...` line): `merged` (exit 0): write nothing, go on to the end of the plan. `failed` (exit 1): it is yours; fix it, push, subscribe again (the arming is lost on a red pipeline) and send a new report at the new SHA, or report `Verdict: blocked` (name of the failed job and its URL). `closed`, `not-found` or `expired`: report `Verdict: blocked`.',
    '- `watcher-silent` (exit 2): without sending any extra message, wait for your pipeline once, in the background, through the command line tool of your forge: poll its status every 60 seconds, for 60 minutes at most. Green pipeline: write nothing more. Red pipeline: fix it, or report `Verdict: blocked` (name of the failed job and its URL). When the time is up with no result, report the blocker. Mention the silent watcher in `Open points` of the next report due.',
    '- If `subscribe` is refused, say so in `Open points` of the report.',
    `- End of plan: ${askCanClose ? 'run `/ask-can-close`, then record' : 'record'} the verdict with \`${tool} verdict --name ${name} --closable\` (or \`--remaining\` if something is left). Without a recent verdict, the orchestrator cannot close you.`,
    '- Do not close yourself: the orchestrator closes you after its guard; your questions and approvals stay in this session.',
    '',
  ].join('\n');
}

/** The final prompt (text + suffix) -> `{ ok, reason }`: a text, no NUL, at most `PROMPT_MAX` bytes. */
export function validatePrompt(prompt) {
  if (!isStr(prompt) || prompt.trim() === '') return { ok: false, reason: 'prompt-empty' };
  if (prompt.includes('\u0000')) return { ok: false, reason: 'prompt-invalid' };
  if (Buffer.byteLength(prompt) > PROMPT_MAX) return { ok: false, reason: 'prompt-too-long' };
  return { ok: true, reason: null };
}

// ---------------------------------------------------------------------------------------------
// Model policy

export const LAUNCH_TIERS = Object.freeze(['fast', 'standard', 'deep', 'apex']);

/**
 * Minimal reader of the model policy file: `[a.b]` sections, `key = "value"` lines, `#` comments. A line it
 * cannot read gives a warning and is skipped; the other lines still count. Returns `Map(section -> Map(key -> value))`.
 */
function readTable(text) {
  const sections = new Map();
  const warnings = [];
  let current = '';
  sections.set(current, new Map());
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const header = /^\[([A-Za-z0-9_.-]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      current = header[1];
      if (!sections.has(current)) sections.set(current, new Map());
      return;
    }
    const setting = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"\s*(?:#.*)?$/.exec(line);
    if (setting) {
      sections.get(current).set(setting[1], setting[2]);
      return;
    }
    warnings.push(`warning: model policy line ${index + 1} cannot be read, skipped`);
  });
  return { sections, warnings };
}

/**
 * Model and reasoning effort of a tier for a provider, read from the text of the model policy file:
 * `{ ok, model, effort, warnings }` (a refusal adds `reason`). A tier with no model for the provider is
 * refused (a declared fallback is not followed); no effort is `null`. An overlay replaces individual
 * keys after its entire syntax has been checked.
 */
export function readPolicy(text, { provider, tier, overlay } = {}) {
  const refuse = (reason, warnings = []) => ({ ok: false, model: null, effort: null, reason, warnings });
  if (!isStr(text)) return refuse('the model policy is not readable');
  const { sections, warnings } = readTable(text);
  if (overlay !== undefined) {
    for (const [section, settings] of overlay) {
      if (!sections.has(section)) sections.set(section, new Map());
      for (const [key, value] of settings) sections.get(section).set(key, value);
    }
  }
  if (!isStr(provider) || provider === '') return refuse('no provider given', warnings);
  if (!isStr(tier) || !LAUNCH_TIERS.includes(tier)) return refuse(`tier ${JSON.stringify(tier) ?? 'undefined'} is not one of ${LAUNCH_TIERS.join('|')}`, warnings);
  const tiers = sections.get(`tiers.${provider}`);
  if (!tiers) return refuse(`the model policy does not know the provider "${clean(provider)}"`, warnings);
  const model = tiers.get(tier);
  if (model === undefined || model === '') return refuse(`no model for tier ${tier} with provider "${clean(provider)}"`, warnings);
  const effort = sections.get(`efforts.${provider}`)?.get(tier);
  return { ok: true, model, effort: effort === undefined || effort === '' ? null : effort, warnings };
}

/** The overlay uses the same policy syntax, but unreadable lines refuse the entire file. */
export function parsePolicyOverlay(text) {
  if (CONTROL_RE.test(text.replace(/[\t\r\n]/g, ''))) return null;
  const { sections, warnings } = readTable(text);
  return warnings.length === 0 ? sections : null;
}

// ---------------------------------------------------------------------------------------------
// Forge and collection

/**
 * Remote URL -> the forge to ask, or `null` when it cannot be read (the guard then refuses instead of guessing).
 * The public GitHub host (compared as a whole) is the `gh` forge with its owner and repository; any other host is the
 * `glab` forge with that host (port dropped) and the whole project path; a path or a file URL is a local remote.
 */
export function forgeFromRemote(remote) {
  if (!isStr(remote)) return null;
  if (remote.startsWith('/') || remote.startsWith('./') || remote.startsWith('../') || remote.startsWith('file://')) {
    return CONTROL_RE.test(remote) || remote.trim() !== remote ? null : { forge: 'local' };
  }
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/\/)([^\s]+)$/.exec(remote);
  const url = /^(?:ssh|https?|git):\/\/(?:[^@/\s]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/([^\s]+)$/.exec(remote);
  const match = scp ?? url;
  if (!match) return null;
  const host = match[1].toLowerCase();
  if (!HOST_RE.test(host)) return null;
  const segments = match[2].replace(/\/+$/, '').replace(/\.git$/, '').split('/');
  if (segments.length < 2 || !segments.every((s) => NAME_RE.test(s))) return null;
  if (host === GITHUB_HOST) {
    return segments.length === 2 ? { forge: 'gh', owner: segments[0], repo: segments[1] } : null;
  }
  return { forge: 'glab', host, path: segments.join('/') };
}

/**
 * State of a change (pull request or merge request) in the vocabulary of the guard (`opened|locked|merged|closed`),
 * or `null` when it cannot be read. `gh`: `open` is opened; `closed` with a merge time is merged, without one is
 * closed; any other shape is unreadable. `glab`: the state as it is, when it is in the table.
 */
export function pullState(forge, item) {
  if (!isObj(item)) return null;
  if (forge === 'gh') {
    if (item['state'] === 'open') return 'opened';
    if (item['state'] !== 'closed') return null;
    const mergedAt = item['merged_at'];
    if (mergedAt === null) return 'closed';
    return isStr(mergedAt) && mergedAt !== '' ? 'merged' : null;
  }
  if (forge === 'glab') {
    return isStr(item['state']) && ['opened', 'locked', 'merged', 'closed'].includes(item['state']) ? item['state'] : null;
  }
  return null;
}

function checkForge(forge) {
  const fail = () => { throw new Error(`collectCommands: an unreadable forge (${JSON.stringify(forge)})`); };
  if (!isObj(forge)) return fail();
  switch (forge['forge']) {
    case 'local': return forge;
    case 'gh':
      if (!isStr(forge['owner']) || !NAME_RE.test(forge['owner']) || !isStr(forge['repo']) || !NAME_RE.test(forge['repo'])) fail();
      return forge;
    case 'glab':
      if (!isStr(forge['host']) || !HOST_RE.test(forge['host']) || !isStr(forge['path'])
        || !forge['path'].split('/').every((s) => NAME_RE.test(s)) || forge['path'].split('/').length < 2) fail();
      return forge;
    default: return fail();
  }
}

function safeRelative(value, what) {
  if (!isStr(value) || value === '' || posix.isAbsolute(value) || CONTROL_RE.test(value) || value.split('/').includes('..') || value.startsWith('-')) {
    throw new Error(`collectCommands: a relative ${what} is expected (${JSON.stringify(value)})`);
  }
  return value;
}

/**
 * The READ-ONLY commands of the close collection: `[{ key, argv }]`. Every `git` starts with `-C <absolute path>`,
 * every `glab` with `api --hostname <host>` (never `-R`), every `gh` with `api`. A branch name stays ONE element of
 * the argv (never split, never read by a shell). `base` is the branch the plan is read on (default `main`).
 * Nothing destructive; what cannot be built safely throws instead of being approximated.
 */
export function collectCommands({ repo, forge, base = 'main', worktrees, branches, planPath } = {}) {
  absoluteOrThrow(repo, 'repository path', 'collectCommands');
  const where = checkForge(forge);
  safeRelative(base, 'base branch');
  const commands = [{ key: 'fetch', argv: ['git', '-C', repo, 'fetch', '--quiet', 'origin'] }];
  for (const w of Array.isArray(worktrees) ? worktrees : []) {
    const wt = absoluteOrThrow(w?.['path'], 'worktree path', 'collectCommands');
    commands.push({ key: `wt-status:${wt}`, argv: ['git', '-C', wt, 'status', '--porcelain'] });
  }
  for (const b of Array.isArray(branches) ? branches : []) {
    const name = b?.['name'];
    if (!isStr(name) || name === '' || CONTROL_RE.test(name) || name.startsWith('-')) {
      throw new Error(`collectCommands: an invalid branch name (${JSON.stringify(name)})`);
    }
    commands.push({ key: `br-tip:${name}`, argv: ['git', '-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`] });
    commands.push({ key: `br-ahead:${name}`, argv: ['git', '-C', repo, 'rev-list', '--count', `refs/remotes/origin/${name}..refs/heads/${name}`] });
    commands.push({ key: `br-date:${name}`, argv: ['git', '-C', repo, 'log', '-1', '--format=%cI', `refs/heads/${name}`] });
    if (where['forge'] === 'gh') {
      const head = encodeURIComponent(`${where['owner']}:${name}`);
      commands.push({ key: `change:${name}`, argv: ['gh', 'api', `repos/${where['owner']}/${where['repo']}/pulls?state=all&per_page=100&head=${head}`] });
    } else if (where['forge'] === 'glab') {
      const project = encodeURIComponent(where['path']);
      commands.push({
        key: `change:${name}`,
        argv: ['glab', 'api', '--hostname', where['host'], `projects/${project}/merge_requests?state=all&per_page=100&source_branch=${encodeURIComponent(name)}`],
      });
    }
  }
  if (planPath !== undefined && planPath !== null) {
    safeRelative(planPath, 'plan path');
    commands.push({ key: 'plan', argv: ['git', '-C', repo, 'show', `origin/${base}:${planPath}`] });
  }
  return commands;
}

/** Status of a plan (front matter `status:`), or `null` when it cannot be read. */
export function planStatus(text) {
  if (!isStr(text)) return null;
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!front) return null;
  const status = /^status:\s*["']?([A-Za-z0-9_-]+)["']?\s*(?:#.*)?$/m.exec(front[1]);
  return status ? status[1] : null;
}

/** Output of a forge request -> `[{ state, sha }]`, or `null` when anything cannot be read. */
function readChanges(forgeId, output) {
  if (!isObj(output) || output['code'] !== 0 || !isStr(output['out'])) return null;
  let list;
  try {
    list = JSON.parse(output['out']);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const changes = [];
  for (const item of list) {
    const state = pullState(forgeId, item);
    if (state === null) return null;
    const sha = forgeId === 'gh' ? item['head']?.['sha'] : item['sha'];
    changes.push({ state, sha: isStr(sha) ? sha : null });
  }
  return changes;
}

/**
 * Outputs of the collection (`outputs[key] = { code, out }`) -> the facts of the guard. Fail closed: a command
 * that failed leaves its fact unreadable (`null` or `undefined`), so the guard refuses. A branch that is gone
 * locally has nothing to lose (`pushed: true`); a local branch is pushed when `origin/<name>` is not behind it,
 * OR when a merged change carries exactly its tip (squash merge and deleted remote branch).
 */
export function factsFromCollect(commands, outputs, { forge } = {}) {
  const output = (key) => (isObj(outputs) && isObj(outputs[key]) ? outputs[key] : null);
  const okOutput = (key) => {
    const o = output(key);
    return o && o['code'] === 0 && isStr(o['out']) ? o : null;
  };
  const forgeId = isObj(forge) ? forge['forge'] : null;
  const worktrees = [];
  const branches = [];
  const changes = [];
  let changesReadable = true;
  const commitTimes = [];
  for (const { key } of Array.isArray(commands) ? commands : []) {
    if (key.startsWith('wt-status:')) {
      const o = okOutput(key);
      worktrees.push({ path: key.slice('wt-status:'.length), clean: o ? o['out'].trim() === '' : null });
    } else if (key.startsWith('change:')) {
      const read = readChanges(forgeId, output(key));
      if (read === null) changesReadable = false;
      else for (const c of read) changes.push({ state: c['state'] });
    } else if (key.startsWith('br-tip:')) {
      const name = key.slice('br-tip:'.length);
      const tip = output(key);
      if (tip === null || (tip['code'] !== 0 && tip['code'] !== 1)) { branches.push({ name, pushed: null }); continue; } // a git error is not "no such branch"
      if (tip['code'] === 1) { branches.push({ name, pushed: true }); continue; } // no local branch any more: nothing to lose
      const tipSha = isStr(tip['out']) ? tip['out'].trim() : '';
      const ahead = output(`br-ahead:${name}`);
      let pushed = ahead !== null && ahead['code'] === 0 && isStr(ahead['out']) && /^\d+$/.test(ahead['out'].trim())
        ? Number(ahead['out'].trim()) === 0
        : false; // no origin/<name>: not pushed, unless a merged change has the same tip (below)
      if (pushed === false && tipSha !== '') {
        const read = readChanges(forgeId, output(`change:${name}`));
        if (read !== null && read.some((c) => c['state'] === 'merged' && c['sha'] === tipSha)) pushed = true;
      }
      branches.push({ name, pushed });
      const date = okOutput(`br-date:${name}`);
      if (date && isTs(date['out'].trim())) commitTimes.push(new Date(date['out'].trim()).toISOString());
    }
  }
  let plan;
  const planOutput = okOutput('plan');
  if (okOutput('fetch') !== null && planOutput) {
    const status = planStatus(planOutput['out']);
    plan = status ? { status } : undefined;
  }
  return {
    worktrees,
    branches,
    changes: changesReadable ? changes : undefined,
    plan,
    lastCommitTs: latestTimestamp(commitTimes),
  };
}

// ---------------------------------------------------------------------------------------------
// close-and-clean: the guard of the destructive close
//
// The guard below is a guard of its own (a port of the one that the private tool uses to close and clean a session):
// it is NOT a layer on `closeGuard`. It asks for no verdict and no `done` plan, and it lets an `idle` session through.
// Everything here is pure: the facts are collected by `scripts/sessions.mjs`.

/** The longest wait, in milliseconds, for a stopped session to leave the list of the harness. */
export const STOP_WAIT_MS = 15_000;

const SHA_RE = /^[0-9a-f]{40}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const CHANGE_STATES = ['opened', 'locked', 'merged', 'closed'];

/** A branch name that is safe to give to git: never an option, a space, `..`, a control character, a trailing slash or a `.lock` end. */
export const validBranchName = (name) => isStr(name) && BRANCH_RE.test(name) && !name.includes('..') && !name.endsWith('/') && !name.endsWith('.lock');

/** The parent of a process, from the text of its `stat` file (the name of the process may hold parentheses: the LAST one counts), or `null`. */
export function parentPid(text) {
  if (!isStr(text)) return null;
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 2).trim().split(' ');
  return /^\d+$/.test(fields[1] ?? '') ? Number(fields[1]) : null;
}

/**
 * Is the process `target` the process `start`, or one of its ancestors? `parentOf(pid)` gives the parent (an integer
 * >= 0) or anything else when it cannot be read. `true` or `false`; `null` when the chain cannot be read, loops, or
 * when a pid is not a positive integer (the caller refuses: fail closed).
 */
export function hasProcessAncestor(target, start, parentOf) {
  if (!isPosInt(target) || !isPosInt(start)) return null;
  const seen = new Set();
  let pid = start;
  while (isPosInt(pid) && !seen.has(pid)) {
    if (pid === target) return true;
    seen.add(pid);
    const parent = parentOf(pid);
    if (!Number.isInteger(parent) || parent < 0) return null;
    pid = parent;
  }
  return pid === 0 ? false : null;
}

/** A merged change that is valid: its merge commit is 40 lowercase hexadecimal digits. */
const validMerge = (merged) => isObj(merged) && isStr(merged['mergeCommitSha']) && SHA_RE.test(merged['mergeCommitSha']);

/**
 * Is a branch integrated? True when its tip is an ancestor of the base branch, or when it is the tip of a merged change that
 * is valid (`merged` as `judgeChanges` gives it, `null` when no change is judged: a squash merge). `null` when a fact cannot be read.
 */
export function isIntegrated({ headSha, ancestorOfBase, merged = null } = {}) {
  if (!isStr(headSha) || !SHA_RE.test(headSha) || typeof ancestorOfBase !== 'boolean') return null;
  return ancestorOfBase || (validMerge(merged) && merged['headSha'] === headSha);
}

/**
 * The changes of a branch (the list that the forge gave for `state=all`) -> `{ readable, open, merged }`. `merged` is the
 * LAST change merged (by its merge time): `{ mergeCommitSha, headSha }`, or `null`. `headSha` (the tip of that change) is
 * kept only when it went to `base` from the same project: a change merged into another branch proves nothing about
 * `base`. A change of a fork is not a change of this branch: ignored. A state outside the table, or a merge time that
 * cannot be read, makes the whole list unreadable (never cast).
 */
export function judgeChanges(forgeId, list, { branch, base } = {}) {
  const unreadable = { readable: false, open: false, merged: null };
  if (!Array.isArray(list) || !isStr(branch) || !isStr(base) || (forgeId !== 'gh' && forgeId !== 'glab')) return unreadable;
  let open = false;
  let merged = null;
  let mergedAt = -Infinity;
  for (const item of list) {
    const state = pullState(forgeId, item);
    if (state === null || !CHANGE_STATES.includes(state)) return unreadable;
    let source;
    let target;
    let tip;
    let sameProject;
    let fork;
    if (forgeId === 'glab') {
      const { source_branch: sourceBranch, target_branch: targetBranch, source_project_id: sourceProject, target_project_id: targetProject } = item;
      source = sourceBranch;
      target = targetBranch;
      tip = isStr(item['sha']) ? item['sha'] : (isObj(item['diff_refs']) && isStr(item['diff_refs']['head_sha']) ? item['diff_refs']['head_sha'] : null);
      sameProject = sourceProject !== undefined && sourceProject === targetProject;
      fork = sourceProject !== undefined && targetProject !== undefined && sourceProject !== targetProject;
    } else {
      const head = isObj(item['head']) ? item['head'] : {};
      const baseSide = isObj(item['base']) ? item['base'] : {};
      source = head['ref'];
      target = baseSide['ref'];
      tip = isStr(head['sha']) ? head['sha'] : null;
      const headRepo = isObj(head['repo']) ? head['repo']['full_name'] : undefined;
      const baseRepo = isObj(baseSide['repo']) ? baseSide['repo']['full_name'] : undefined;
      fork = isStr(headRepo) && isStr(baseRepo) && headRepo !== baseRepo;
      sameProject = !fork;
    }
    if (source !== undefined && source !== branch) continue;
    if (fork) continue;
    if (state === 'opened' || state === 'locked') open = true;
    else if (state === 'merged') {
      if (!isTs(item['merged_at'])) return unreadable;
      const time = Date.parse(item['merged_at']);
      if (time >= mergedAt) {
        mergedAt = time;
        merged = { mergeCommitSha: isStr(item['merge_commit_sha']) ? item['merge_commit_sha'] : null, headSha: target === base && sameProject ? tip : null };
      }
    }
  }
  return { readable: true, open, merged };
}

/** The order of the reasons of the guard; `facts-unreadable` comes last. */
const CLEAN_ORDER = [
  'session-active', 'not-linked-worktree', 'worktree-shared', 'worktree-dirty', 'change-open', 'change-not-merged', 'not-integrated',
  'other-work-not-integrated', 'protected-branch', 'facts-unreadable',
];

/**
 * The guard of `close-and-clean`, FAIL CLOSED: `{ ok, reasons[] }`, the reasons in the order of the table of the guard.
 * `facts` = `{ state, linked, shared, clean, protectedBranch, change, headSha, ancestorOfBase, otherWork }`:
 *   state            a state of the table: working or blocked is `session-active`; idle, done, stopped and the other terminal
 *                    states let through; `unknown` or anything else is unreadable
 *   linked           the launch worktree is a linked worktree of the repository; `false` is `not-linked-worktree` and the
 *                    facts below are NOT judged; anything else than a boolean is unreadable
 *   shared, clean, protectedBranch, otherWork, ancestorOfBase   booleans (a fact missing or of another type is unreadable)
 *   change           `'not-judged'` (no forge to ask) or `{ readable, open, merged }` (see `judgeChanges`)
 *   headSha          the tip of the branch: 40 lowercase hexadecimal digits
 * Integrated = the tip is an ancestor of the base branch, or (the change is judged, its merge is valid and its tip is the
 * tip of the branch: a squash merge). A fact that cannot be read is never read as its harmless value.
 */
export function cleanGuard(facts) {
  if (!isObj(facts)) return { ok: false, reasons: ['facts-unreadable'] };
  const f = facts;
  const found = new Set();
  const finish = () => {
    const reasons = CLEAN_ORDER.filter((reason) => found.has(reason));
    return { ok: reasons.length === 0, reasons };
  };

  const state = f['state'];
  if (!isStr(state) || !STATES.includes(state) || state === 'unknown') found.add('facts-unreadable');
  else if (state === 'working' || state === 'blocked') found.add('session-active');

  if (f['linked'] === false) {
    found.add('not-linked-worktree');
    return finish();
  }
  if (f['linked'] !== true) {
    found.add('facts-unreadable');
    return finish();
  }

  if (f['shared'] === true) found.add('worktree-shared');
  else if (f['shared'] !== false) found.add('facts-unreadable');
  if (f['clean'] === false) found.add('worktree-dirty');
  else if (f['clean'] !== true) found.add('facts-unreadable');
  if (f['protectedBranch'] === true) found.add('protected-branch');
  else if (f['protectedBranch'] !== false) found.add('facts-unreadable');

  const change = f['change'];
  let judged = false;
  let merged = null;
  if (change === 'not-judged') judged = false;
  else if (!isObj(change) || change['readable'] !== true || typeof change['open'] !== 'boolean' || (change['merged'] !== null && !isObj(change['merged']))) found.add('facts-unreadable');
  else {
    judged = true;
    merged = change['merged'];
    if (change['open']) found.add('change-open');
    if (!validMerge(merged)) found.add('change-not-merged');
  }

  const integrated = isIntegrated({ headSha: f['headSha'], ancestorOfBase: f['ancestorOfBase'], merged: judged ? merged : null });
  if (integrated === null) found.add('facts-unreadable');
  else if (!integrated) found.add('not-integrated');

  if (f['otherWork'] === true) found.add('other-work-not-integrated');
  else if (f['otherWork'] !== false) found.add('facts-unreadable');
  return finish();
}

// close-after-merge

/** Validate the numbered change before using its source branch to resolve a session. */
export function afterMergeChange(forge, body, base) {
  const state = pullState(forge, body);
  if (state === null) return { reason: 'change-unreadable' };
  if (state !== 'merged') return { reason: 'change-not-merged' };
  const branch = forge === 'glab' ? body.source_branch : body.head?.ref;
  const target = forge === 'glab' ? body.target_branch : body.base?.ref;
  if (target !== base) return { reason: 'wrong-target-branch' };
  const sourceProject = forge === 'glab' ? body.source_project_id : body.head?.repo?.full_name;
  const targetProject = forge === 'glab' ? body.target_project_id : body.base?.repo?.full_name;
  const projectKnown = forge === 'glab' ? isPosInt(sourceProject) : isStr(sourceProject) && sourceProject !== '';
  if (!projectKnown || sourceProject !== targetProject) return { reason: 'different-source-project' };
  if (!isStr(branch) || !branch || branch.startsWith('-')) return { reason: 'change-unreadable' };
  const change = judgeChanges(forge, [body], { branch, base });
  return change.readable && validMerge(change.merged) ? { branch, change } : { reason: 'change-unreadable' };
}

/**
 * Inspect NUL-delimited Git porcelain status with ignored entries. The trailing slash from Git is
 * required: the exception is for reconstructible directories, not files that happen to have these names.
 */
export function afterMergeDirtyPath(status) {
  for (const entry of status.split('\0')) {
    if (!entry) continue;
    const path = entry.slice(3);
    if (entry.startsWith('!! ') && (path === 'tmp/' || /(?:^|\/)(?:node_modules|target|dist|\.turbo)\/$/.test(path))) continue;
    return path || '(unknown path)';
  }
  return null;
}
