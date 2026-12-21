// thread-core.mjs: the PURE core of the thread.
//
// The thread is one append-only JSON Lines file that every session of the tool writes to and reads from. This module holds what
// needs no disk, no clock, no random source and no sub-process: the closed vocabulary, the validation of one line before it is
// written, the tolerant reading of one line, and the functions that decide (who owns a change, which CI line is new, what a
// session looks like once folded). The files live in `thread-io.mjs`; who is writing is decided in `thread-identity.mjs`.
// The format is described in `docs/thread.md`. Judges: `test/thread-core.test.mjs`.
//
// Closed vocabularies: a value outside a table is never cast in silence. When a line is read it is discarded with a
// `WARN thread: ...` message; when a line is built it is refused with a `ThreadRefusal`.

import { validateChange, validateProject } from './forge-watch-core.mjs';
import { scrubTokens } from './scrub-core.mjs';

export const SCHEMA = 1;
export const STATE_KINDS = Object.freeze(['RUNNING', 'IDLE', 'QUESTION', 'SHELL', 'TEST', 'WAITING_CI', 'DONE', 'CLOSABLE', 'BLOCKED', 'ERROR']);
export const COMM_KINDS = Object.freeze(['MESSAGE', 'POP_SUBAGENT', 'POP_SUBSESSION', 'POPED_SUBSESSION']);
export const CI_KINDS = Object.freeze(['CI_STARTED', 'CI_GREEN', 'CI_RED', 'CI_CANCELED', 'MR_ARMED', 'MERGED', 'MR_CLOSED']);
export const KINDS = Object.freeze([...STATE_KINDS, ...COMM_KINDS, ...CI_KINDS]);
export const WRITERS = Object.freeze(['command', 'watcher', 'hook', 'model']);
export const HARNESSES = Object.freeze(['claude', 'opencode']);
export const RELATIONS = Object.freeze(['launch', 'relay']);
/** The kinds that a model may write itself, through the command line. */
export const MODEL_KINDS = Object.freeze(['MESSAGE', 'BLOCKED', 'ERROR']);
/** A serialized line (newline included) is strictly shorter than this many UTF-8 bytes. */
export const LINE_LIMIT = 4096;
/** A body is at most this many UTF-8 bytes, once cleaned. */
export const BODY_LIMIT = 2000;
export const MAX_RECIPIENTS = 8;
export const ADDRESS_RE = /^S(0|[1-9][0-9]{0,8})$/;
export const ID_RE = /^f-[0-9a-f]{16}$/;
/** The `cause` values of a CI line (the causes of a failed watch). */
export const CI_CAUSES = Object.freeze({ CI_RED: ['job-failed'], CI_CANCELED: ['canceled', 'skipped', 'manual'] });

const kindEntry = (family, writers, audiences = ['ui']) =>
  Object.freeze({ family, writers: Object.freeze(writers), audiences: Object.freeze(audiences) });
const uiAndOrchestrator = ['ui', 'S0'];
const hookState = kindEntry('state', ['hook']);
const commandState = kindEntry('state', ['command'], uiAndOrchestrator);
const commandLineage = kindEntry('comm', ['command']);
/** For each kind: its family, the writers that may write it, and who is meant to see it. */
export const KIND_TABLE = Object.freeze({
  RUNNING: hookState, IDLE: hookState, QUESTION: kindEntry('state', ['command', 'hook'], uiAndOrchestrator),
  SHELL: hookState, TEST: hookState, WAITING_CI: commandState, DONE: commandState, CLOSABLE: commandState,
  BLOCKED: kindEntry('state', ['command', 'model'], uiAndOrchestrator),
  ERROR: kindEntry('state', ['model'], uiAndOrchestrator),
  MESSAGE: kindEntry('comm', ['model', 'command'], ['ui', 'to']),
  POP_SUBAGENT: kindEntry('comm', ['hook']), POP_SUBSESSION: commandLineage, POPED_SUBSESSION: commandLineage,
  ...Object.fromEntries(CI_KINDS.map((kind) => [kind, kindEntry('ci', ['watcher'], kind === 'MR_ARMED' ? ['ui'] : uiAndOrchestrator)])),
});

/**
 * The kind of a CI line, from the kind of the watcher event that it transcribes (the kinds of `EVENT_KINDS` in
 * `forge-watch-core.mjs`; `ci.other` has no line). Reserved: nothing writes a CI line yet.
 */
