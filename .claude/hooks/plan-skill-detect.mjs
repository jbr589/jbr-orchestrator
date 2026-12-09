// Generated from setup/hooks/impl/plan-skill-detect.mjs — do not edit by hand.
// Hook "plan-skill-detect" (event: pre-tool, tool `Skill`).
//
// Complements plan-prompt-detect: when an agent invokes the `plan-action`, `plan-run` or
// `epic-run` command through the skill tool (instead of the user typing it), drop the same
// marker. It never blocks (exit 0). This repository does not ship `epic-run`: a setup built on
// it that adds a command of that name gets the same marker.
//
// Contract: `evaluate(payload, { dir })` reads `payload.tool_input.skill`; the marker is written
// when it equals `plan-action`, `plan-run` or `epic-run`, or ends with `:plan-action`,
// `:plan-run` or `:epic-run`. Always returns `{ block: false }`.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { markerPath } from './lib/plan-marker.mjs';

const ARMING = ['plan-action', 'plan-run', 'epic-run'];

const arms = (skill) =>
  typeof skill === 'string' && ARMING.some((s) => skill === s || skill.endsWith(`:${s}`));

export function evaluate(payload, opts = {}) {
  if (arms(payload?.tool_input?.skill)) {
    try {
      writeFileSync(markerPath(payload, opts.dir), '');
    } catch {
      // Could not arm the marker: not worth blocking anything.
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
