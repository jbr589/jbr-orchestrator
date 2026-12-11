#!/usr/bin/env node
// token-usage: measure how large the context of each sub-agent call gets, from the harness's
// session transcripts. Zero dependency, Node only. No price, no cost: token counts only.
//
// WHAT IT MEASURES (the "T1" block)
//   For every sub-agent API call in the window, the context is input + cache-written + cache-read
//   tokens. Calls are put in four bands (below 100k, 100k-200k, 200k-400k, 400k and above). The
//   headline number is t1.shareGe400k = (sub-agent calls with a context of 400k or more) / (all
//   sub-agent calls). The orchestrator's own calls are not part of the denominator.
//
// USAGE
//   node scripts/token-usage.mjs --project <dir> --since <YYYY-MM-DD> [--until <YYYY-MM-DD>]
//                                [--root <dir>] [--json]
//   --project  required, no default: the folder of one project under the transcripts root (it may
//              start with a dash, as the harness names it after the project path)
//   --root     transcripts root (default: ~/.claude/projects, where the harness writes them)
//   --since    first UTC day counted (inclusive); required
//   --until    UTC day where the window stops (EXCLUDED: the window is half-open); default no bound
//   --json     print one JSON object { params, coverage, t1 } instead of the short text summary
//
// INPUT LAYOUT (read only; nothing is ever written)
//   <root>/<project>/<session>.jsonl                       the main session (orchestrator)
//   <root>/<project>/<session>/**/subagents/<agent>.jsonl  one sub-agent, with an optional
//   <root>/<project>/<session>/**/subagents/<agent>.meta.json  sidecar (agentType, spawnDepth, ...)
//
// EXTRACTION RULES
//   - a message is written once per content block: calls are de-duplicated by message id (fallback:
//     request id, then line uuid); the first line of a message gives its timestamp and usage;
//   - a message present in several files (nested sub-agents, forks) is counted once, in the file
//     whose copy carries the earliest timestamp;
//   - synthetic messages, compaction summaries and lines without a timestamp are never calls;
//   - the window filters on the UTC day of each message, not of the file.
//
// OUTPUT: only counts and shares; no prompt, description or session title is ever kept.
// EXIT CODES: 0 ok; 2 usage error (missing --project or --since, unknown option, bad date, missing folder).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// ─── Measurement constants ───────────────────────────────────────────────────────────────────────

const CONTEXT_BANDS = Object.freeze([
  { name: 'lt100k', max: 100_000 },
  { name: 'lt200k', max: 200_000 },
  { name: 'lt400k', max: 400_000 },
  { name: 'ge400k', max: Infinity },
]);
const META_KEYS = ['agentType', 'toolUseId', 'spawnDepth', 'parentAgentId', 'model', 'pickedEffortModel'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A transcript line can only matter if it carries one of these markers; the others are skipped
// before parsing (transcripts are large).
const KEEP_LINE = ['"usage"', 'compact_boundary', 'isCompactSummary'];

// ─── Stage 1: extract the calls of ONE agent (pure) ──────────────────────────────────────────────

/**
 * @param {{ agentId: string|null, sessionId: string, isMain?: boolean, meta?: object|null, lines: object[] }} input
 *   `lines` are already-parsed JSONL lines.
 */
export function extractAgent({ agentId, sessionId, isMain = false, meta = null, lines }) {
  const calls = new Map();
  let compactSummaries = 0;
  let synthetic = 0;
  let noTimestamp = 0;
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const { type, subtype, timestamp, isCompactSummary, requestId, uuid, message } = line;
    const ts = typeof timestamp === 'string' ? timestamp : '';
    if (type === 'system' && subtype === 'compact_boundary') continue;
    if (isCompactSummary) { compactSummaries++; continue; }
    if (type !== 'assistant') continue;
    const { usage, model } = message ?? {};
    if (!usage) continue;
    if (model === '<synthetic>') { synthetic++; continue; }
    if (!ts) { noTimestamp++; continue; }
    const key = message['id'] ?? requestId ?? uuid;
    if (calls.has(key)) continue;
    calls.set(key, {
      key,
      ts,
      inp: usage['input_tokens'] ?? 0,
      cw: usage['cache_creation_input_tokens'] ?? 0,
      cr: usage['cache_read_input_tokens'] ?? 0,
    });
  }
  const outMeta = {};
  for (const k of META_KEYS) if (meta && meta[k] != null) outMeta[k] = meta[k];
  return {
    agentId: agentId ?? null,
    sessionId,
    isMain: !!isMain,
    meta: meta ? outMeta : null,
    calls: [...calls.values()],
    compactSummaries,
    synthetic,
    noTimestamp,
  };
}

