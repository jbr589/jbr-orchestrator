// overview-core.mjs: the pure core of `overview`, the one page the orchestrator reads before it acts. No disk, no clock,
// no environment: the command (scripts/overview.mjs) reads the registry, the harness, git and the transcript.
//
//   formatK(tokens)                  '250k', '200.001k': the tokens over 1000, at most 3 decimals, no trailing zero
//   handoverDue(tokens, threshold)   true strictly above the threshold, never without a context
//   parsePlan(text, id)              { plan: { id, status, phases: { todo, inProgress, done } }, warnings }
//   buildReport(input)               the report of `--json`
//   renderOverview(report)           the text of the page, without a final line break

import { basename } from 'node:path';

import { lastVerdict } from './sessions-core.mjs';

export const PLAN_STATUSES = Object.freeze(['draft', 'ready', 'in-progress', 'done']);
export const PHASE_STATUSES = Object.freeze(['todo', 'in progress', 'done']);

const CONTROL_G = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]', 'g');
const shown = (value) => String(value).replace(CONTROL_G, '?');
const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';

// ---------------------------------------------------------------------------------------------
// The context

/** Tokens -> `<n>k`: thousands with at most 3 decimals, no trailing zero, a dot, no grouping. */
export function formatK(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return '?';
  return `${Number((tokens / 1000).toFixed(3))}k`;
}

/** The handover is due when the context is strictly above the threshold; an unknown context is never due. */
export function handoverDue(tokens, threshold) {
  return typeof tokens === 'number' && Number.isFinite(tokens) && tokens > threshold;
}

// ---------------------------------------------------------------------------------------------
// A plan

const FRONT_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const STATUS_RE = /^status:[ \t]*(.*)$/m;
const SEPARATOR_CELL = /^:?-+:?$/;

function cellsOf(line) {
  const trimmed = line.trim();
  const inner = trimmed.slice(1, trimmed.endsWith('|') ? -1 : undefined);
  return inner.split('|').map((cell) => cell.trim());
}

/** The first table whose header has a `Status` cell (any case, any column): the cells of that column, row by row. */
function statusColumn(lines) {
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trim().startsWith('|')) {
      i += 1;
      continue;
    }
    let end = i;
    while (end < lines.length && lines[end].trim().startsWith('|')) end += 1;
    const block = lines.slice(i, end);
    i = end;
    if (block.length < 2) continue;
    const separator = cellsOf(block[1]);
    if (!separator.every((cell) => SEPARATOR_CELL.test(cell))) continue;
    const column = cellsOf(block[0]).findIndex((cell) => cell.toLowerCase() === 'status');
    if (column === -1) continue;
    return block.slice(2).map((row) => cellsOf(row)[column] ?? '');
  }
  return [];
}

/**
 * Text of a plan (the human view) -> `{ plan, warnings }`. `status` is the `status:` of the front matter when it is in
 * the table `draft | ready | in-progress | done`, `null` otherwise (with a warning when a value is there). `phases` counts
 * the rows of the summary table by their status cell; a cell outside `todo | in progress | done` is not counted, with a
 * warning. No front matter, no table, no `Status` column: nothing is counted.
 */
