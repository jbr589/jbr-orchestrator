// Generated from setup/hooks/impl/report-detect.mjs — do not edit by hand.
// Hook "report-detect" (event: post-tool): a sensor, never a gate. When the tool call that just
// succeeded is a message sent to another session, and the sender is a session that the sessions tool
// launched, it appends one `report` event to the orchestration journal. The model never writes that
// line, and neither does the orchestrator on reception: it is mechanical.
//
// A message is recognised by the SHAPE of the payload, never by a tool name: `tool_input` holds a
// destination (`to`) and a `message`, both strings. No tool name is read or compared (the shape is
// specific to one target, hence `targets` in the descriptor).
//
// Autonomous on purpose: this module imports node: built-ins only, never a file of the tool, so that a
// hook copied alone keeps working. The journal contract (`journal.jsonl`, `schema: 1`) is the one of
// the registry document of the tool; the scrub below is a reduced copy of the one of the other hooks.
//
// Fail open: any error (unreadable input, missing journal, disk) is swallowed and the exit code is 0.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SUMMARY_MAX = 200;
const CONTROL_G = /[\u0000-\u001f\u007f-\u009f]/g;

// Reduced scrub: API keys of a known prefix, tokens of the JWT form, home folders, e-mail addresses.
const SECRET_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bsk-(?:proj|ant|admin|svcacct|or-v1)-[A-Za-z0-9_-]{20,}/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{36,}\b/g,
  /\bAIza[A-Za-z0-9_-]{35,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
];
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._-]{16,}\b/g;
const BASIC_RE = /\b(Authorization:[^\S\r\n]*Basic)[^\S\r\n]+[A-Za-z0-9+/=]+/gi;
const PASSWORD_RE = /(\b(?:password|passwd|pwd)\s*=\s*)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s&;]+)/gi;
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s?#@]+@/gi;
const HOME_RE = /\/(?:home|Users)\/[A-Za-z0-9_.-]+/g;
const WINDOWS_HOME_RE = /\b[A-Z]:\\Users\\[^\\\r\n"<>|?*]+/gi;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasText = (value) => typeof value === 'string' && value.trim() !== '';

function scrub(text) {
  let out = text.replace(URL_USERINFO_RE, '$1[secret]@')
    .replace(BASIC_RE, '$1 [secret]')
    .replace(PASSWORD_RE, '$1[secret]');
  for (const re of SECRET_RES) out = out.replace(re, '[secret]');
  out = out.replace(BEARER_RE, 'Bearer [secret]');
  return out.replace(HOME_RE, '~').replace(WINDOWS_HOME_RE, '~').replace(EMAIL_RE, '[email]');
}

const flat = (text) => scrub(text).replace(CONTROL_G, ' ').trim();

/** First non-empty line of the message, scrubbed, without control character, at most 200 characters. */
function summaryOf(message) {
  const first = message.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') ?? '';
  return flat(first).slice(0, SUMMARY_MAX);
}

function journalFile() {
  const { env } = process;
  return join(env['MAGCC_SESSIONS_DIR'] || join(homedir(), '.magcc', 'sessions'), 'journal.jsonl');
}

/** The lines of the journal that are JSON objects; any other line is ignored. */
function readLines(file) {
  const lines = [];
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    if (raw.trim() === '') continue;
    try {
      const parsed = JSON.parse(raw);
      if (isObj(parsed)) lines.push(parsed);
    } catch {
      // A damaged line is not a registration.
    }
  }
  return lines;
}

/** The line to append for this payload, or `null`: the sender must be a session that the tool launched. */
function reportLine(payload, lines) {
  const { to, message } = payload['tool_input'];
  const sender = payload['session_id'];
  if (!hasText(sender)) return null;
  // The orchestrator never reports: its own messages write nothing, whatever else the journal says of it.
  if (lines.some((line) => line['event'] === 'orchestrator' && line['sessionId'] === sender)) return null;
  const launch = lines.find((line) => line['event'] === 'launched' && line['sessionId'] === sender && hasText(line['name']));
  if (!launch) return null;
  const report = {
    schema: 1,
    ts: new Date().toISOString(),
    event: 'report',
    name: launch['name'].replace(CONTROL_G, ' ').trim(),
    sessionId: sender,
    to: flat(to).slice(0, SUMMARY_MAX),
    summary: summaryOf(message),
  };
  if (hasText(launch['ref'])) report['ref'] = launch['ref'].replace(CONTROL_G, ' ').trim();
  return report;
}

export function evaluate(payload) {
  try {
    // Budget: the journal is read only when the shape of the payload fits.
    const input = isObj(payload) ? payload['tool_input'] : undefined;
    if (!isObj(input) || !hasText(input['to']) || !hasText(input['message'])) return { block: false };
    const file = journalFile();
    const report = reportLine(payload, readLines(file));
    if (report) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      appendFileSync(file, `${JSON.stringify(report)}\n`, { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    // A sensor never blocks.
  }
  return { block: false };
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export async function main() {
  try {
    evaluate(await readStdinJson());
  } catch {
    // Exit 0 whatever happens.
  }
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
