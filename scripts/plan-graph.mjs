#!/usr/bin/env node
// plan-graph: validate the phase graph of an agent-view plan file and print it by level.
// Zero dependency, Node only. Format reference: docs/plan-format.md.
//
// USAGE
//   node scripts/plan-graph.mjs [--json] <plan.agent.md>
//
// INPUT (CRLF or LF; lines inside ``` fences are ignored)
//   ## Phase <N> - <title>                  heading (dash: "-", en dash or em dash); id = "phase-<N>"
//   <!-- meta: parallel-group=<g>, depends-on=<ids> -->   first such comment of the phase section
//   **Agent** : <role> (tier <t>)           first match in the section; <t> in fast|standard|deep|inherit
//   `depends-on` is `none` or a comma list (`phase-3,phase-4`); a comma part without "=" extends
//   the previous key. `parallel-group` is `none` or a name; absent means none.
//
// PROBLEMS (each is one string in `problems`, prefixed by the phase id when it concerns one phase)
//   no phase | duplicate id | missing meta comment | missing depends-on | missing or malformed
//   Agent line | tier outside the vocabulary | unknown dependency | self-dependency | cycle |
//   parallel group whose members have different depends-on | not exactly one leaf
//   (a leaf = a phase no other phase depends on; a valid plan converges to a single one).
//
// OUTPUT AND EXIT CODES
//   default : valid   -> ASCII diagram by level on stdout, exit 0
//             invalid -> one line "problem: <text>" per problem on stderr, nothing on stdout, exit 1
//   --json  : always prints ONE JSON object on stdout and exits 0, even when ok is false:
//             { ok: boolean,
//               phases: [{ id, title, agent, tier, dependsOn: string[], group: string|null }],
//               levels: string[][],   // ids per topological level, level 1 first; [] unless ok
//               problems: string[] }  // [] iff ok
//             `phases` lists every parsed phase in file order (duplicates included); agent and
//             tier are null when the Agent line is missing; group is null for none/absent.
//   usage error (no file, unknown option, several files) or unreadable file: message on stderr,
//   exit 2, no stdout (also with --json).

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const TIERS = ['fast', 'standard', 'deep', 'inherit'];
const HEADING = /^##\s+Phase\s+(\d+)\s*[—–:-]+\s*(.*?)\s*$/;
const META = /<!--\s*meta:\s*(.*?)\s*-->/;
const AGENT = /^\*\*Agent\*\*\s*:\s*([\w.-]+)\s*\(tier\s+([\w-]+)\)/;

function parseMeta(body) {
  const kv = {};
  let last = null;
  for (const part of body.split(',')) {
    const m = part.match(/^\s*([\w-]+)\s*=\s*(.*?)\s*$/);
    if (m) { last = m[1]; kv[last] = [m[2]]; } else if (last && part.trim()) kv[last].push(part.trim());
  }
  return kv;
}

const list = (v) => (v || []).join(',').split(',').map((s) => s.trim()).filter((s) => s && s !== 'none');

export function parsePlan(text) {
  const phases = [];
  let cur = null;
  let fenced = false;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const h = line.match(HEADING);
    if (h) {
      cur = { id: `phase-${Number(h[1])}`, title: h[2], agent: null, tier: null, dependsOn: [], group: null, hasMeta: false, hasDeps: false };
      phases.push(cur);
      continue;
    }
    if (!cur) continue;
    const m = !cur.hasMeta && line.match(META);
    if (m) {
      const kv = parseMeta(m[1]);
      cur.hasMeta = true;
      cur.hasDeps = 'depends-on' in kv;
      cur.dependsOn = list(kv['depends-on']);
      cur.group = list(kv['parallel-group'])[0] ?? null;
    }
    const a = cur.agent === null && line.match(AGENT);
    if (a) { cur.agent = a[1]; cur.tier = a[2]; }
  }
  return phases;
}

