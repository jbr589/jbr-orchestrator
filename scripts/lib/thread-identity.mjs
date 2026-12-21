// thread-identity.mjs: who is who, read from the registry journal. PURE: the journal lines and the hook entries are arguments.
//
// The registry journal (`journal.jsonl`, parsed by `parseJournal` of `sessions-core.mjs`) is the only source:
//   - a `launched` line is a session of the tool; its additive fields are `sessionNumber` (the number, `S<n>` is its address),
//     `harness` (the adapter id: `claude-code` or `opencode`; absent means `claude-code`; the thread names them `claude` and `opencode`), `launcherSessionId` and `worktree`;
//   - a session is closed once a later `closed` line matches it;
//   - an `orchestrator` line names a session that plays the role of the orchestrator, `S0`; every session id that ever appears on
//     such a line belongs to the lineage and signs as `S0`.
//
// A launch that could not read the session id of the new session (the harness is slow to list it) leaves a `launched` line with no
// `sessionId`. Such a session is bound to its id in two ways, both read here:
//   1. a later line of the journal that carries the same `ref` and a `sessionId` (`sessions.mjs status` records one as soon as the
//      harness lists the session);
//   2. the hook entry `<sessionId>.json` of the registry folder when it carries the name of the session.
// With neither, the caller is refused (`sender-unresolved`) and the message names the repair: `sessions.mjs status`.
//
// Identity is not authentication: it only tells honest sessions apart. Judges: `test/thread-cli.test.mjs`, `test/sessions-number.test.mjs`.

import { ThreadRefusal, formatAddress, parseAddress } from './thread-core.mjs';

const isText = (value) => typeof value === 'string' && value !== '';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNumber = (value) => Number.isSafeInteger(value) && value >= 1;

/** The adapter id recorded on a `launched` line -> the harness of the thread. */
export const THREAD_HARNESS = Object.freeze(new Map([['claude-code', 'claude'], ['opencode', 'opencode']]));

const REPAIR = 'a session launched before the harness listed it is found again once `sessions.mjs status` has recorded its id';

/** The id that a `launched` line is bound to: its own `sessionId`, else the one of a later line with the same `ref`; else `null`. */
function boundSessionId(entries, launchedIndex) {
  const line = entries[launchedIndex];
  if (isText(line.sessionId)) return line.sessionId;
  if (!isText(line.ref)) return null;
  const later = entries.slice(launchedIndex + 1).find((entry) => entry.event !== 'launched' && isText(entry.sessionId) && entry.ref === line.ref);
  return later ? later.sessionId : null;
}

function isClosed(entries, launchedIndex, sessionId) {
  const line = entries[launchedIndex];
  return entries.slice(launchedIndex + 1).some((entry) => {
    if (entry.event !== 'closed') return false;
    if (sessionId && entry.sessionId) return entry.sessionId === sessionId;
    if (isText(line.ref) && isText(entry.ref)) return entry.ref === line.ref;
    return !sessionId && !entry.sessionId && entry.name === line.name;
  });
}

/**
 * The sessions of the journal, one per `launched` line, in order: `{ name, number, harness, sessionId, worktree, open, ref }`
 * (`number` is `null` for a session launched before numbers existed). A line whose `harness` is outside the table is left out
 * with a WARN. Returns `{ sessions, warnings }`.
 */
export function threadSessions(entries) {
  const lines = Array.isArray(entries) ? entries.filter(isObject) : [];
  const sessions = [];
  const warnings = [];
  lines.forEach((line, index) => {
    if (line.event !== 'launched' || !isText(line.name)) return;
    const recorded = line.harness === undefined ? 'claude-code' : line.harness;
    const harness = THREAD_HARNESS.get(recorded);
    if (harness === undefined) {
      warnings.push(`WARN thread: session ${line.name}: harness ${JSON.stringify(recorded)} is outside the table; session left out`);
      return;
    }
    const sessionId = boundSessionId(lines, index);
    sessions.push({
      name: line.name,
      number: isNumber(line.sessionNumber) ? line.sessionNumber : null,
      harness,
      sessionId,
      worktree: isText(line.worktree) ? line.worktree : null,
      open: !isClosed(lines, index, sessionId),
      ref: isText(line.ref) ? line.ref : null,
      lateBinding: !isText(line.sessionId),
    });
  });
  return { sessions, warnings };
}

/** The `orchestrator` lines of the journal: `{ lineage, current }` (every session id ever named, and the last line that has a name). */
export function orchestratorOf(entries) {
  const lines = (Array.isArray(entries) ? entries : []).filter((line) => isObject(line) && line.event === 'orchestrator' && isText(line.name));
  const lineage = new Map();
  for (const line of lines) if (isText(line.sessionId)) lineage.set(line.sessionId, line.name);
  const current = lines.at(-1) ?? null;
  return { lineage, current };
}