export const WATCHER_TO_THREAD = Object.freeze({
  'ci.waiting': 'CI_STARTED', 'ci.running': 'CI_STARTED', 'ci.success': 'CI_GREEN', 'ci.failed': 'CI_RED',
  'ci.canceled': 'CI_CANCELED', 'change.armed': 'MR_ARMED', 'change.merged': 'MERGED', 'change.closed': 'MR_CLOSED',
});

const REQUIRED_FIELDS = ['id', 'ts', 'from', 'session_id', 'harness', 'writer', 'kind'];
const OPTIONAL_FIELDS = ['to', 'mr', 'sha', 'ci', 'child', 'proposal', 'relation', 'body'];
const CI_FIELDS = ['stage', 'done', 'total', 'job', 'cause', 'url'];
const FIELD_RULES = {
  MESSAGE: { required: ['to', 'body'] },
  WAITING_CI: { required: ['mr'], optional: ['sha', 'body'] },
  DONE: { optional: ['sha', 'body'] },
  QUESTION: { optional: ['mr', 'sha', 'body'] },
  BLOCKED: { optional: ['mr', 'sha', 'body'] },
  ERROR: { optional: ['body'] },
  POP_SUBAGENT: { optional: ['body'] },
  POP_SUBSESSION: { required: ['proposal'] },
  POPED_SUBSESSION: { required: ['child', 'relation'], optional: ['proposal'] },
};
const CI_RULES = { required: ['mr'], optional: ['sha', 'ci'] };
const CONTROL = /\p{Cc}/u;
const stripBodyControls = (text) => text.replace(/\p{Cc}/gu, (char) => (char === '\n' ? char : ''));
const plainText = (text) => typeof text === 'string' && !CONTROL.test(text);
const hasShape = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
const hasPattern = (value, pattern) => typeof value === 'string' && pattern.test(value);

/** A refusal: `code` is one of the closed codes of `docs/thread.md`. */
export class ThreadRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const formatError = (reason) => new ThreadRefusal('message-format', reason);

/** `S0` or `S<n>` -> `{ address, number }`; anything else is not an address (`null`). */
export function parseAddress(text) {
  return hasPattern(text, ADDRESS_RE) ? { address: text, number: Number(text.slice(1)) } : null;
}

export function formatAddress(number) {
  if (!Number.isInteger(number) || !ADDRESS_RE.test(`S${number}`)) throw new TypeError('Invalid session number');
  return `S${number}`;
}

function requireVocabulary(field, value, allowed) {
  if (!allowed.includes(value)) throw new ThreadRefusal(`${field}-unknown`, `${field} is outside the allowed vocabulary`);
}

function validateRecipients(to, from) {
  if (!Array.isArray(to) || to.some((address) => !parseAddress(address)) || new Set(to).size !== to.length) {
    throw new ThreadRefusal('recipient-invalid', 'Expected unique recipient addresses');
  }
  if (!to.length) throw formatError('MESSAGE requires at least one recipient');
  if (to.length > MAX_RECIPIENTS) throw new ThreadRefusal('too-many-recipients', `At most ${MAX_RECIPIENTS} recipients are allowed`);
  if (to.includes(from)) throw new ThreadRefusal('recipient-self', 'The sender cannot be a recipient');
}

function validateCi(ci, kind) {
  const causes = CI_CAUSES[kind] ?? [];
  const causeFits = ci.cause === null || causes.includes(ci.cause);
  if (!hasShape(ci, CI_FIELDS) || !causeFits
    || [ci.stage, ci.job, ci.url].some((value) => value !== null && !plainText(value))
    || [ci.done, ci.total].some((value) => value !== null && (!Number.isSafeInteger(value) || value < 0))) {
    throw formatError('Invalid CI fields or cause');
  }
}