// Options (all optional, the defaults give the plan behavior): `requireAgent` false skips the
// Agent line and tier checks, `unit` names the entity in the cycle message, `empty` is the
// message for an input without any node. epic-graph.mjs reuses this function with them. `unit` is
// a singular noun: the cycle message appends an "s" to it.
export function analyze(phases, {
  requireAgent = true,
  unit = 'phase',
  empty = 'no phase found (expected "## Phase <N> - <title>" headings)',
} = {}) {
  const problems = [];
  if (phases.length === 0) problems.push(empty);
  const ids = new Set();
  for (const p of phases) {
    if (ids.has(p.id)) problems.push(`${p.id}: duplicate id`);
    ids.add(p.id);
    if (!p.hasMeta) problems.push(`${p.id}: missing meta comment`);
    else if (!p.hasDeps) problems.push(`${p.id}: missing depends-on in the meta comment`);
    if (requireAgent) {
      if (p.agent === null) problems.push(`${p.id}: missing or malformed "**Agent** : <role> (tier <t>)" line`);
      else if (!TIERS.includes(p.tier)) problems.push(`${p.id}: tier "${p.tier}" is not one of ${TIERS.join('|')}`);
    }
    for (const d of p.dependsOn) {
      if (d === p.id) problems.push(`${p.id}: self-dependency`);
      else if (!phases.some((q) => q.id === d)) problems.push(`${p.id}: unknown dependency ${d}`);
    }
  }
  const edges = (p) => p.dependsOn.filter((d) => d !== p.id && ids.has(d));
  // Peel the graph level by level: whatever is left at the end sits on or behind a cycle.
  const levels = [];
  const placed = new Set();
  const unique = phases.filter((p, i) => phases.findIndex((q) => q.id === p.id) === i);
  for (;;) {
    const next = unique.filter((p) => !placed.has(p.id) && edges(p).every((d) => placed.has(d)));
    if (next.length === 0) break;
    levels.push(next.map((p) => p.id));
    next.forEach((p) => placed.add(p.id));
  }
  const stuck = unique.filter((p) => !placed.has(p.id)).map((p) => p.id);
  if (stuck.length) problems.push(`cycle (${unit}s on or behind it): ${stuck.join(', ')}`);
  const groups = new Map();
  for (const p of unique) if (p.group) groups.set(p.group, [...(groups.get(p.group) || []), p]);
  for (const [g, members] of groups) {
    const keys = new Set(members.map((p) => [...p.dependsOn].sort().join(',')));
    if (keys.size > 1) problems.push(`parallel group ${g}: members have different depends-on (${members.map((p) => p.id).join(', ')})`);
  }
  const dependedOn = new Set(unique.flatMap(edges));
  const leaves = unique.filter((p) => !dependedOn.has(p.id)).map((p) => p.id);
  if (unique.length && leaves.length !== 1 && stuck.length === 0) problems.push(`graph must converge to exactly one leaf, found ${leaves.length}: ${leaves.join(', ')}`);
  return { ok: problems.length === 0, levels: problems.length === 0 ? levels : [], problems };
}

export function diagram(name, phases, levels) {
  const byId = new Map(phases.map((p) => [p.id, p]));
  const out = [`plan: ${name} - ${phases.length} phases, ${levels.length} levels`, ''];
  levels.forEach((ids, i) => {
    out.push(`Level ${i + 1}${ids.length > 1 ? ` (${ids.length} parallel phases)` : ''}`);
    for (const id of ids) {
      const p = byId.get(id);
      const deps = p.dependsOn.length ? `   <- depends-on ${p.dependsOn.join(', ')}` : '';
      out.push(`  * ${id} [${p.agent}, ${p.tier}] ${p.title}${deps}`);
    }
    if (i < levels.length - 1) out.push('      |', '      v');
  });
  out.push('', 'plan: converges (valid graph, single leaf).');
  return out.join('\n');
}

export function main(argv) {
  const json = argv.includes('--json');
  const args = argv.filter((a) => a !== '--json');
  if (args.length !== 1 || args[0].startsWith('-')) {
    process.stderr.write('usage: node scripts/plan-graph.mjs [--json] <plan.agent.md>\n');
    return 2;
  }
  let text;
  try { text = readFileSync(args[0], 'utf8'); } catch (e) {
    process.stderr.write(`cannot read ${args[0]}: ${e.code || e.message}\n`);
    return 2;
  }
  const phases = parsePlan(text);
  const { ok, levels, problems } = analyze(phases);
  if (json) {
    const view = phases.map(({ id, title, agent, tier, dependsOn, group }) => ({ id, title, agent, tier, dependsOn, group }));
    process.stdout.write(JSON.stringify({ ok, phases: view, levels, problems }) + '\n');
    return 0;
  }
  if (!ok) {
    for (const p of problems) process.stderr.write(`problem: ${p}\n`);
    return 1;
  }
  process.stdout.write(diagram(basename(args[0]), phases, levels) + '\n');
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
