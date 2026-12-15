// Generated from setup/hooks/impl/plan-gate.mjs — do not edit by hand.
// Hook "plan-gate" (event: pre-tool, tools Write, Edit, MultiEdit and NotebookEdit).
//
// Blocks writing a plan file (`docs/plans/plan-*.md`) unless /plan-action or /plan-run, or a
// command that runs an epic, was invoked in the last 30 minutes: that is what forces plan
// drafting through /plan-action and plan execution through /plan-run. The invocation is
// recorded by plan-prompt-detect and plan-skill-detect as a marker file (see
// lib/plan-marker.mjs); besides these two commands, the detectors also arm on /epic-run.
//
// FAIL-CLOSED, on purpose: a marker that is missing, unreadable or too old blocks, and so does
// any internal error. The block message names the escape hatch (create the marker file, exact
// path given) so that nobody is ever stuck, e.g. in a long /plan-run that outlives the window.
//
// Contract: `evaluate(payload, { dir, now })`
//   - payload.tool_input.file_path (or filePath, notebook_path, notebookPath): the edited file.
//   - dir: marker folder (default: the OS temp folder, i.e. TMPDIR); now: epoch milliseconds
//     (number) or a function returning them (default: Date.now). Both exist for tests.
//   - returns `{ block: false }` or `{ block: true, message }`; `message` contains the marker path.
//   - a regular marker file is fresh when `now - mtime < 30 min`.

import { lstatSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WINDOW_MS, markerPath } from './lib/plan-marker.mjs';

export function evaluate(payload, opts = {}) {
  const input = payload?.tool_input;
  const filePath = input?.file_path ?? input?.filePath ?? input?.notebook_path ?? input?.notebookPath;
  if (typeof filePath !== 'string' || !filePath) return { block: false };

  const path = filePath.replace(/\\/g, '/');
  const cwd = typeof payload.cwd === 'string' ? payload.cwd.replace(/\\/g, '/') : '';
  const absolute = posix.isAbsolute(path) || /^[a-z]:\//i.test(path);
  const p = (absolute ? posix.normalize(path) : posix.join(cwd, path)).toLowerCase();
  if (!('/' + p).includes('/docs/plans/')) return { block: false };
  const name = posix.basename(p);
  if (!name.startsWith('plan-') || !name.endsWith('.md')) return { block: false };

  const marker = markerPath(payload, opts.dir);
  const now = typeof opts.now === 'function' ? opts.now() : (opts.now ?? Date.now());
  try {
    const info = lstatSync(marker);
    if (info.isFile() && now - info.mtimeMs < WINDOW_MS) return { block: false };
  } catch {
    // Absent or unreadable marker: fall through to the block.
  }

  const message = `PLAN GATE: write blocked: ${filePath}

No /plan-action or /plan-run invocation was seen in the last 30 minutes.

- Drafting a plan: run /plan-action <description> BEFORE writing any plan file. It produces the
  two files (human view plan-<slug>.md, agent view plan-<slug>.agent.md).
- Executing a plan (summary table, status field): run /plan-run docs/plans/plan-<slug>.agent.md,
  or the command your setup uses to run an epic; it is the only path that writes into a plan.

Do not bypass this gate silently: propose the command to the user now.

Escape hatch, only if the user explicitly allows a bypass (a minor edit of an existing plan, a
plan run that outlived the 30-minute window): remove any old marker, create an empty regular
file at the path below, then retry the write.
  ${marker}
`;
  return { block: true, message };
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  // Fail-closed: an empty or unparseable input is never read as "nothing to guard".
  if (!raw.trim()) throw new Error('the hook input is empty');
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`the hook input is not valid JSON (${e.message})`);
  }
}

export async function main() {
  try {
    const verdict = evaluate(await readStdinJson());
    if (verdict.block) {
      process.stderr.write(verdict.message);
      process.exit(2);
    }
    process.exit(0);
  } catch (e) {
    // Fail-closed: a guard never lets a call through because it crashed.
    process.stderr.write(
      `PLAN GATE: internal error, blocking for safety: ${e?.message ?? e}\n` +
        'The plan marker does not help here: the call itself could not be read. Retry the call; if the\n' +
        'error persists, fix the harness hook wiring or remove the plan-gate entry from its hook settings.\n',
    );
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
