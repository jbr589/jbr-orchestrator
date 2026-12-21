// lifecycle-core.mjs: the PURE core of the life cycle verbs of `sessions.mjs` that sit around a launch and a stop: proposals
// (`propose`, `launch --proposal`, `withdraw`), `forced-closures` and `fix`.
//
// No disk, no clock, no environment, no sub-process: the journal lines, the facts and the times are arguments; `scripts/sessions.mjs`
// reads, writes and runs. Judges: `test/lifecycle.test.mjs`.
//
// Closed vocabularies: a value outside a table is never cast in silence. It is dropped, or it refuses, and the caller says so.

import { scrub } from './scrub-core.mjs';

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';
const isText = (value) => isStr(value) && value !== '';
const CONTROL_G = /[\u0000-\u001f\u007f\u2028\u2029]/g;
const oneLine = (text) => String(text ?? '').replace(CONTROL_G, ' ').trim();
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}\u2026` : text);
const SHA_RE = /^[0-9a-f]{40}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const validBranch = (name) => isStr(name) && BRANCH_RE.test(name) && !name.includes('..') && !name.endsWith('/') && !name.endsWith('.lock');

// ---------------------------------------------------------------------------------------------
// Proposals

/** The id of a proposal. */
export const PROPOSAL_ID_RE = /^p-[0-9a-f]{8}$/;
/** What a proposal can be, given the journal: waiting for a go, withdrawn, or launched (a `launched` line carries its id). */
export const PROPOSAL_STATES = Object.freeze(['pending', 'withdrawn', 'launched']);

/**
 * The state of a proposal read from the journal lines: `launched` once a `launched` line carries the id, `withdrawn` once a
 * `proposal-withdrawn` line does, `pending` otherwise. A launched proposal wins over a withdrawal (the session exists).
 */
export function proposalState(entries, id) {
  const lines = Array.isArray(entries) ? entries.filter((line) => isObj(line) && line['proposal'] === id) : [];
  if (lines.some((line) => line['event'] === 'launched')) return 'launched';
  if (lines.some((line) => line['event'] === 'proposal-withdrawn')) return 'withdrawn';
  return 'pending';
}

/** The name of a proposal, from the record or the journal (`null` when none). */
export function proposalName(entries, id) {
  const line = (Array.isArray(entries) ? entries : []).findLast((item) => isObj(item) && item['proposal'] === id && isText(item['name']));
  return line ? line['name'] : null;
}

/** How long a lock whose process is gone is respected before it is taken over: the launch it guards may still be finishing. */
export const LOCK_STALE_MS = 180_000;

/**
 * Is a proposal lock still held? `content` is the text of the lock file, `mtimeMs` its date, `now` the clock (ms) and `pidAlive` the
 * answer of a process probe for the pid that the lock names. A lock that cannot be read, or that names a live process, is held; a
 * lock whose process is gone and that is older than `LOCK_STALE_MS` is stale (the caller removes it).
 */
export function lockIsStale({ content, mtimeMs, now, pidAlive }) {
  let lock = null;
  try { lock = JSON.parse(content); } catch { /* an unreadable lock is held */ }
  if (!isObj(lock) || !Number.isInteger(lock['pid']) || lock['pid'] <= 0) return false;
  if (pidAlive === true || !Number.isFinite(mtimeMs) || !Number.isFinite(now)) return false;
  return now - mtimeMs > LOCK_STALE_MS;
}

/** The options that `launch --proposal` accepts besides the id (the others belong to the proposal, which froze them). */
export const PROPOSAL_LAUNCH_OPTIONS = Object.freeze(['proposal', 'confirm', 'json', 'dir', 'config']);

/** The options of a `launch --proposal` call that are not allowed with it (`--name`, `--tier`, ...), in the order given. */
export function mixedOptions(values) {
  return Object.keys(isObj(values) ? values : {}).filter((key) => !PROPOSAL_LAUNCH_OPTIONS.includes(key) && values[key] !== undefined);
}

// ---------------------------------------------------------------------------------------------
// forced-closures

/** A date typed after `--since` -> milliseconds, or `null`: `YYYY-MM-DD` (UTC midnight) or a full ISO instant with a zone. */
export function parseSince(text) {
  if (!isStr(text)) return null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(text);
  if (!day && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) return null;
  const ms = Date.parse(day ? `${text}T00:00:00.000Z` : text);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The `close-forced` lines of the journal, oldest first: `[{ ts, name, lifted, reason }]`, from `sinceMs` on (included) when given.
 * A line whose shape is not that of the contract is left out.
 */
export function forcedClosures(entries, { sinceMs = null } = {}) {
  const found = [];
  for (const line of Array.isArray(entries) ? entries : []) {
    if (!isObj(line) || line['event'] !== 'close-forced' || !isText(line['ts']) || Number.isNaN(Date.parse(line['ts']))) continue;
    if (!isText(line['name']) || !Array.isArray(line['lifted']) || !isText(line['reason'])) continue;
    if (sinceMs !== null && Date.parse(line['ts']) < sinceMs) continue;
    found.push({ ts: line['ts'], name: line['name'], lifted: line['lifted'].filter(isText), reason: line['reason'] });
  }
  return found.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

/** One line of text for a forced closure. */
export const forcedLine = (item) => `${item.ts}  ${item.name}  lifted: ${item.lifted.join(', ')}  reason: ${oneLine(item.reason)}`;

// ---------------------------------------------------------------------------------------------
// close-batch

/**
 * The text of `close-batch`. `closed` tells whether the sessions were stopped (`--confirm`); `closable` is then the list of the sessions
 * that were stopped. Every item is `{ name, sessionId }` (`refused` also carries `reasons`).
 */
export function batchText({ confirmed, closable, refused }) {
  const done = confirmed ? 'closed' : 'closable';
  const lines = [`${closable.length} ${done}, ${refused.length} refused.`];
  const label = confirmed ? 'Closed' : 'Closable';
  for (const item of closable) lines.push(`  ${label}: ${item.name} (${item.sessionId})`);
  for (const item of refused) lines.push(`  Refused: ${item.name} (${item.sessionId}) - ${item.reasons.join(', ')}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// fix: a red pipeline goes back to the worktree that `close --work-pushed` left in place