function validateRecord(record) {
  if (!hasShape(record, ['schema', ...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]) || record.schema !== SCHEMA) {
    throw formatError('Invalid schema or record fields');
  }
  const { id, ts, from, session_id: sessionId, harness, writer, kind, to, mr, sha, ci, child, proposal, relation, body } = record;
  requireVocabulary('kind', kind, KINDS);
  requireVocabulary('writer', writer, WRITERS);
  requireVocabulary('harness', harness, HARNESSES);
  if (!KIND_TABLE[kind].writers.includes(writer)) {
    throw new ThreadRefusal('kind-not-allowed', `${kind} is not allowed for writer ${writer}`);
  }
  if (!hasPattern(id, ID_RE) || !hasPattern(ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
    || !Number.isFinite(Date.parse(ts)) || new Date(ts).toISOString() !== ts
    || !parseAddress(from) || !plainText(sessionId) || !sessionId.trim()
    || (from === 'S0' && !['MESSAGE', 'POP_SUBSESSION', 'POPED_SUBSESSION'].includes(kind))) {
    throw formatError('Invalid sender, id or timestamp');
  }
  const isCI = CI_KINDS.includes(kind);
  const { required = [], optional = [] } = (isCI ? CI_RULES : FIELD_RULES[kind]) ?? {};
  for (const field of OPTIONAL_FIELDS) {
    if (required.includes(field) ? record[field] == null : !optional.includes(field) && record[field] !== null) {
      throw formatError(`Unexpected or missing ${field} for ${kind}`);
    }
  }
  if (to !== null) validateRecipients(to, from);
  if (mr !== null && (!hasShape(mr, ['project', 'number']) || !validateProject(mr.project) || !validateChange(mr.number))) {
    throw formatError('Invalid merge request');
  }
  if (sha !== null && !hasPattern(sha, isCI ? /^[0-9a-f]{40}$/i : /^[0-9a-f]{7,40}$/i)) throw formatError('Invalid SHA');
  if (ci !== null) validateCi(ci, kind);
  if ((child !== null && !parseAddress(child)?.number) || (proposal !== null && !hasPattern(proposal, /^p-[0-9a-f]{8}$/))
    || (relation !== null && !RELATIONS.includes(relation))) throw formatError('Invalid lineage fields');
  if (body !== null) {
    if (typeof body !== 'string' || stripBodyControls(body) !== body || (kind === 'MESSAGE' && !body.trim())) {
      throw formatError('Invalid message body');
    }
    if (Buffer.byteLength(body) > BODY_LIMIT) throw new ThreadRefusal('message-too-long', `Body exceeds ${BODY_LIMIT} UTF-8 bytes`);
  }
}

/**
 * The fields (`id`, `ts`, `from`, `session_id`, `harness`, `writer`, `kind` and any of the optional ones) -> the whole line, every
 * key present. The body is cleaned (secrets, control characters) first. Throws a `ThreadRefusal` when the line is not valid.
 */
export function buildLine(fields) {
  const record = { schema: SCHEMA };
  for (const key of REQUIRED_FIELDS) record[key] = fields[key];
  for (const key of OPTIONAL_FIELDS) record[key] = fields[key] ?? null;
  if (typeof record.body === 'string') record.body = scrubTokens(stripBodyControls(scrubTokens(record.body)));
  serializeLine(record);
  return record;
}

/** A valid line -> the text to append: one JSON line ended by a newline, strictly shorter than `LINE_LIMIT` bytes. */
export function serializeLine(record) {
  validateRecord(record);
  const line = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(line) >= LINE_LIMIT) {
    throw new ThreadRefusal('message-too-long', `Serialized line must be shorter than ${LINE_LIMIT} UTF-8 bytes`);
  }
  return line;
}

/**
 * One line of text -> `{ value, warnings }`. Never throws; a line that is not valid is `null` with a WARN, never cast. With
 * `cleanBody` a body that holds control characters is read with them removed instead of being discarded: a reader that only
 * displays the line (the monitor) says what a damaged line says rather than drop it. Everything else stays as strict.
 */
export function readLine(text, { cleanBody = false } = {}) {
  const discard = (reason) => ({ value: null, warnings: [`WARN thread: ${reason}; discarded line`] });
  if (typeof text !== 'string') return discard('Expected a text line');
  if (!text.trim()) return { value: null, warnings: [] };
  if (Buffer.byteLength(text) + (text.endsWith('\n') ? 0 : 1) >= LINE_LIMIT) return discard('Line exceeds the byte limit');
  let value;
  try { value = JSON.parse(text); } catch { return discard('Unreadable JSON'); }
  if (cleanBody && typeof value?.body === 'string') value.body = stripBodyControls(value.body);
  try { validateRecord(value); } catch (error) { return discard(error.message); }
  return { value, warnings: [] };
}

/** A kind that the model asks for -> that kind, or a refusal (`kind-unknown` outside the table, `kind-not-allowed` for the others). */
export function modelKind(kind) {
  requireVocabulary('kind', kind, KINDS);
  if (!MODEL_KINDS.includes(kind)) throw new ThreadRefusal('kind-not-allowed', `The model cannot write ${kind}`);
  return kind;
}