// ─── Stage 2: analyse (pure) ─────────────────────────────────────────────────────────────────────

const day = (ts) => ts.slice(0, 10);
const round = (n, p = 4) => (Number.isFinite(n) ? Math.round(n * 10 ** p) / 10 ** p : n);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const share = (a, b) => (b ? a / b : 0);
function roundDeep(x) {
  if (typeof x === 'number') return Number.isInteger(x) ? x : round(x);
  if (Array.isArray(x)) return x.map(roundDeep);
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, roundDeep(v)]));
  return x;
}
const bandOf = (ctx) => CONTEXT_BANDS.find((b) => ctx < b.max)['name'];

/** Chains `extractAgent` then `analyzeExtracted` (inputs: parsed JSONL lines). */
export function analyzeAgents({ agents, ...rest }) {
  return analyzeExtracted({ extracted: agents.map(extractAgent), ...rest });
}

/**
 * @param {object} p
 * @param {object[]} p.extracted  outputs of `extractAgent`
 * @param {string}   p.since      UTC date YYYY-MM-DD, included
 * @param {string}   [p.until]    UTC date YYYY-MM-DD, EXCLUDED (half-open window); absent = no bound
 * @returns {{ metrics: { params: object, coverage: object, t1: object } }}
 */
export function analyzeExtracted({ extracted, since, until }) {
  const inWindow = (ts) => ts && day(ts) >= since && (!until || day(ts) < until);

  // Deterministic order: same output whatever the order the files were read in.
  const agents = [...extracted].sort((a, b) =>
    (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0)
    || Number(b.isMain) - Number(a.isMain)
    || ((a.agentId ?? '') < (b.agentId ?? '') ? -1 : (a.agentId ?? '') > (b.agentId ?? '') ? 1 : 0));

  // Global de-duplication: a message is counted once (nested sub-agents, forks); the earliest copy wins.
  const owner = new Map();
  let duplicatesDropped = 0;
  agents.forEach((a, idx) => {
    for (const c of a.calls) {
      const prev = owner.get(c.key);
      if (!prev) owner.set(c.key, { idx, ts: c.ts });
      else {
        duplicatesDropped++;
        if (c.ts < prev.ts) owner.set(c.key, { idx, ts: c.ts });
      }
    }
  });

  // One row per de-duplicated call inside the window.
  const rows = [];
  const agentInfos = [];
  agents.forEach((a, idx) => {
    const info = { isMain: a.isMain, meta: a.meta, calls: 0 };
    for (const c of a.calls) {
      const { key, ts, inp, cw, cr } = c;
      if (owner.get(key)?.idx !== idx || !inWindow(ts)) continue;
      rows.push({ isMain: a.isMain, sessionId: a.sessionId, ctx: inp + cw + cr });
      info.calls++;
    }
    agentInfos.push(info);
  });
  const subRows = rows.filter((r) => !r.isMain);

  const subs = agentInfos.filter((i) => !i.isMain && i.calls > 0);
  const nested = subs.filter((i) => {
    const { spawnDepth, parentAgentId } = i.meta ?? {};
    return (spawnDepth ?? 1) >= 2 || parentAgentId;
  }).length;
  const coverage = {
    calls: rows.length,
    sessions: new Set(rows.map((r) => r.sessionId)).size,
    mainAgentsWithCalls: agentInfos.filter((i) => i.isMain && i.calls > 0).length,
    subAgentsWithCalls: subs.length,
    nestedSubAgents: nested,
    subAgentsWithoutMeta: subs.filter((i) => !i.meta).length,
    subAgentsWithPickedEffortModel: subs.filter((i) => i.meta?.['pickedEffortModel']).length,
    duplicateMessagesDropped: duplicatesDropped,
    syntheticIgnored: sum(agents.map((a) => a.synthetic)),
    compactSummariesSeen: sum(agents.map((a) => a.compactSummaries)),
    callsWithoutTimestamp: sum(agents.map((a) => a.noTimestamp)),
  };

  const bands = Object.fromEntries(CONTEXT_BANDS.map(({ name }) => [name, { n: 0, share: 0 }]));
  for (const r of subRows) bands[bandOf(r.ctx)].n++;
  for (const b of Object.values(bands)) b.share = share(b.n, subRows.length);
  const t1 = {
    subAgentCalls: subRows.length,
    callsGe400k: bands['ge400k'].n,
    shareGe400k: share(bands['ge400k'].n, subRows.length),
    bands,
  };

  const params = { since, until: until ?? null, window: until ? `[${since}, ${until})` : `[${since}, …)`, dates: 'UTC' };
  return { metrics: roundDeep({ params, coverage, t1 }) };
}

