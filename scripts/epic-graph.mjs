#!/usr/bin/env node
// epic-graph: validate an epic (a graph of plans) and its summary table, and print it by level.
// Zero dependency, Node only. Format reference: docs/epic-format.md. The graph rules are those of
// plan-graph.mjs (its `analyze`, without the Agent line): the nodes of an epic are plans, not phases.
//
// USAGE
//   node scripts/epic-graph.mjs [--json] <epic.md>        one epic: graph, plans, summary table
//   node scripts/epic-graph.mjs --check [--root <dir>]    every <root>/docs/epics/epic-*.md, plus the
//                                                         reverse reciprocity of <root>/docs/plans/plan-*.md
//                                                         (root defaults to the working directory)
//
// INPUT (CRLF or LF; lines inside ``` fences are ignored)
//   ## plan-<slug> - <title>                heading of a node, level 2 to 4 (dash: "-", en dash or em dash)
//   <!-- meta: parallel-group=<g>, depends-on=<ids> -->   first such comment under the heading
//   ## Summary table                        table with the exact columns | # | Plan | Status | Date |
//   The plan of a node is <folder of the epic file>/../plans/<id>.md, never relative to the working
//   directory. Of its frontmatter the script reads `status:` and `epic:` (scalars).
//
// PROBLEMS (one string each; prefixed by the node id when it concerns one node)
//   no node | duplicate id | missing meta comment | missing depends-on | unknown dependency |
//   self-dependency | cycle | parallel group whose members differ in depends-on | not exactly one leaf |
//   plan not found | plan without "epic: <slug of the epic>" or claiming another epic |
//   summary table missing or unrecognized | node without a row | row without a node | duplicated row |
//   row status different from the mirror of the plan status:
//     done -> done, in-progress -> in progress, draft or ready -> todo.
//   A plan status outside draft|ready|in-progress|done is a warning (stderr), its row is not checked.
//   --check adds the reverse reciprocity: a plan whose `epic:` is not of the form epic-<kebab>, names
//   an epic that does not exist, or names an epic that does not list it as a node.
//
// OUTPUT AND EXIT CODES
//   default : valid   -> ASCII diagram by level on stdout, exit 0
//             invalid -> one line "problem: <text>" per problem on stderr, nothing on stdout, exit 1
//   --json  : ONE JSON object on stdout, exit 0 even when ok is false:
//             { ok, nodes: [{ id, title, dependsOn, group, plan: { exists, status, epic } }],
//               levels,     // ids per topological level; [] unless ok
//               problems,   // [] iff ok
//               progress }  // { total, done, inProgress } from the table rows, null if no table
//   --check : valid -> "check: OK - ..." on stdout, exit 0; invalid -> problems on stderr, exit 1.
//   warnings go to stderr as "warning: <text>" in every mode (stdout stays clean).
//   usage error or unreadable file: message on stderr, exit 2, no stdout.

import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from './plan-graph.mjs';

const NODE_HEADING = /^#{2,4}\s+(plan-[a-z0-9]+(?:-[a-z0-9]+)*)\s+[—–-]\s*(.*?)\s*$/;
const SUMMARY_HEADING = /^##\s+Summary table\s*$/;
const ANY_HEADING = /^#{1,6}\s/;
const META = /<!--\s*meta:\s*(.*?)\s*-->/;
const EPIC_REF = /^epic-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COLUMNS = ['#', 'Plan', 'Status', 'Date'];
const PLAN_STATUSES = ['draft', 'ready', 'in-progress', 'done'];
const ROW_MIRROR = { draft: 'todo', ready: 'todo', 'in-progress': 'in progress', done: 'done' };
const NO_NODE = 'no plan node found (expected "## plan-<slug> - <title>" headings)';
const NO_TABLE = `summary table missing or unrecognized (expected a "## Summary table" heading with columns | ${COLUMNS.join(' | ')} |)`;
const USAGE = 'usage: node scripts/epic-graph.mjs [--json] <epic.md>\n       node scripts/epic-graph.mjs --check [--root <dir>]\n';

const normalize = (text) => text.replace(/\r\n?/g, '\n');
const list = (v) => (v || []).join(',').split(',').map((s) => s.trim()).filter((s) => s && s !== 'none');
const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map((s) => s.trim());

function parseMeta(body) {
  const kv = {};
  let last = null;
  for (const part of body.split(',')) {
    const m = part.match(/^\s*([\w-]+)\s*=\s*(.*?)\s*$/);
    if (m) { last = m[1]; kv[last] = [m[2]]; } else if (last && part.trim()) kv[last].push(part.trim());
  }
  return kv;
}

