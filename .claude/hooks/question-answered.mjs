// Generated from setup/hooks/impl/question-answered.mjs — do not edit by hand.
// Hook "question-answered" (event: post-tool, capacity `ask-user`): a sensor, never a gate. After the question tool of the
// harness ran, it appends one line to `<state>/questions/answered.jsonl`: who was asked and what the person answered. A
// question of `asked.jsonl` counts as answered once a line of this file is newer than it.
//
// The shape of the payload is recognised, never the name of the tool: the questions are read in `tool_input.questions` (each
// with its non-empty `options`), the answers in `tool_response.answers` (an object `{ <question text>: <answer> }`, one entry
// per question). NEVER in `tool_input.answers`: the caller can fill that one in. Nothing is written when
// `tool_response.is_error` is true or when the shapes do not fit.
//
// The line: { ts, session_id, session_name, cwd, questions: [{ header, question, answers: [labels], note }] }. `answers` holds
// the labels of the options that were chosen (a multiple choice is split on the labels of the options: a label can hold a
// comma; an answer that is no option, or that cannot be split without doubt, is no choice). `note` is the free text of the
// person (the annotations, or the answer itself when it is none of the options), else null. Every text is cleaned (secrets,
// e-mail addresses, home folders, control characters); a question is cut to 300 characters and a note to 500. The folder
// `questions` is 0700, the file 0600, a symbolic link is never followed, and each line is one write in append mode.
//
// Autonomous on purpose: this module imports node: built-ins only, never a file of the tool, so that a hook copied alone keeps
// working. The state root follows the rule of the tool (MAGCC_STATE_DIR, else $XDG_STATE_HOME/jbr-orchestrator, else
// ~/.local/state/jbr-orchestrator); the cleaning below is a reduced copy of the one of the other hooks.
//
// Fail open: any error (unreadable input, a file that cannot be written) is swallowed; the exit code is 0 and nothing is
// printed on stdout.