/** Reasons why `fix` refuses (closed table, in this order). */
export const FIX_REASONS = Object.freeze([
  'change-unreadable', 'change-not-open', 'branch-invalid', 'session-not-found', 'worktree-absent', 'worktree-different', 'worktree-dirty',
  'head-differs', 'worktree-occupied', 'no-red-ci', 'facts-unreadable',
]);

/**
 * The facts of a change that `fix` needs, from the body that the forge gave (`forge` is `gh` or `glab`): `{ state, branch, sha, url }`,
 * or `null` when the body cannot be read (`target` is the branch the change goes to). `branch` is empty when the change comes from another project (a fork): no worktree of ours.
 */
export function changeFacts(forge, body) {
  if (!isObj(body)) return null;
  if (forge === 'glab') {
    const state = ['opened', 'locked', 'merged', 'closed'].includes(body['state']) ? body['state'] : null;
    const sha = isObj(body['diff_refs']) && isStr(body['diff_refs']['head_sha']) ? body['diff_refs']['head_sha'] : null;
    const same = Number.isSafeInteger(body['target_project_id']) && body['source_project_id'] === body['target_project_id'];
    if (state === null || sha === null || !isStr(body['source_branch'])) return null;
    return { state, branch: same ? body['source_branch'] : '', target: isStr(body['target_branch']) ? body['target_branch'] : null, sha, url: isText(body['web_url']) ? body['web_url'] : null };
  }
  if (forge === 'gh') {
    const head = isObj(body['head']) ? body['head'] : {};
    const base = isObj(body['base']) ? body['base'] : {};
    let state = null;
    if (body['state'] === 'open') state = 'opened';
    else if (body['state'] === 'closed') state = isText(body['merged_at']) ? 'merged' : 'closed';
    const same = isObj(head['repo']) && isObj(base['repo']) && isText(head['repo']['full_name']) && head['repo']['full_name'] === base['repo']['full_name'];
    if (state === null || !isStr(head['sha']) || !isStr(head['ref'])) return null;
    return { state, branch: same ? head['ref'] : '', target: isStr(base['ref']) ? base['ref'] : null, sha: head['sha'], url: isText(body['html_url']) ? body['html_url'] : null };
  }
  return null;
}

/** The last event of a change in the stream of the watcher (lines already read): `{ kind, sha, job, url }`, or `null`. */
export function lastChangeEvent(events, project, change) {
  const found = (Array.isArray(events) ? events : []).findLast((event) => isObj(event) && event['project'] === project && event['change'] === change);
  return found ? { kind: found['kind'], sha: found['sha'], job: found['job'] ?? null, url: found['url'] ?? null } : null;
}