/** Nodes (same shape as the phases of plan-graph.mjs, minus the agent) and the raw table lines. */
export function parseEpic(text) {
  const nodes = [];
  const table = { found: false, lines: [] };
  let cur = null;
  let fenced = false;
  let inTable = false;
  for (const line of normalize(text).split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const h = line.match(NODE_HEADING);
    if (h) {
      const [, id, title] = h;
      cur = { id, title, dependsOn: [], group: null, hasMeta: false, hasDeps: false };
      nodes.push(cur);
      inTable = false;
      continue;
    }
    if (!table.found && SUMMARY_HEADING.test(line)) { table.found = true; inTable = true; continue; }
    if (ANY_HEADING.test(line)) inTable = false;
    if (inTable) {
      if (line.trim().startsWith('|')) table.lines.push(line);
      continue;
    }
    if (!cur) continue;
    const m = !cur.hasMeta && line.match(META);
    if (m) {
      const kv = parseMeta(m[1]);
      cur.hasMeta = true;
      cur.hasDeps = 'depends-on' in kv;
      cur.dependsOn = list(kv['depends-on']);
      cur['group'] = list(kv['parallel-group'])[0] ?? null;
    }
  }
  return { nodes, table };
}

/** Rows [{ id, status }] of the summary table, or null when it is missing or has other columns. */
function readTable({ found, lines }) {
  if (!found || lines.length < 2) return null;
  const header = cells(lines[0]);
  if (header.length !== COLUMNS.length || header.some((c, i) => c !== COLUMNS[i])) return null;
  if (!/^[\s|:-]+$/.test(lines[1]) || !lines[1].includes('-')) return null;
  return lines.slice(2).map((line) => {
    const [, id = '', status = ''] = cells(line);
    return { id, status };
  });
}

/** The scalar fields of the frontmatter block, as { key: value }. */
function readFrontmatter(text) {
  const lines = normalize(text).split('\n');
  const fields = {};
  if (lines[0].trim() !== '---') return fields;
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break;
    const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/);
    if (m) fields[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return fields;
}

function readOrNull(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

/** Inspect one epic file (already read as `text`): the verdict, the nodes and the warnings. */
function inspect(epicPath, text) {
  const slug = basename(epicPath).replace(/\.md$/, '');
  const { nodes, table } = parseEpic(text);
  const graph = analyze(nodes, { requireAgent: false, unit: 'plan', empty: NO_NODE });
  const problems = [...graph.problems];
  const warnings = [];
  const view = Array.from(nodes, ({ id, title, dependsOn, group }) => (
    { id, title, dependsOn, group, plan: { exists: false, status: null, epic: null } }
  ));
  if (nodes.length === 0) return { slug, nodes: view, levels: [], problems, warnings, progress: null };

  // Plans are read next to the epic file, whatever the working directory is.
  const plansDir = join(dirname(resolve(epicPath)), '..', 'plans');
  const seen = new Map();
  for (const node of view) {
    const { id } = node;
    if (seen.has(id)) { node.plan = seen.get(id); continue; }
    const planText = readOrNull(join(plansDir, `${id}.md`));
    if (planText === null) {
      problems.push(`${id}: plan not found (expected ../plans/${id}.md relative to the epic file)`);
      seen.set(id, node.plan);
      continue;
    }
    const { status = '', epic = '' } = readFrontmatter(planText);
    node.plan = { exists: true, status: status || null, epic: epic || null };
    seen.set(id, node.plan);
    if (!epic) problems.push(`${id}: the plan has no "epic:" field (expected "epic: ${slug}")`);
    else if (epic !== slug) problems.push(`${id}: the plan claims epic "${epic}" (expected "${slug}")`);
    if (!status) warnings.push(`${id}: the plan has no "status:" field, row not checked`);
    else if (!PLAN_STATUSES.includes(status)) {
      warnings.push(`${id}: "status: ${status}" is outside the vocabulary (${PLAN_STATUSES.join('|')}), row not checked`);
    }
  }

  const rows = readTable(table);
  let progress = null;
  if (rows === null) problems.push(NO_TABLE);
  else {
    const first = new Map();
    const nodeIds = new Set(Array.from(nodes, ({ id }) => id));
    for (const { id, status } of rows) {
      if (first.has(id)) {
        if (first.get(id) !== null) problems.push(`summary table row "${id}": duplicated`);
        first.set(id, null);
        continue;
      }
      first.set(id, status);
      if (!nodeIds.has(id)) { problems.push(`summary table row "${id}": no matching node`); continue; }
      const { plan } = view.find((n) => n['id'] === id);
      if (plan.exists && PLAN_STATUSES.includes(plan.status) && status !== ROW_MIRROR[plan.status]) {
        problems.push(`${id}: row status "${status}" differs from "${ROW_MIRROR[plan.status]}" (mirror of "status: ${plan.status}" in the plan)`);
      }
    }
    for (const id of nodeIds) if (!first.has(id)) problems.push(`${id}: no row in the summary table`);
    const count = (label) => nodes.filter(({ id }) => first.get(id) === label).length;
    progress = { total: nodes.length, done: count('done'), inProgress: count('in progress') };
  }
  const ok = problems.length === 0;
  return { slug, nodes: view, levels: ok ? graph.levels : [], problems, warnings, progress };
}

export function diagram(name, nodes, levels) {
  const byId = new Map(Array.from(nodes, (n) => [n['id'], n]));
  const out = [`epic: ${name} - ${nodes.length} plans, ${levels.length} levels`, ''];
  levels.forEach((ids, i) => {
    out.push(`Level ${i + 1}${ids.length > 1 ? ` (${ids.length} parallel plans)` : ''}`);
    for (const id of ids) {
      const { title, dependsOn } = byId.get(id);
      const deps = dependsOn.length ? `   <- depends-on ${dependsOn.join(', ')}` : '';
      out.push(`  * ${id} ${title}${deps}`);
    }
    if (i < levels.length - 1) out.push('      |', '      v');
  });
  out.push('', 'epic: converges (valid graph, single leaf).');
  return out.join('\n');
}

function filesOf(dir, pattern) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && pattern.test(entry['name']))
      .map((entry) => entry['name'])
      .sort();
  } catch { return []; }
}

