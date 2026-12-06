// Generated from setup/hooks/impl/agent-budget-guard.mjs — do not edit by hand.
// Hook "agent-budget-guard" (event: pre-tool, tool `Agent`).
//
// Warns when an agent call sets an explicit `model` without the written justification
// `model-justified: <reason>` in its prompt (rule (a) of the subagent-budget guardrail): an
// explicit `model` overrides the agent's own tier and makes it run at another price.
//
// SOFT AND FAIL-OPEN, on purpose: this is a cost guard, not a safety guard. A missed warning
// costs a little money; a wrongly blocked call costs more. So it never blocks (always exit 0),
// and any unreadable input or internal error ends silently with exit 0.
//
// The warning travels in `hookSpecificOutput.additionalContext` on stdout: it is the channel
// the model reads from a pre-tool hook that does not fail (stderr of an exit 0 is never seen).
//
// No model names and no price ranking here: any explicit, unjustified `model` warns.
//
// Contract: `evaluate(payload, opts)` is pure and never throws. It returns `{ warn: false }`
// or `{ warn: true, message }`. It warns iff `payload.tool_input.model` is a non-empty value
// AND `payload.tool_input.prompt` does not match `model-justified: <non-empty reason>`.

import { fileURLToPath } from 'node:url';

const JUSTIFICATION = /model-justified\s*:\s*\S/;

export const WARNING =
  'AGENT BUDGET (subagent-budget guardrail, rule a): this agent call sets an explicit `model`, ' +
  'which overrides the agent\'s own frontmatter and runs it outside its declared tier. ' +
  'Remove `model` and name the typed agent that fits instead, or, if the explicit model is really ' +
  'wanted, write the exact mention `model-justified: <reason>` in the prompt of the call. ' +
  'Warning only: the call is not blocked.';

export function evaluate(payload, _opts = {}) {
  try {
    const input = payload?.tool_input;
    if (!input || typeof input !== 'object') return { warn: false };
    if (input.model === undefined || input.model === null || input.model === '') return { warn: false };
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    if (JUSTIFICATION.test(prompt)) return { warn: false };
    return { warn: true, message: WARNING };
  } catch {
    return { warn: false };
  }
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

export async function main() {
  try {
    const verdict = evaluate(await readStdinJson());
    if (verdict.warn) {
      process.stdout.write(
        JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: verdict.message } }),
      );
    }
  } catch {
    // Fail-open: silence, exit 0.
  }
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