// ─── I/O layer (the only part that touches the disk) ─────────────────────────────────────────────

class UsageError extends Error {}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const { name } = entry;
    const p = path.join(dir, name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.isFile() && name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

function readLines(file) {
  const lines = [];
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!raw || !KEEP_LINE.some((k) => raw.includes(k))) continue;
    try { lines.push(JSON.parse(raw)); } catch { /* truncated line: ignored */ }
  }
  return lines;
}

function readMeta(file) {
  const p = `${file.slice(0, -'.jsonl'.length)}.meta.json`;
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

/** Reads every transcript of `projectDir` and returns the extracted agents. */
export function loadProject(projectDir, since) {
  const sinceMs = Date.parse(`${since}T00:00:00Z`);
  const extracted = [];
  for (const file of walk(projectDir)) {
    if (fs.statSync(file).mtimeMs < sinceMs) continue; // no line can have been written since `since`
    const parts = path.relative(projectDir, file).split(path.sep);
    const base = path.basename(file, '.jsonl');
    if (parts.includes('subagents')) {
      extracted.push(extractAgent({
        agentId: base.replace(/^agent-/, ''), sessionId: parts[0], isMain: false, meta: readMeta(file), lines: readLines(file),
      }));
    } else if (parts.length === 1) {
      extracted.push(extractAgent({ agentId: null, sessionId: base, isMain: true, meta: null, lines: readLines(file) }));
    }
  }
  return extracted;
}

const USAGE = 'usage: node scripts/token-usage.mjs --project <dir> --since <YYYY-MM-DD> [--until <YYYY-MM-DD>] [--root <dir>] [--json]';

const VALUE_OPTIONS = ['--project', '--root', '--since', '--until'];

// `node:util` parseArgs refuses `--opt -x` ("argument is ambiguous") when the value starts with a
// dash, which is the real shape of a project folder (e.g. "-home-user-dev-demo"). Join each value
// option to its value as `--opt=value`; a following `--flag` is not a value and is left alone.
function joinOptionValues(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out.push(...argv.slice(i)); break; }
    const next = argv[i + 1];
    if (VALUE_OPTIONS.includes(a) && next !== undefined && !next.startsWith('--')) {
      out.push(`${a}=${next}`);
      i++;
    } else out.push(a);
  }
  return out;
}

function parseCli(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: joinOptionValues(argv),
      options: {
        project: { type: 'string' }, root: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' }, json: { type: 'boolean' },
      },
    }));
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  if (!values['project']) throw new UsageError('--project <dir> is required (no default)');
  if (!values['since'] || !DATE_RE.test(values['since'])) throw new UsageError('--since <YYYY-MM-DD> is required');
  if (values['until'] && !DATE_RE.test(values['until'])) throw new UsageError('--until must be YYYY-MM-DD');
  return values;
}

function summary({ params, coverage, t1 }) {
  const pct = (n) => `${(n * 100).toFixed(2)} %`;
  return [
    `Sub-agent context sizes, window ${params['window']} (${params['dates']})`,
    `${coverage['calls']} de-duplicated calls, ${coverage['subAgentsWithCalls']} sub-agents.`,
    `Sub-agent calls: ${t1['subAgentCalls']}; with a context of 400k or more: ${t1['callsGe400k']} (${pct(t1['shareGe400k'])}).`,
    ...Object.entries(t1['bands']).map(([k, b]) => `  ${k}: ${b.n} (${pct(b.share)})`),
    '',
  ].join('\n');
}

/** @returns {number} the exit code */
export function main(argv) {
  let values;
  try {
    values = parseCli(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    process.stderr.write(`token-usage: ${e.message}\n${USAGE}\n`);
    return 2;
  }
  const root = values['root'] ?? path.join(os.homedir(), '.claude', 'projects');
  const projectDir = path.join(root, values['project']);
  if (!fs.existsSync(projectDir)) {
    process.stderr.write(`token-usage: project folder not found: ${values['project']}\n${USAGE}\n`);
    return 2;
  }
  const { metrics } = analyzeExtracted({
    extracted: loadProject(projectDir, values['since']), since: values['since'], until: values['until'],
  });
  process.stdout.write(values['json'] ? `${JSON.stringify(metrics, null, 2)}\n` : summary(metrics));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
