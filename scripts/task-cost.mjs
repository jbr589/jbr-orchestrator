#!/usr/bin/env node
// task-cost: what one session of the harness cost, at the public API price. Zero dependency, Node only.
//
//   node scripts/task-cost.mjs <session-id> [--json] [--prices <file>]
//
// The task is ONE session: its main transcript and its sub-agents, read from
//   <home>/.claude/projects/<folder>/<session id>.jsonl   (and <session id>/subagents/**/*.jsonl)
// The cost is the price of the tokens, per model: a figure to compare, not a bill. The prices are the JSON table
// scripts/task-cost-prices.json (dated by its `as_of`); `--prices <file>` replaces it for one run. A model that the
// table does not know is left out of the total, the total is then marked a lower bound, and a warning says which model.
//
// It only reads. stdout: the report (text, or JSON with --json). stderr: `warning: ...` lines and the error.
// Exit codes: 0 done, 1 no readable transcript or no readable table, 2 usage error.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { readSession } from './lib/harness/claude-code-transcript.mjs';
import { parsePrices, renderReport, taskCost } from './lib/task-cost-core.mjs';

const USAGE = 'usage: node scripts/task-cost.mjs <session-id> [--json] [--prices <file>]';
const ID_RE = /^[\w-]+$/;
const PRICES_FILE = fileURLToPath(new URL('./task-cost-prices.json', import.meta.url));
const CONTROL_G = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

const shown = (text) => String(text).replace(CONTROL_G, '?');
const err = (text) => process.stderr.write(`${text}\n`);

function fail(code, message) {
  err(message);
  return code;
}

function run(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { json: { type: 'boolean' }, prices: { type: 'string' } } });
  } catch {
    return fail(2, USAGE);
  }
  const { values, positionals } = parsed;
  const [sessionId] = positionals;
  if (positionals.length !== 1 || !ID_RE.test(sessionId)) return fail(2, USAGE);

  const pricesFile = values['prices'] ?? PRICES_FILE;
  let table;
  try {
    table = parsePrices(readFileSync(pricesFile, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return fail(1, message.startsWith('prices: ') ? `task-cost: ${message}` : `task-cost: prices: cannot read ${shown(pricesFile)}`);
  }
  for (const warning of table.warnings) err(warning);

  const session = readSession({ home: homedir(), sessionId, warn: err });
  if (session === null) return fail(1, `task-cost: no readable transcript for session ${sessionId}`);

  const { report, warnings } = taskCost({ id: sessionId, calls: session.calls, firstMs: session.firstMs, lastMs: session.lastMs }, table.prices);
  for (const warning of warnings) err(warning);
  process.stdout.write(values['json'] ? `${JSON.stringify(report, null, 2)}\n` : `${renderReport(report)}\n`);
  return 0;
}

process.exitCode = run(process.argv.slice(2));
