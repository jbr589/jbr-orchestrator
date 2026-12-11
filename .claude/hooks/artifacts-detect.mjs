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

/** URL of a created GitLab merge request (the "new" form of the link has no number). */
const MR_URL_RE = /https?:\/\/\S+\/-\/merge_requests\/\d+/;

/** URL of a created GitHub pull request. */
const PR_URL_RE = /https?:\/\/\S+\/pull\/\d+/;

/** An explicit failure in the output: safety net, see the header. */
function looksLikeFailureText(text) {
  return /\bfatal:|(?:^|\n)\s*error:/i.test(text);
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
    const url = combined.match(MR_URL_RE)?.[0];
    return url ? { type: 'mr', ref: url } : null;
  }
  if (command.includes('gh pr create')) {
    const url = combined.match(PR_URL_RE)?.[0];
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
 * tracked); a `type:ref` already present is not written again.
 */
export function recordArtifact(sessionId, type, ref) {
  if (!ARTIFACT_TYPES.includes(type)) {
    console.warn(`WARN artifacts: type "${type}" is outside the vocabulary (${ARTIFACT_TYPES.join('|')}), discarded.`);
    return;
  }
  if (typeof ref !== 'string' || !ref) return;

  updateSessionEntry(sessionId, (prev) => {
    if (!prev || typeof prev !== 'object') return undefined;
    const list = Array.isArray(prev.artifacts) ? prev.artifacts : [];
    const key = `${type}:${ref}`;
    if (list.some((item) => item && `${item['type']}:${item['ref']}` === key)) return undefined;
    return { ...prev, artifacts: [...list, { type, ref, at: new Date().toISOString() }] };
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
