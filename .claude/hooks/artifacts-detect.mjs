// Generated from setup/hooks/impl/artifacts-detect.mjs — do not edit by hand.
// Hook "artifacts-detect" (event: post-tool): notes what the session produced (an idea, a plan, a
// merge or pull request, a worktree, a branch) from Write, Edit and Bash calls, and appends it to
// the registry entry that session-start opened. A sensor, never a gate: it always lets the call
// through.
//
// Facts this relies on (observed on the harness, not assumed):
//   - the post-tool event does not fire when the call failed, so a call that reaches this hook
//     has succeeded; the "looks like a failure" checks below are only a safety net;
//   - the Bash response carries stdout and stderr but no exit code, so a merge or pull request is
//     recorded only when its URL shows in the output (no URL, no artifact).

import { fileURLToPath } from 'node:url';
import { basename } from 'node:path';
import { deriveSessionKey } from './lib/plan-marker.mjs';
import { updateSessionEntry } from './lib/sessions-registry.mjs';

/** Closed vocabulary: a type outside it is discarded with a warning. */
const ARTIFACT_TYPES = ['idea', 'plan', 'mr', 'worktree', 'branch'];

const MAX_ARTIFACTS = 100;
const MAX_REF_LENGTH = 2048;
const CONTROL_G = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const MR_PATH_RE = /\/-\/merge_requests\/\d+/;
const PR_PATH_RE = /\/pull\/\d+/;

function requestUrl(text, pathPattern) {
  // Consume each URL candidate once. A missing request path never restarts the
  // scan at the next "https://" inside the same candidate.
  for (const [candidate] of text.matchAll(/https?:\/{2}[^\s\u0000-\u001f\u007f-\u009f]+/g)) {
    if (candidate.length > MAX_REF_LENGTH) continue;
    const path = pathPattern.exec(candidate);
    if (path && path.index > candidate.indexOf('://') + 3) {
      return candidate.slice(0, path.index + path[0].length);
    }
  }
  return null;
}

/** An explicit failure in the output: safety net, see the header. */
function looksLikeFailureText(text) {
  return /\bfatal:|(?:^|\n)[^\S\r\n]*error:/i.test(text);
}

/** A response that says it was refused: safety net as well. */
function looksRefused(response) {
  return !!(response && typeof response === 'object'
    && (response.error || response.is_error === true));
}

function detectFromWriteEdit(payload) {
  const input = payload?.tool_input;
  const filePath = input?.file_path ?? input?.filePath;
  if (!filePath || typeof filePath !== 'string') return null;
  if (looksRefused(payload?.tool_response)) return null;

  const p = filePath.replace(/\\/g, '/');
  const name = basename(p);

  if (p.includes('/docs/ideas/') && /^idea-.*\.md$/.test(name)) {
    return { type: 'idea', ref: name.replace(/\.md$/, '') };
  }

  // The human view and the agent view of a plan give the same ref.
  if (p.includes('/docs/plans/') && /^plan-.*\.md$/.test(name)) {
    return { type: 'plan', ref: name.replace(/\.agent\.md$/, '').replace(/\.md$/, '') };
  }

  return null;
}

/** First positional argument after `worktree add` (skipping -b / -B and their value), or null. */
function parseWorktreePath(command) {
  const after = command.split(/\bworktree\s+add\b/)[1];
  if (!after) return null;
  const tokens = after.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.startsWith('-')) {
      if (token === '-b' || token === '-B') i += 1;
      continue;
    }
    return token;
  }
  return null;
}

function detectFromBash(payload) {
  const command = payload?.tool_input?.command;
  if (typeof command !== 'string' || !command.trim()) return null;

  const response = payload?.tool_response;
  const stdout = typeof response?.stdout === 'string' ? response.stdout : '';
  const stderr = typeof response?.stderr === 'string' ? response.stderr : '';
  const combined = `${stdout}\n${stderr}`;

  // Merge request (glab, or a push with the merge-request option) or pull request (gh):
  // the URL of the created request must be in the output.
  if (command.includes('glab mr create') || command.includes('merge_request.create')) {
    const url = requestUrl(combined, MR_PATH_RE);
    return url ? { type: 'mr', ref: url } : null;
  }
  if (command.includes('gh pr create')) {
    const url = requestUrl(combined, PR_PATH_RE);
    return url ? { type: 'mr', ref: url } : null;
  }

  if (/\bgit\s+worktree\s+add\b/.test(command)) {
    if (looksLikeFailureText(combined)) return null;
    return { type: 'worktree', ref: parseWorktreePath(command) || command.slice(0, 200) };
  }

  const branchMatch = command.match(/\bgit\s+(?:switch\s+-c|checkout\s+-b)\s+(\S+)/);
  if (branchMatch) {
    if (looksLikeFailureText(combined)) return null;
    return { type: 'branch', ref: branchMatch[1] };
  }

  return null;
}

/**
 * Appends `{ type, ref, at }` to the entry of the session. A type outside the vocabulary is
 * discarded with a WARN on stderr; an entry that does not exist is left alone (the session is not
 * tracked); a `type:ref` already present is not written again. Keep the 100 newest artifacts.
 */
export function recordArtifact(sessionId, type, ref) {
  if (!ARTIFACT_TYPES.includes(type)) {
    console.warn(`WARN artifacts: type "${type}" is outside the vocabulary (${ARTIFACT_TYPES.join('|')}), discarded.`);
    return;
  }
  if (typeof ref !== 'string') return;
  const cleanRef = ref.replace(CONTROL_G, '?').trim().slice(0, MAX_REF_LENGTH);
  if (!cleanRef) return;
  const changedRef = cleanRef !== ref && (type === 'branch' || type === 'worktree');

  updateSessionEntry(sessionId, (prev) => {
    if (!prev || typeof prev !== 'object') return undefined;
    const prevList = Array.isArray(prev.artifacts) ? prev.artifacts : [];
    const list = prevList.slice(-MAX_ARTIFACTS);
    const duplicate = list.some((item) => item?.type === type && item.ref === cleanRef);
    const overflow = prevList.length > MAX_ARTIFACTS || (!duplicate && list.length === MAX_ARTIFACTS);
    if (duplicate && !overflow && (!changedRef || prev.artifactsIncomplete)) return undefined;
    const artifacts = duplicate ? list
      : [...list.slice(1 - MAX_ARTIFACTS), { type, ref: cleanRef, at: new Date().toISOString() }];
    const next = { ...prev, artifacts };
    if (overflow || changedRef) next.artifactsIncomplete = true;
    return next;
  });
}

export function evaluate(payload) {
  try {
    // Filter first: no I/O unless the call can matter.
    const tool = payload?.tool_name;
    if (tool !== 'Write' && tool !== 'Edit' && tool !== 'Bash') return { block: false };

    const sessionId = deriveSessionKey(payload);
    const found = tool === 'Bash' ? detectFromBash(payload) : detectFromWriteEdit(payload);
    if (found) recordArtifact(sessionId, found.type, found.ref);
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
    // A sensor never blocks: exit 0 whatever happens.
  }
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