/** The next session number: the largest `sessionNumber` of the journal and the high mark, plus one. Never a number that was given. */
export function nextSessionNumber(entries, highMark = null) {
  let high = isNumber(highMark) ? highMark : 0;
  for (const line of Array.isArray(entries) ? entries : []) {
    if (isObject(line) && line.event === 'launched' && isNumber(line.sessionNumber)) high = Math.max(high, line.sessionNumber);
  }
  return high + 1;
}

/** `{ S0: <name>, S<n>: <name> }`, for the display of a line. */
export function addressNames(entries) {
  const names = {};
  for (const session of threadSessions(entries).sessions) if (session.number !== null) names[formatAddress(session.number)] = session.name;
  const { current } = orchestratorOf(entries);
  if (current) names.S0 = current.name;
  return names;
}

function sessionIdentity(session, sessionId) {
  if (session.number === null) throw new ThreadRefusal('sender-unnumbered', `${session.name} has no number: it was launched before session numbers existed`);
  return { address: formatAddress(session['number']), number: session['number'], name: session['name'], session_id: sessionId, harness: session.harness, role: 'session' };
}

function exactlyOne(candidates, what) {
  if (candidates.length > 1) throw new ThreadRefusal('sender-ambiguous', `${candidates.length} ${what}: ${candidates.map((session) => session['name']).join(', ')}`);
  return candidates[0] ?? null;
}

/**
 * Who is writing. `facts`: `claudeSessionId` (CLAUDE_CODE_SESSION_ID, or `undefined`) and `worktree` (the real top folder of the
 * git worktree of the current folder, or `null`). `hookEntries`: the `<sessionId>.json` entries of the registry folder.
 *   - a Claude caller whose id is on any `orchestrator` line is `S0`, whatever number it may also carry;
 *   - else a Claude caller is the session whose `launched` line is bound to that id;
 *   - else the hook entry of that id, when it names a session launched without an id;
 *   - an OpenCode caller is the one open OpenCode session whose worktree is the one of the current folder.
 * Returns `{ address, number, name, session_id, harness, role }` or throws a `ThreadRefusal`: `sender-unresolved`,
 * `sender-ambiguous`, `sender-unnumbered`.
 */
export function resolveThreadSender(facts, entries, hookEntries = []) {
  const { sessions } = threadSessions(entries);
  const { lineage } = orchestratorOf(entries);
  const { claudeSessionId, worktree } = facts;
  if (isText(claudeSessionId)) {
    if (lineage.has(claudeSessionId)) {
      return { address: 'S0', number: 0, name: lineage.get(claudeSessionId), session_id: claudeSessionId, harness: 'claude', role: 'orchestrator' };
    }
    const bound = sessions.filter((session) => session.harness === 'claude' && session.sessionId === claudeSessionId).at(-1);
    if (bound) return sessionIdentity(bound, claudeSessionId);
    const hook = (Array.isArray(hookEntries) ? hookEntries : []).find((entry) => isObject(entry) && entry.sessionId === claudeSessionId && isText(entry.name));
    if (hook) {
      const late = sessions.filter((session) => session.harness === 'claude' && session.sessionId === null && session.open && session.name === hook.name);
      const found = exactlyOne(late, 'open sessions of that name were launched without a session id');
      if (found) return sessionIdentity(found, claudeSessionId);
    }
    throw new ThreadRefusal('sender-unresolved', `No session of the journal matches this caller; ${REPAIR}`);
  }
  if (isText(worktree)) {
    const here = sessions.filter((session) => session.harness === 'opencode' && session.open && session.worktree === worktree);
    const found = exactlyOne(here, 'open OpenCode sessions share this worktree');
    if (found && found.sessionId === null) throw new ThreadRefusal('sender-unresolved', `${found.name} has no recorded session id; ${REPAIR}`);
    if (found) return sessionIdentity(found, found.sessionId);
  }
  throw new ThreadRefusal('sender-unresolved', `No session of the journal matches this caller; ${REPAIR}`);
}

/** An address -> `{ address, number, name, session_id, harness, open }`, or `recipient-invalid` / `recipient-unknown`. `S0` is always open. */
export function resolveRecipient(address, entries) {
  const parsed = parseAddress(address);
  if (!parsed) throw new ThreadRefusal('recipient-invalid', 'Invalid recipient address');
  if (parsed.number === 0) {
    const { current } = orchestratorOf(entries);
    if (!current) throw new ThreadRefusal('recipient-unknown', `No session is registered at ${address}`);
    return { ...parsed, name: current.name, session_id: isText(current.sessionId) ? current.sessionId : null, harness: 'claude', open: true };
  }
  const session = threadSessions(entries).sessions.filter((candidate) => candidate.number === parsed.number).at(-1);
  if (!session) throw new ThreadRefusal('recipient-unknown', `No session is registered at ${address}`);
  return { ...parsed, name: session.name, session_id: session.sessionId, harness: session.harness, open: session.open };
}
