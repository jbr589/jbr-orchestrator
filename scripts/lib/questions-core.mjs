// questions-core.mjs: the PURE rules of the questions that a session asks its human (`sessions.mjs questions` and the monitor).
// No disk, no clock, no sub-process: the text of the files, the registry entries and the time are arguments.
// Judges: `test/questions.test.mjs`, `test/monitor-messages.test.mjs`.
//
// Two append-only files, written by the hooks `question-asked` and `question-answered` (one JSON object per line):
//   <state>/questions/asked.jsonl     { ts, session_id, session_name, cwd, questions: [{ header, question }] }
//   <state>/questions/answered.jsonl  { ts, session_id, session_name, cwd, questions: [{ header, question, answers, note }] }
// A question is PENDING when its session has no answer line that is later than it. Only the sessions that the tool launched
// count: open, not the orchestrator. A question of any other session is not ours to relay.
//
// Questions of an OpenCode session are not read here: they need the adapter of that harness (a member that the adapter may not
// have yet), and the tool says so rather than guess. Closed vocabularies: a line that does not fit the shape is left out.

import { orchestratorOf, threadSessions } from './thread-identity.mjs';

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The lines of a JSON-lines text that are JSON objects; any other line is left out. */
export function parseLines(text) {
  if (typeof text !== 'string') return [];
  const records = [];
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    try {
      const value = JSON.parse(raw);
      if (isObject(value)) records.push(value);
    } catch { /* A line being written, or damaged, says nothing. */ }
  }
  return records;
}

/** A line of `asked.jsonl` -> `{ session_id, ts, headers }`, or `null` when it does not fit the shape. */
export function askedRecord(line) {
  if (!isObject(line) || !isText(line.session_id) || !Number.isFinite(Date.parse(line.ts))) return null;
  if (!Array.isArray(line.questions) || line.questions.length === 0) return null;
  if (!line.questions.every((item) => isObject(item) && isText(item.header) && isText(item.question))) return null;
  return { session_id: line.session_id, ts: line.ts, headers: line.questions.map(({ header }) => header) };
}

/** The latest answer time of each session, in milliseconds: `Map<session id, number>`. */
export function answerTimes(lines) {
  const times = new Map();
  for (const line of lines) {
    const ts = Date.parse(line?.ts);
    if (isText(line?.session_id) && Number.isFinite(ts) && ts > (times.get(line.session_id) ?? -Infinity)) times.set(line.session_id, ts);
  }
  return times;
}

/**
 * The session of the tool that a question line belongs to: launched by the tool, open, and not the orchestrator. The match is on
 * the session id, else (a session launched before its id was known) on the short reference.
 */
export function questionSession(sessionId, entries) {
  const { lineage } = orchestratorOf(entries);
  if (lineage.has(sessionId)) return null;
  return threadSessions(entries).sessions.findLast((session) => session.open
    && (session.sessionId !== null ? session.sessionId === sessionId : session.ref !== null && sessionId.startsWith(session.ref))) ?? null;
}

/** `Scope`, or `Scope (+2)` when the line asks three questions. */
export function headerOf(headers) {
  const [first, ...others] = headers;
  return others.length > 0 ? `${first} (+${others.length})` : first;
}

/**
 * The questions of the sessions of the tool, newest first: `{ name, session_id, header, ts, answered }`. `askedLines` and
 * `answeredLines` are the parsed lines of the two files, `entries` the registry. With `all` false only the pending ones.
 */
export function questionList({ askedLines, answeredLines, entries, all = false }) {
  const answers = answerTimes(answeredLines);
  const list = [];
  for (const line of askedLines) {
    const asked = askedRecord(line);
    if (asked === null) continue;
    const session = questionSession(asked.session_id, entries);
    if (session === null) continue;
    const answered = (answers.get(asked.session_id) ?? -Infinity) > Date.parse(asked.ts);
    if (answered && !all) continue;
    list.push({ name: session.name, session_id: asked.session_id, header: headerOf(asked.headers), ts: asked.ts, answered });
  }
  return list.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

/** A key that names one question line for ever: the session and the instant of the question. */
export const questionKey = ({ session_id: sessionId, ts }) => `q:${sessionId}:${ts}`;
