// claude-code-transcript.mjs: the reader of the transcripts that the harness writes, for the monitor (context line), the
// overview (context of the orchestrator) and the task cost (tokens and model of every call, sub-agents included).
//
// It is a module of its own: the harness adapter (claude-code.mjs) builds argv arrays and parses the session list, and
// does not read a transcript. Nothing here writes, and nothing here prints: a problem is given to the `warn` function
// of the caller, as ONE string that starts with `warning: `.
//
// Where a transcript lives
//   <home>/.claude/projects/<folder>/<sessionId>.jsonl
//   <home>/.claude/projects/<folder>/<sessionId>/subagents/**/*.jsonl      the sub-agents of the session
//
// The functions on text (`usageContext`, `lastContext`, `scanTranscript`) are pure. The functions on a home folder
// (`findTranscript`, `readContext`, `readSession`) read the disk and never throw: what cannot be read is `null`.

import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ID_RE = /^[\w-]+$/;
const BLOCK = 64 * 1024;
const SYNTHETIC = '<synthetic>';

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';
const isCount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value) => (isCount(value) ? value : 0);

function parseLine(raw) {
  if (raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const emit = (warn, message) => {
  if (typeof warn === 'function') warn(message);
};

// ---------------------------------------------------------------------------------------------
// Pure: the usage of one call

/**
 * The context of ONE call: input + cache read + cache written. The output tokens are not part of it, and the nested
 * `cache_creation` object is not added a second time. A field that is absent counts 0; a field that is present and is
 * not a finite number >= 0 makes the context unusable (`null`), as does a usage that is not an object.
 */
export function usageContext(usage) {
  if (!isObj(usage)) return null;
  let total = 0;
  for (const field of ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const value = usage[field];
    if (value === undefined) continue;
    if (!isCount(value)) return null;
    total += value;
  }
  return total;
}

/**
 * The context of the last call of the main conversation, searched from the end of the text: `undefined` when the text
 * holds no call (the caller may look further back), `null` when the last call is unusable, the number otherwise. A
 * sidechain line, a `<synthetic>` message, a line that is not an assistant line and a line that does not parse are
 * not calls.
 */
function lastCallContext(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = parseLine(lines[i]);
    if (line === null || line['type'] !== 'assistant' || line['isSidechain'] === true) continue;
    const message = line['message'];
    if (!isObj(message) || message['model'] === SYNTHETIC || !isObj(message['usage'])) continue;
    return usageContext(message['usage']);
  }
  return undefined;
}

/** The context of the LAST call of the main conversation, or `null` (no call, or an unusable one: no earlier call is tried). */
export function lastContext(text) {
  if (!isStr(text)) return null;
  return lastCallContext(text) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Pure: the calls of a transcript

let unkeyed = 0;

/**
 * Text of a transcript -> `{ calls, firstMs, lastMs }`. One call per message: the key is the message id, else the request
 * id, else the line uuid, and the FIRST line of a message gives the time and the tokens. A `<synthetic>` message, a
 * compaction summary, a line without a valid `timestamp` and a line that does not parse are not calls. Sidechain lines
 * ARE calls (the cost of a sub-agent is a cost). A token field that is not a finite number >= 0 counts 0.
 * `firstMs` and `lastMs` are the earliest and the latest valid time of the user and assistant lines (epoch ms).
 */
export function scanTranscript(text) {
  const calls = new Map();
  let firstMs = null;
  let lastMs = null;
  for (const raw of isStr(text) ? text.split('\n') : []) {
    const line = parseLine(raw);
    if (line === null) continue;
    const { type } = line;
    if (type !== 'user' && type !== 'assistant') continue;
    if (line['isCompactSummary']) continue;
    const message = isObj(line['message']) ? line['message'] : {};
    if (message['model'] === SYNTHETIC) continue;
    const ts = line['timestamp'];
    const ms = isStr(ts) ? Date.parse(ts) : Number.NaN;
    if (!Number.isFinite(ms)) continue;
    if (firstMs === null || ms < firstMs) firstMs = ms;
    if (lastMs === null || ms > lastMs) lastMs = ms;
    if (type !== 'assistant' || !isObj(message['usage'])) continue;
    const { usage } = message;
    let key = [message['id'], line['requestId'], line['uuid']].find((candidate) => isStr(candidate) && candidate !== '');
    if (key === undefined) {
      unkeyed += 1;
      key = `unkeyed:${unkeyed}`;
    }
    if (calls.has(key)) continue;
    const cacheWrite = count(usage['cache_creation_input_tokens']);
    const split = isObj(usage['cache_creation']) ? usage['cache_creation'] : {};
    calls.set(key, {
      key,
      ts,
      model: isStr(message['model']) && message['model'] !== '' ? message['model'] : null,
      input: count(usage['input_tokens']),
      output: count(usage['output_tokens']),
      cacheRead: count(usage['cache_read_input_tokens']),
      cacheWrite,
      cacheWrite1h: Math.min(cacheWrite, count(split['ephemeral_1h_input_tokens'])),
    });
  }
  return { calls: [...calls.values()], firstMs, lastMs };
}

// ---------------------------------------------------------------------------------------------
// On disk

/**
 * The transcript of a session: the one file `<sessionId>.jsonl` found in the folders of `<home>/.claude/projects`
 * (a folder that is a link to a folder is followed). `null` when the id is not `[\w-]+`, when there is no such file, and
 * when there are several (one `warn`): which one is the session cannot be told.
 */
export function findTranscript({ home, sessionId, warn } = {}) {
  if (!isStr(home) || !isStr(sessionId) || !ID_RE.test(sessionId)) return null;
  const root = join(home, '.claude', 'projects');
  let folders;
  try {
    folders = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const found = [];
  for (const folder of folders) {
    if (!folder.isDirectory() && !folder.isSymbolicLink()) continue;
    const { name } = folder;
    const file = join(root, name, `${sessionId}.jsonl`);
    try {
      if (statSync(file).isFile()) found.push(file);
    } catch {
      // Not there, or not reachable: not a candidate.
    }
  }
  if (found.length > 1) {
    emit(warn, `warning: session ${sessionId} has a transcript in more than one project folder, ignored`);
    return null;
  }
  return found.length === 1 ? found[0] : null;
}

/** The context of the last call of a file, read back to front by blocks: a long transcript is not read whole. */
function readLastContext(file) {
  const fd = openSync(file, 'r');
  try {
    let start = fstatSync(fd).size;
    let head = Buffer.alloc(0);
    while (start > 0) {
      const size = Math.min(start, BLOCK);
      start -= size;
      const block = Buffer.allocUnsafe(size);
      if (readSync(fd, block, 0, size, start) !== size) return null;
      const content = Buffer.concat([block, head]);
      // Up to the first line break: the beginning of a line that the next block (the one before) completes.
      const cut = start === 0 ? 0 : content.indexOf(10) + 1;
      head = cut > 0 ? content.subarray(0, cut) : content;
      if (cut === 0 && start > 0) continue;
      const context = lastCallContext(content.subarray(cut).toString('utf8'));
      if (context !== undefined) return context;
    }
  } finally {
    closeSync(fd);
  }
  return null;
}

/** The context of the last call of the main conversation of a session, or `null` (no transcript, no call, unusable call). */
export function readContext({ home, sessionId, warn } = {}) {
  const file = findTranscript({ home, sessionId, warn });
  if (file === null) return null;
  try {
    return readLastContext(file);
  } catch {
    return null;
  }
}

/** The `.jsonl` files under a `subagents` folder, nested folders included. */
function subagentFiles(folder) {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const { name } = entry;
    const path = join(folder, name);
    if (entry.isDirectory()) files.push(...subagentFiles(path));
    else if (entry.isFile() && name.endsWith('.jsonl')) files.push(path);
  }
  return files;
}

/**
 * A whole session: its main transcript, then its sub-agents. `{ files, calls, firstMs, lastMs }`, or `null` when the main
 * file is absent, ambiguous, not readable, or when nothing in the session carries a time. A message found in several
 * files is ONE call: the copy with the earliest time. `files` is the main file, then the sub-agent files sorted by path.
 */
export function readSession({ home, sessionId, warn } = {}) {
  const main = findTranscript({ home, sessionId, warn });
  if (main === null) return null;
  let mainText;
  try {
    mainText = readFileSync(main, 'utf8');
  } catch {
    return null;
  }
  const files = [main];
  const texts = [mainText];
  for (const file of subagentFiles(join(dirname(main), sessionId, 'subagents')).sort()) {
    try {
      texts.push(readFileSync(file, 'utf8'));
      files.push(file);
    } catch {
      emit(warn, `warning: a sub-agent transcript of session ${sessionId} cannot be read, skipped`);
    }
  }
  const calls = new Map();
  let firstMs = null;
  let lastMs = null;
  for (const text of texts) {
    const scan = scanTranscript(text);
    for (const call of scan.calls) {
      const earlier = calls.get(call.key);
      if (earlier === undefined || Date.parse(call.ts) < Date.parse(earlier.ts)) calls.set(call.key, call);
    }
    if (scan.firstMs !== null && (firstMs === null || scan.firstMs < firstMs)) firstMs = scan.firstMs;
    if (scan.lastMs !== null && (lastMs === null || scan.lastMs > lastMs)) lastMs = scan.lastMs;
  }
  if (firstMs === null) return null;
  return { files, calls: [...calls.values()], firstMs, lastMs };
}
