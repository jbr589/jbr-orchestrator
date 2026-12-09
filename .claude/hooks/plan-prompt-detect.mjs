// Generated from setup/hooks/impl/plan-prompt-detect.mjs — do not edit by hand.
// Hook "plan-prompt-detect" (event: prompt-submit).
//
// When the user types /plan-action, /plan-run or /epic-run, drop the session marker that
// `plan-gate` reads. It never blocks: whatever happens, the prompt goes through (exit 0).
// This repository does not ship /epic-run: a setup built on it that adds a command of that
// name gets the same marker.
//
// Contract: `evaluate(payload, { dir })` writes the marker when the prompt starts with one of
// the three commands (also in the `<namespace>:<command>` form) followed by a space or the end
// of the prompt, and always returns `{ block: false }`. A longer name such as `/plan-run-x` or
// `/epic-runner` does not match.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { markerPath } from './lib/plan-marker.mjs';

const ARMING = /^\/([a-zA-Z0-9_-]+:)?(plan-action|plan-run|epic-run)(\s|$)/;

export function evaluate(payload, opts = {}) {
  const prompt = payload?.prompt;
  if (typeof prompt === 'string' && ARMING.test(prompt)) {
    try {
      writeFileSync(markerPath(payload, opts.dir), '');
    } catch {
      // Could not arm the marker: not worth blocking a prompt. plan-gate then names its fallback.
    }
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
    // A detector never blocks.
  }
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