/** The state line of a report: `done` with a change waits for its CI, `done` alone is done, `blocked` and `question` keep their name. */
export function reportKind({ verdict, mr }) {
  switch (verdict) {
    case 'done': return mr ? 'WAITING_CI' : 'DONE';
    case 'blocked': return 'BLOCKED';
    case 'question': return 'QUESTION';
    default: throw new TypeError('Unknown report verdict');
  }
}

/** The state line of a session verdict: `closable` is `CLOSABLE`, `remaining` writes nothing (`null`). */
export function verdictKind(verdict) {
  if (verdict === 'closable') return 'CLOSABLE';
  if (verdict === 'remaining') return null;
  throw new TypeError('Unknown session verdict');
}

/**
 * The kind of the CI line that a watcher event deserves, given the last CI line of the same change (`{ kind, sha }` or `null`):
 * the same kind at the same head is nothing, an event outside the table is nothing.
 */
export function ciTransition(lastCi, event) {
  if (!Object.hasOwn(WATCHER_TO_THREAD, event.kind)) return null;
  const kind = WATCHER_TO_THREAD[event.kind];
  return lastCi?.kind === kind && lastCi.sha === event.sha ? null : kind;
}

const sameMr = (left, right) => left?.project === right.project && left.number === right.number;

/** Who owns a change: the sender of its LAST `WAITING_CI` line (`{ from, session_id, harness }`), or `null` when nobody reported it. */
export function mrOwner(records, mr) {
  const line = records.findLast((record) => record.kind === 'WAITING_CI' && sameMr(record.mr, mr));
  if (!line) return null;
  const { from, session_id: sessionId, harness } = line;
  return { from, session_id: sessionId, harness };
}

/** The last CI line of a change: `{ kind, sha }`, or `null`. */
export function lastCiLine(records, mr) {
  const line = records.findLast((record) => CI_KINDS.includes(record.kind) && sameMr(record.mr, mr));
  return line ? { kind: line.kind, sha: line.sha } : null;
}

/**
 * Does a line match? `channels`: `me` (MESSAGEs addressed to `me`) and `owned` (lines of the watcher under the name of `me`) are
 * alternatives; the other criteria (`kinds`, `from`, `to`, `mr`, `since`) all apply. No criterion: everything.
 */
export function matches(record, { me, channels = {}, kinds, from, to, mr, since } = {}) {
  if (channels.me || channels.owned) {
    const addressed = channels.me && record.kind === 'MESSAGE' && record.to.includes(me);
    const owned = channels.owned && record.writer === 'watcher' && record.from === me;
    if (!addressed && !owned) return false;
  }
  return (!kinds?.length || kinds.includes(record.kind)) && (!from || record.from === from)
    && (!to || !!record.to?.includes(to)) && (!mr || sameMr(record.mr, mr)) && (!since || record.ts >= since);
}

/**
 * Folds the lines per session on two dimensions: its own state (the last state line) and the state of each change that it
 * reported (the last of `WAITING_CI` and the CI lines). A CI line never touches the session, `CLOSABLE` never touches a change.
 * Lines from `S0` and communication lines are not folded.
 */
export function foldSessions(records) {
  const sessions = new Map();
  for (const { from, kind, ts, id, mr, sha } of records) {
    if (from === 'S0' || COMM_KINDS.includes(kind)) continue;
    if (!sessions.has(from)) sessions.set(from, { session: null, mrs: new Map() });
    const entry = sessions.get(from);
    if (STATE_KINDS.includes(kind)) entry.session = { kind, ts, id };
    if (mr && (kind === 'WAITING_CI' || CI_KINDS.includes(kind))) {
      entry.mrs.set(`${mr.project}!${mr.number}`, { ...mr, kind, sha, ts, id });
    }
  }
  return Object.fromEntries([...sessions].map(([address, { session, mrs }]) =>
    [address, { session, mrs: [...mrs.values()].sort((a, b) => a.ts.localeCompare(b.ts)) }]));
}

/** One line for a human: a header, then the body indented by four spaces. `names` maps an address to a session name. */
export function formatLine({ id, kind, from, to, mr, sha, ts, body }, { names = {} } = {}) {
  const header = `THREAD ${id} ${kind} ${from} (${names[from] ?? '?'}) -> ${to?.join(',') ?? '-'} ${mr ? `${mr.project} !${mr.number}` : '-'} ${sha?.slice(0, 8) ?? '-'} ${ts}`;
  return body ? `${header}\n    ${body.replaceAll('\n', '\n    ')}` : header;
}
