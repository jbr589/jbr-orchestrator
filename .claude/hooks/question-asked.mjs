// Generated from setup/hooks/impl/question-asked.mjs — do not edit by hand.
// Hook "question-asked" (event: pre-tool, capacity `ask-user`): a sensor, never a gate. Before the question tool of the harness
// runs, it appends one line to `<state>/questions/asked.jsonl`: who asks (session id and name), where, and the headers and
// texts of the questions. `sessions.mjs questions` and the monitor read that file to tell the orchestrator that a session
// waits for a person.
//
// The shape of the payload is recognised, never the name of the tool: `tool_input.questions` is a non-empty list of
// `{ header, question }`, both non-empty text. Anything else writes nothing.
//
// The line: { ts, session_id, session_name, cwd, questions: [{ header, question }] }, each text cleaned (secrets, e-mail
// addresses, home folders, control characters) and cut to 300 characters. The folder `questions` is 0700, the file 0600, a
// symbolic link is never followed, and each line is one write in append mode.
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

/** The questions of the payload as `[{ header, question }]`, or `null` when the payload is not a list of questions. */
export function extractQuestions(payload) {
  const questions = payload?.tool_input?.questions;
  if (!Array.isArray(questions) || questions.length === 0) return null;
  if (!questions.every((item) => hasText(item?.header) && hasText(item.question))) return null;
  return questions.map(({ header, question }) => ({ header: excerpt(header, TEXT_MAX), question: excerpt(question, TEXT_MAX) }));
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
    const questions = extractQuestions(payload);
    if (questions === null) return;
    const root = stateRoot(process.env, process.env['HOME'] || homedir());
    if (root === null) return;
    const folder = join(root, 'questions');
    appendLine(folder, join(folder, 'asked.jsonl'), {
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