import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { O_APPEND, O_CREAT, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = constants;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_INPUT_BYTES = 1024 * 1024;
const INPUT_TIMEOUT_MS = 1000;
const TEXT_MAX = 300;
const NOTE_MAX = 500;
const OPTIONS_MAX = 4;

const SECRET_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:gh[pousr]_|github_pat_|glpat-|sk-)[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /\b[\w-]*(?:api[-_]?key|secret|token|password|accountId)[\w-]*["']?\s*[:=]\s*(?:"[^"\n]+"|'[^'\n]+'|[^\s,;]+)/gi,
];
const HOME_RE = /\/(?:home|Users)\/[A-Za-z0-9_.-]+/g;
const WINDOWS_HOME_RE = /\b[A-Z]:\\Users\\[^\\\r\n"<>|?*]+/gi;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CONTROL_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export const hasText = (value) => typeof value === 'string' && value.trim() !== '';

/** A text without secret, home folder, e-mail address or control character (a control character becomes a space). */
export function clean(text) {
  let out = text;
  for (const pattern of SECRET_RES) out = out.replace(pattern, '[secret]');
  return out.replace(HOME_RE, '~').replace(WINDOWS_HOME_RE, '~').replace(EMAIL_RE, '[email]').replace(CONTROL_RE, ' ');
}

/** The cleaned text, cut to `limit` characters (never in the middle of a character). */
export const excerpt = (text, limit) => Array.from(clean(text)).slice(0, limit).join('');

/**
 * The labels of the options that an answer to a multiple choice names, or `undefined` when it names none. The answer is split
 * only at complete label boundaries (a label can hold a comma); when the text can be read in more than one way no choice is
 * claimed (`null`).
 */
function decodeSelections(answer, labels) {
  let selections = labels.includes(answer) ? [answer] : undefined;
  for (const label of labels) {
    if (!answer.startsWith(`${label},`)) continue;
    const tail = decodeSelections(answer.slice(label.length + 1).trimStart(), labels.filter((other) => other !== label));
    if (tail === null || (tail && selections)) return null;
    if (tail) selections = [label, ...tail];
  }
  return selections;
}

/** The questions with their answers as `[{ header, question, answers, note }]`, or `null` when the payload does not fit. */
export function extractAnswers(payload) {
  const questions = payload?.tool_input?.questions;
  // Never fall back to tool_input.answers: the caller can fill it in.
  const answers = payload?.tool_response?.answers;
  if (payload?.tool_response?.is_error === true) return null;
  if (!Array.isArray(questions) || questions.length === 0) return null;
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) return null;
  if (Object.keys(answers).length !== questions.length) return null;

  const recorded = [];
  const seen = new Set();
  for (const item of questions) {
    const { header, question, options, multiSelect } = item ?? {};
    if (!hasText(header) || !hasText(question) || !Array.isArray(options) || options.length === 0 || options.length > OPTIONS_MAX) return null;
    if (multiSelect !== undefined && typeof multiSelect !== 'boolean') return null;
    if (seen.has(question) || !Object.hasOwn(answers, question) || !hasText(answers[question])) return null;
    seen.add(question);
    const labels = options.map((option) => option?.label);
    if (!labels.every(hasText)) return null;
    const answer = answers[question];
    const selections = multiSelect === true ? decodeSelections(answer, [...new Set(labels)]) : labels.includes(answer) ? [answer] : undefined;
    const { annotations } = payload.tool_response;
    const annotation = annotations && typeof annotations === 'object' && Object.hasOwn(annotations, question) ? annotations[question] : null;
    const notes = typeof annotation === 'string' ? annotation : annotation?.notes;
    // "Other" returns free text in `answers`; an ambiguous selection proves neither a choice nor a note.
    const note = hasText(notes) ? notes : selections === undefined ? answer : null;
    recorded.push({
      header: excerpt(header, TEXT_MAX),
      question: excerpt(question, TEXT_MAX),
      answers: (selections ?? []).map((label) => excerpt(label, TEXT_MAX)),
      note: note === null ? null : excerpt(note, NOTE_MAX),
    });
  }
  return recorded;
}

/** The folder of the state of the tool, from the environment. */
export function stateRoot(env, home) {
  const { MAGCC_STATE_DIR: override, XDG_STATE_HOME: xdg } = env;
  if (hasText(override)) return isAbsolute(override) ? override : null;
  if (hasText(xdg) && isAbsolute(xdg)) return join(xdg, 'jbr-orchestrator');
  return isAbsolute(home) ? join(home, '.local', 'state', 'jbr-orchestrator') : null;
}

function appendLine(folder, file, entry) {
  mkdirSync(folder, { recursive: true, mode: DIR_MODE });
  const directory = openSync(folder, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    if ((fstatSync(directory).mode & 0o7777) !== DIR_MODE) fchmodSync(directory, DIR_MODE);
  } finally {
    closeSync(directory);
  }
  // A special file such as a FIFO must not make a hook hang.
  const fd = openSync(file, O_APPEND | O_CREAT | O_NONBLOCK | O_NOFOLLOW | O_WRONLY, FILE_MODE);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) return;
    if ((info.mode & 0o7777) !== FILE_MODE) fchmodSync(fd, FILE_MODE);
    writeSync(fd, `${JSON.stringify(entry)}\n`);
  } finally {
    closeSync(fd);
  }
}

async function readInput() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_INPUT_BYTES) throw new Error('hook input too large');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export async function main() {
  const timer = setTimeout(() => process.exit(0), INPUT_TIMEOUT_MS);
  try {
    const payload = await readInput();
    if (payload === null || typeof payload !== 'object') return;
    const questions = extractAnswers(payload);
    if (questions === null) return;
    const root = stateRoot(process.env, process.env['HOME'] || homedir());
    if (root === null) return;
    const folder = join(root, 'questions');
    appendLine(folder, join(folder, 'answered.jsonl'), {
      ts: new Date().toISOString(),
      session_id: hasText(payload['session_id']) ? clean(payload['session_id']) : null,
      session_name: hasText(payload['session_name']) ? clean(payload['session_name']) : null,
      cwd: hasText(payload['cwd']) ? clean(payload['cwd']) : null,
      questions,
    });
  } catch {
    // A missing file must never block the session or echo the payload.
  } finally {
    clearTimeout(timer);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
  process.exit(0);
}