export function parsePlan(text, id) {
  const warnings = [];
  const plan = { id, status: null, phases: { todo: 0, inProgress: 0, done: 0 } };
  const source = isStr(text) ? text : '';
  const front = FRONT_RE.exec(source);
  if (front) {
    const found = STATUS_RE.exec(front[1]);
    let value = found ? found[1].replace(/\s+#.*$/, '').trim() : '';
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    if (value !== '') {
      if (PLAN_STATUSES.includes(value)) plan.status = value;
      else warnings.push(`warning: plan ${shown(id)}: status "${shown(value)}" is not in the table, ignored`);
    }
  }
  for (const cell of statusColumn(source.split(/\r?\n/))) {
    if (cell === 'todo') plan.phases.todo += 1;
    else if (cell === 'in progress') plan.phases.inProgress += 1;
    else if (cell === 'done') plan.phases.done += 1;
    else warnings.push(`warning: plan ${shown(id)}: phase status "${shown(cell)}" is not in the table, ignored`);
  }
  return { plan, warnings };
}

// ---------------------------------------------------------------------------------------------
// The report

/**
 * The sessions of the page: the snapshot of the registry, the orchestrator itself left out (the current address, and the
 * addresses it had before: a recorded session that was never launched).
 */
function pageSessions(snap) {
  const address = snap['orchestrator'];
  const list = Array.isArray(snap['sessions']) ? snap['sessions'] : [];
  const isAddress = (session) => {
    if (!isObj(address)) return false;
    if (isStr(address['sessionId'])) return session['sessionId'] === address['sessionId'];
    return isStr(address['ref']) && session['ref'] === address['ref'];
  };
  return list.filter((session) => !isAddress(session) && (session['unmanaged'] || session['launchedAt'] !== null));
}

/**
 * The report of `--json`. `input`: `{ now, base, threshold, entries, snap, contextTokens, worktrees, plans }`, where
 * `snap` is the snapshot of the registry, `worktrees` = `[{ path, branch, dirty, ahead }]` and `plans` = the `plan` of
 * `parsePlan`, in order. Sessions to close: not closed, and the last verdict of the journal is `closable`.
 */
export function buildReport(input) {
  const { now, base, threshold, entries, snap, contextTokens, worktrees, plans } = input;
  const address = snap['orchestrator'];
  const sessions = pageSessions(snap);
  const toClose = sessions
    .filter((session) => session['state'] !== 'closed' && lastVerdict(entries, session)?.verdict === 'closable')
    .map((session) => ({ name: session['name'], sessionId: session['sessionId'] }));
  return {
    schema: 1,
    generatedAt: now.toISOString(),
    base,
    orchestrator: isObj(address) ? { name: address['name'], ref: address['ref'], sessionId: address['sessionId'] } : null,
    context: { tokens: contextTokens, threshold, handoverDue: handoverDue(contextTokens, threshold) },
    sessions: sessions.map((session) => ({
      name: session['name'], ref: session['ref'], sessionId: session['sessionId'], state: session['state'],
      plan: session['plan'], unmanaged: session['unmanaged'],
    })),
    worktrees,
    plans,
    toClose,
  };
}

// ---------------------------------------------------------------------------------------------
// The text

function section(title, rows) {
  return [title, ...(rows.length > 0 ? rows : ['  (none)'])];
}

/** The page as text, without a final line break. A control character of a value is shown as `?`. */
export function renderOverview(report) {
  const { orchestrator, context } = report;
  const lines = [
    orchestrator ? `Orchestrator: ${shown(orchestrator['name'])} (${shown(orchestrator['ref'] ?? '?')})` : 'Orchestrator: address not set',
  ];
  const known = context['tokens'] !== null;
  const due = known && context['handoverDue'] ? ' - handover due' : '';
  lines.push(`Context: ${known ? formatK(context['tokens']) : 'unknown'} (threshold ${formatK(context['threshold'])})${due}`);
  lines.push(...section('Sessions:', report['sessions'].map((session) => {
    const mark = session['unmanaged'] ? ' [unmanaged - never closable]' : '';
    const plan = session['plan'] ? ` - ${basename(session['plan'])}` : '';
    return shown(`  ${String(session['state']).padEnd(8)} ${String(session['ref'] ?? '-').padEnd(9)} ${session['name']}${mark}${plan}`);
  })));
  lines.push(...section('Worktrees:', report['worktrees'].map((tree) => {
    const dirty = tree['dirty'] ? 'dirty' : 'clean';
    return shown(`  ${tree['branch'] ?? '(detached)'}  ${tree['path']}  ${dirty}  ahead ${tree['ahead'] ?? '?'}`);
  })));
  lines.push(...section(`Plans (origin/${shown(report['base'])}):`, report['plans'].map((plan) => {
    const { done, todo, inProgress } = plan['phases'];
    return shown(`  ${plan['id']}  ${plan['status'] ?? '?'}  ${done}/${todo + inProgress + done} phases done`);
  })));
  lines.push(...section('To close:', report['toClose'].map((session) => shown(`  ${session['name']}`))));
  return lines.join('\n');
}