/**
 * The stop that left a worktree on `branch`: the last `closed` line with the mode `work-pushed` for it, as
 * `{ name, sessionId, worktree }` (the worktree it left in place), or `null`.
 */
export function keptWorktree(entries, branch) {
  const line = (Array.isArray(entries) ? entries : []).findLast((item) => isObj(item) && item['event'] === 'closed' && item['mode'] === 'work-pushed'
    && item['branch'] === branch && Array.isArray(item['left']) && item['left'].some((left) => isObj(left) && left['type'] === 'worktree'));
  if (!line) return null;
  const left = line['left'].find((item) => isObj(item) && item['type'] === 'worktree');
  return { name: line['name'], sessionId: line['sessionId'] ?? null, worktree: left['target'] };
}

/**
 * Judgment of `fix` on the collected facts -> the reasons (order of `FIX_REASONS`, no duplicate; empty = go). A fact that is missing
 * refuses `facts-unreadable`. Facts: `change` (`changeFacts` or `null`), `session` (`keptWorktree` or `null`), `worktree`
 * (`{ exists, branch, head, clean }` of the kept worktree), `occupied` (an open session works in it), `event` (`lastChangeEvent`).
 * The kept worktree must be clean, on the branch of the change, at the head of the change; the pipeline of that head must be red.
 */
export function judgeFix(facts) {
  const reasons = new Set();
  const f = isObj(facts) ? facts : {};
  const change = isObj(f['change']) ? f['change'] : null;
  if (change === null || !SHA_RE.test(change['sha'] ?? '')) reasons.add('change-unreadable');
  else {
    if (change['state'] !== 'opened') reasons.add('change-not-open');
    if (!validBranch(change['branch']) || ['main', 'master', 'dev'].includes(change['branch'])) reasons.add('branch-invalid');
  }
  const session = isObj(f['session']) ? f['session'] : null;
  const worktree = isObj(f['worktree']) ? f['worktree'] : null;
  // A stop line without the id of the session cannot be tied to a plan to start the correction from: the same as no stop at all.
  if (session === null || !isText(session['sessionId'])) reasons.add('session-not-found');
  else if (worktree === null || typeof worktree['exists'] !== 'boolean') reasons.add('facts-unreadable');
  else if (!worktree['exists']) reasons.add('worktree-absent');
  else {
    if (!isStr(worktree['branch']) || (change !== null && worktree['branch'] !== change['branch'])) reasons.add('worktree-different');
    if (worktree['clean'] === false) reasons.add('worktree-dirty');
    else if (worktree['clean'] !== true) reasons.add('facts-unreadable');
    if (!isStr(worktree['head'])) reasons.add('facts-unreadable');
    else if (change !== null && isStr(change['sha']) && worktree['head'] !== change['sha']) reasons.add('head-differs');
    if (f['occupied'] === true) reasons.add('worktree-occupied');
    else if (f['occupied'] !== false) reasons.add('facts-unreadable');
  }
  const event = isObj(f['event']) ? f['event'] : null;
  if (event === null || event['kind'] !== 'ci.failed' || (change !== null && event['sha'] !== change['sha'])) reasons.add('no-red-ci');
  return FIX_REASONS.filter((reason) => reasons.has(reason));
}

/** What to do about each refusal of `fix` (one line). */
export function fixAdvice(reason) {
  switch (reason) {
    case 'change-unreadable': return 'the forge did not answer, or answered something unreadable: try again';
    case 'change-not-open': return 'the change is merged or closed: there is nothing to fix';
    case 'branch-invalid': return 'the source branch of the change is invalid, protected, or comes from another project';
    case 'session-not-found': return 'no session was stopped by `close --work-pushed` on this branch: send the problem back to its session, or start one by hand';
    case 'worktree-absent': return 'the kept worktree is gone (a cleaning ran, or it was removed by hand): start a session by hand';
    case 'worktree-different': return 'the kept worktree is not on the branch of the change: look at it before launching anything';
    case 'worktree-dirty': return 'the kept worktree has uncommitted changes: look at them before launching anything';
    case 'head-differs': return 'the kept worktree is not at the head of the change: look at it before launching anything';
    case 'worktree-occupied': return 'an open session already works in this worktree: send it the problem instead';
    case 'no-red-ci': return 'the stream of the watcher does not say that the pipeline of the current head failed: there is nothing to fix';
    default: return 'a fact is unreadable: try again';
  }
}