function checkRoot(root, shown) {
  // An unreadable root is a usage error (exit 2), not "no epics here".
  try { readdirSync(root); } catch (e) {
    const { code, message } = e;
    return { unreadable: `cannot read ${shown}: ${code || message}` };
  }
  const epicsDir = join(root, 'docs', 'epics');
  const plansDir = join(root, 'docs', 'plans');
  const epicFiles = filesOf(epicsDir, /^epic-.+\.md$/);
  const planFiles = filesOf(plansDir, /^plan-.+\.md$/).filter((f) => !f.endsWith('.agent.md'));
  const problems = [];
  const warnings = [];
  const listed = new Map();
  for (const file of epicFiles) {
    const text = readOrNull(join(epicsDir, file));
    const slug = file.replace(/\.md$/, '');
    if (text === null) { problems.push(`${slug}: cannot read the epic file`); continue; }
    const result = inspect(join(epicsDir, file), text);
    listed.set(slug, new Set(result.nodes.map((n) => n['id'])));
    problems.push(...result.problems.map((p) => `${slug}: ${p}`));
    warnings.push(...result.warnings.map((w) => `${slug}: ${w}`));
  }
  for (const file of planFiles) {
    const text = readOrNull(join(plansDir, file));
    if (text === null) continue;
    const planSlug = file.replace(/\.md$/, '');
    const { epic = '' } = readFrontmatter(text);
    if (!epic) continue;
    if (!EPIC_REF.test(epic)) problems.push(`${planSlug}: "epic: ${epic}" is not of the form epic-<kebab>`);
    else if (!listed.has(epic)) problems.push(`${planSlug}: "epic: ${epic}" names an epic that does not exist`);
    else if (!listed.get(epic).has(planSlug)) problems.push(`${planSlug}: epic "${epic}" does not list this plan as a node`);
  }
  return { problems, warnings, epics: epicFiles.length, plans: planFiles.length };
}

function parseArgs(argv) {
  const opts = { json: false, check: false, root: null, files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--root') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) return null;
      opts.root = argv[++i];
    } else if (a.startsWith('-')) return null;
    else opts.files.push(a);
  }
  if (opts.check) return opts.json || opts.files.length ? null : opts;
  return opts.files.length === 1 && opts.root === null ? opts : null;
}

const emit = (stream, lines, prefix) => { for (const l of lines) stream.write(`${prefix}${l}\n`); };

export function main(argv) {
  const opts = parseArgs(argv);
  if (opts === null) {
    process.stderr.write(USAGE);
    return 2;
  }
  if (opts.check) {
    const checked = checkRoot(resolve(opts.root ?? process.cwd()), opts.root ?? process.cwd());
    if (checked.unreadable) {
      process.stderr.write(`${checked.unreadable}\n`);
      return 2;
    }
    const { problems, warnings, epics, plans } = checked;
    emit(process.stderr, warnings, 'warning: ');
    if (problems.length) {
      emit(process.stderr, problems, 'problem: ');
      return 1;
    }
    process.stdout.write(`check: OK - ${epics} epic(s) valid, ${plans} plan(s) checked for reverse reciprocity.\n`);
    return 0;
  }
  const [file] = opts.files;
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    const { code, message } = e;
    process.stderr.write(`cannot read ${file}: ${code || message}\n`);
    return 2;
  }
  const { nodes, levels, problems, warnings, progress } = inspect(file, text);
  emit(process.stderr, warnings, 'warning: ');
  const ok = problems.length === 0;
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok, nodes, levels, problems, progress }) + '\n');
    return 0;
  }
  if (!ok) {
    emit(process.stderr, problems, 'problem: ');
    return 1;
  }
  process.stdout.write(diagram(basename(file), nodes, levels) + '\n');
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