export const TRACE_LINES = 60;
export const TRACE_LINE_MAX = 300;
export const TRACE_TOTAL_MAX = 6_000;
export const BRIEF_MAX = 9_000;
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const SECTION_RE = /section_(?:start|end):\d+:\S*/g;
const NOISE_RE = /\s\((?:skip|pass|todo)\)\s/;

/**
 * The last lines of a job trace, cleaned: ANSI sequences, carriage-return overwrites and section markers removed, every line scrubbed
 * of secrets and personal data and clipped. At most `TRACE_LINES` lines and `TRACE_TOTAL_MAX` characters (the oldest go first).
 * Never throws: an unreadable trace gives `[]`.
 */
export function traceTail(text, { homeDir } = {}) {
  if (!isStr(text)) return [];
  // The whole text goes through the scrub first: a secret that spans several lines (a private key block) must not survive a per-line scrub.
  const lines = scrub(text.replace(ANSI_RE, '').replace(SECTION_RE, ''), { homeDir }).split('\n')
    .map((line) => oneLine(scrub(line.split('\r').findLast((part) => part.trim() !== '') ?? '', { homeDir })))
    .filter((line) => line !== '' && !NOISE_RE.test(line))
    .map((line) => clip(line, TRACE_LINE_MAX))
    .slice(-TRACE_LINES);
  while (lines.length > 0 && lines.reduce((total, line) => total + line.length + 1, 0) > TRACE_TOTAL_MAX) lines.shift();
  return lines;
}

/** The numeric id of a job from its URL (`.../-/jobs/<id>`), or `null`. */
export const jobIdOf = (url) => (isStr(url) ? /\/-\/jobs\/(\d+)(?:[/?#]|$)/.exec(url)?.[1] ?? null : null);

/**
 * The brief of a correction session (English: the session reads it). `trace` is the output of `traceTail`, or `null` when the trace
 * could not be read. Bounded by `BRIEF_MAX` whatever the inputs: the oldest lines of the trace are dropped first.
 */
export function fixBrief({ project, change, sha, branch, target, worktree, url, job, jobUrl, trace }) {
  const header = [
    `# Fix the red pipeline of change !${change} (${oneLine(project)})`,
    '',
    ...(isText(url) ? [`- Change: ${oneLine(url)}`] : []),
    `- Head SHA: ${sha}`,
    `- Branch: ${clip(oneLine(branch), 200)}${isText(target) ? ` (target ${clip(oneLine(target), 100)})` : ''}`,
    `- Worktree (kept by the stop of the previous session; you are in it): ${clip(oneLine(worktree), 300)}`,
    `- Red job: ${isText(job) ? clip(oneLine(job), 120) : 'unknown'}${isText(jobUrl) ? ` ${clip(oneLine(jobUrl), 300)}` : ''}`,
    '',
  ];
  const task = [
    '## Task',
    '',
    '1. Find the cause in the trace above (or read the job again at the link), fix it in this worktree, on this branch only.',
    '2. Run the checks of the project locally, then commit.',
    '3. Push to the same branch with a plain `git push` (never force). Do not watch the pipeline.',
    '4. Report with `report` (Verdict: done, the link of the change, the new short SHA), then record `verdict --pushed` and end your turn.',
    '5. If you cannot fix it, report `Verdict: blocked` with the name of the job and what you tried.',
    '',
  ];
  // The trace is data, and a line of it may hold backticks: the fence is longer than any run of them, so that it cannot be closed early.
  const fence = (lines) => '`'.repeat(Math.max(3, ...(lines ?? []).flatMap((line) => (line.match(/`+/g) ?? []).map((run) => run.length + 1))));
  const body = (lines) => [
    ...header,
    '## Last lines of the job trace (cleaned)',
    '',
    ...(lines === null || lines.length === 0 ? ['(the trace could not be read: open the job link above)'] : [fence(lines), ...lines, fence(lines)]),
    '',
    ...task,
  ].join('\n');
  const lines = Array.isArray(trace) ? [...trace] : null;
  let brief = body(lines);
  while (lines !== null && lines.length > 0 && brief.length > BRIEF_MAX) {
    lines.shift();
    brief = body(lines);
  }
  return clip(brief, BRIEF_MAX);
}

/** The name and the folder-safe slug of the correction session of a change at a head: `FIX-<change>-<sha7>`. */
export function fixName({ change, sha }) {
  const name = `FIX-${change}-${String(sha).slice(0, 7).toUpperCase()}`;
  return { name, slug: name.toLowerCase() };
}
