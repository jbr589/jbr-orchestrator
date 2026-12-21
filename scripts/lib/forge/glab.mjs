// glab.mjs: the GitLab adapter of the forge watcher. PURE: it builds argument lists and reads what a call printed;
// the command line (forge-watch-io.mjs) is the only place that starts a program.
//
// The interface (no more):
//   id                          'glab'
//   changeArgv(target)          the command that reads a merge request
//   jobsArgv / bridgesArgv      the commands that read the jobs and the bridges of a pipeline, one page at a time
//   nextPage(response)          the next page of a list from the X-Next-Page header, or null on the last page
//   needsDetail(body)           true when the merge request is open and the pipeline of its head commit failed
//   detailPlan(input)           the lists to read before judging (`host`, `project`, `body`)
//   judge(input)               the verdict of a subscription
//   parseChangeUrl(url)         the host, project and number of a merge request URL (pure text, nothing is asked)
//
// Reading only: every command is `glab api --hostname <host> -i <path>`, with no method, no field, no input.
// There is no default host: a host is always given by the caller.

import { UNTIL, eventSnapshot, eventUrl, isSha, validateHost, validateProject } from '../forge-watch-core.mjs';

export const id = 'glab';

export const changeHead = (body) => body?.diff_refs?.head_sha;
export const changeState = (body) => body?.state;
export const changeUrl = (body) => textOrNull(body?.web_url);
export const armed = (body) => (body?.auto_merge_enabled ?? body?.merge_when_pipeline_succeeds) === true;
export const draft = (body) => body?.draft === true || body?.detailed_merge_status === 'draft_status';
export const currentPipeline = (body) => {
  const head = changeHead(body);
  const pipeline = objOrNull(body?.head_pipeline);
  return isSha(head) && pipeline?.sha === head ? pipeline : null;
};

const MERGE_STATUSES = new Set([
  'blocked_status', 'checking', 'unchecked', 'ci_must_pass', 'ci_still_running', 'discussions_not_resolved',
  'draft_status', 'external_status_checks', 'jira_association_missing', 'mergeable', 'not_approved',
  'not_open', 'policies_denied', 'requested_changes', 'security_policy_violations', 'merge_request_blocked',
  'locked_paths', 'locked_lfs_files', 'title_regex', 'commits_status', 'merge_time',
]);

export function conflict(body) {
  const status = body?.detailed_merge_status;
  const head = changeHead(body);
  const fields = { sha: isSha(head) ? head : null, url: changeUrl(body) };
  if (status === 'need_rebase') return finished('conflict', { cause: 'rebase-required', ...fields }, []);
  const warnings = status == null || status === 'conflict' || MERGE_STATUSES.has(status) ? []
    : [`warning: detailed_merge_status ${JSON.stringify(status)} is not in the table, dropped`];
  if (status === 'conflict' || body?.has_conflicts === true) {
    return finished('conflict', { cause: 'conflict', ...fields }, warnings);
  }
  return waiting(warnings);
}

const IN_PROGRESS = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);
const RED_ENDS = new Map([['canceled', 'canceled'], ['skipped', 'skipped'], ['manual', 'manual']]);
const FINISHED_JOBS = new Set(['success', 'failed', ...RED_ENDS.keys()]);

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOrNull = (value) => (typeof value === 'string' && value !== '' ? value : null);
const objOrNull = (value) => (isObj(value) ? value : null);
const wholeNumber = (value) => Number.isSafeInteger(value) && value >= 1;

// ---------------------------------------------------------------------------------------------
// The commands

function pathOf(host, project) {
  if (!validateHost(host)) throw new Error(`glab: a host name is needed, got ${JSON.stringify(host)}`);
  if (!validateProject(project)) throw new Error(`glab: invalid project ${JSON.stringify(project)}`);
  return encodeURIComponent(project);
}

function need(value, what) {
  if (!wholeNumber(value)) throw new Error(`glab: invalid ${what} (a whole number of 1 or more is expected): ${JSON.stringify(value)}`);
  return value;
}

const call = (host, endpoint) => ['glab', 'api', '--hostname', host, '-i', endpoint];

/** `projects/<encoded project>/merge_requests/<n>`. */
export function changeArgv({ host, project, change } = {}) {
  const encoded = pathOf(host, project);
  return call(host, `projects/${encoded}/merge_requests/${need(change, 'change')}`);
}

function writeArgv(target, fields) {
  if (!isSha(target.sha)) throw new Error('glab: a full commit SHA is needed for a merge');
  const argv = changeArgv(target);
  const endpoint = argv.pop();
  return [...argv, '-X', 'PUT', `${endpoint}/merge`, ...fields, '-f', `sha=${target.sha}`];
}

export const armArgv = (target) => writeArgv(target, ['-F', 'merge_when_pipeline_succeeds=true']);
export const mergeArgv = (target) => writeArgv(target, []);

export function gestureConfirmed(gesture, body, sha) {
  if (body?.state === 'merged') return true;
  if (gesture === 'merge') return body?.state === 'locked';
  const head = changeHead(body);
  return body?.state === 'opened' && isSha(head) && head.toLowerCase() === sha.toLowerCase() && armed(body);
}

/** The jobs of a pipeline, 100 per page. */
export function jobsArgv({ host, project, pipelineId, page = 1 } = {}) {
  const encoded = pathOf(host, project);
  return call(host, `projects/${encoded}/pipelines/${need(pipelineId, 'pipeline')}/jobs?per_page=100&page=${need(page, 'page')}`);
}

/** The bridges (jobs that start a downstream pipeline) of a pipeline, 100 per page. */
export function bridgesArgv({ host, project, pipelineId, page = 1 } = {}) {
  const encoded = pathOf(host, project);
  return call(host, `projects/${encoded}/pipelines/${need(pipelineId, 'pipeline')}/bridges?per_page=100&page=${need(page, 'page')}`);
}

/** The next page of a list: X-Next-Page is empty on the last page. */
export function nextPage(response) {
  const header = isObj(response) && response['headers'] instanceof Map ? response['headers'].get('x-next-page') : undefined;
  return typeof header === 'string' && /^\d+$/.test(header) && Number(header) >= 1 ? Number(header) : null;
}

// ---------------------------------------------------------------------------------------------
// The verdict

const waiting = (warnings = []) => ({ terminal: false, warnings });
const finished = (verdict, extra, warnings) => ({
  terminal: true,
  verdict,
  cause: extra['cause'] ?? null,
  sha: extra['sha'] ?? null,
  url: extra['url'] ?? null,
  job: extra['job'] ?? null,
  warnings,
});

/**
 * What an open merge request says: the pipeline of its head commit. `kind` is `waiting` (nothing to conclude yet),
 * `red` (failed: the jobs say which) or a cause that is a failure on its own (`canceled`, `skipped`, `manual`).
 * Shared by `judge` and `needsDetail`, so that the two never disagree.
 */
function readOpen(body) {
  const warnings = [];
  const pipeline = objOrNull(body['head_pipeline']);
  const head = objOrNull(body['diff_refs'])?.['head_sha'];
  if (pipeline === null) return { kind: 'waiting', warnings };
  if (!isSha(head)) {
    warnings.push('warning: merge request without a valid diff_refs head_sha, asked again');
    return { kind: 'waiting', warnings };
  }
  if (pipeline['sha'] !== head) return { kind: 'waiting', warnings };
  const status = pipeline['status'];
  if (IN_PROGRESS.has(status) || status === 'success') return { kind: 'waiting', warnings };
  if (status === 'failed') return { kind: 'red', pipeline, head, warnings };
  if (RED_ENDS.has(status)) return { kind: RED_ENDS.get(status), pipeline, head, warnings };
  warnings.push(`warning: pipeline status ${JSON.stringify(status)} is not in the table, dropped`);
  return { kind: 'waiting', warnings };
}

/** True when the merge request is open and the pipeline of its head commit failed: the jobs name the failure. */
export function needsDetail(body) {
  const mr = objOrNull(body);
  return mr !== null && mr['state'] === 'opened' && readOpen(mr).kind === 'red';
}

/** The lists to read before judging: the jobs and the bridges of the pipeline of the head commit. */
export function detailPlan({ host, project, body } = {}) {
  if (!needsDetail(body)) return [];
  const pipelineId = body['head_pipeline']['id'];
  if (!wholeNumber(pipelineId)) return [];
  const list = (response) => (Array.isArray(response) ? response : null);
  return [
    { key: 'jobs', label: `jobs of pipeline ${pipelineId}`, argv: (page) => jobsArgv({ host, project, pipelineId, page }), pick: list },
    { key: 'bridges', label: `bridges of pipeline ${pipelineId}`, argv: (page) => bridgesArgv({ host, project, pipelineId, page }), pick: list },
  ];
}

export function progressPlan({ host, project, body }) {
  const pipeline = currentPipeline(body);
  if (!['opened', 'locked'].includes(changeState(body)) || pipeline?.status !== 'running' || !wholeNumber(pipeline.id)) return null;
  const pipelineId = pipeline.id;
  return {
    key: 'jobs', label: `progress of pipeline ${pipelineId}`, argv: (page) => jobsArgv({ host, project, pipelineId, page }),
    pick: (response) => Array.isArray(response) ? response : null,
  };
}

const idOf = (element) => (Number.isFinite(element?.['id']) ? element['id'] : Number.POSITIVE_INFINITY);

/** The first red element, by id, among the jobs and the bridges; a job that is allowed to fail is never red. */
function firstRed(jobs, bridges) {
  const all = [...(Array.isArray(jobs) ? jobs : []), ...(Array.isArray(bridges) ? bridges : [])];
  const red = all.filter((element) => isObj(element) && element['status'] === 'failed' && element['allow_failure'] !== true);
  red.sort((a, b) => idOf(a) - idOf(b));
  return red[0] ?? null;
}

export function observe({ ts, project, change, body, jobs, bridges, last, incomplete }) {
  const warnings = [];
  const state = changeState(body);
  if (!['opened', 'locked', 'merged', 'closed'].includes(state)) {
    return { warnings: ['warning: merge request state outside the event table, dropped'] };
  }
  const event = eventSnapshot({ ts, project, change, sha: changeHead(body) ?? body.sha, url: changeUrl(body) });
  if (state === 'closed' || state === 'merged') {
    event.kind = `change.${state}`;
    return { event, warnings };
  }
  const pipeline = currentPipeline(body);
  if (!pipeline) return { event, warnings };
  const { status, id, web_url: url } = pipeline;
  event.pipeline = wholeNumber(id) ? id : null;
  event.url = eventUrl(url) ?? event.url;
  if (IN_PROGRESS.has(status)) {
    if (armed(body)) event.kind = 'change.armed';
    else if (status === 'running') event.kind = 'ci.running';
    if (status === 'running' && jobs != null) {
      const known = jobs.filter((job) => FINISHED_JOBS.has(job?.status) || IN_PROGRESS.has(job?.status) || job?.status === 'canceling');
      if (known.length < jobs.length) warnings.push('warning: job status outside the event table, dropped');
      const pending = known.filter((job) => !FINISHED_JOBS.has(job.status));
      pending.sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || idOf(a) - idOf(b));
      Object.assign(event, { stage: textOrNull(pending[0]?.stage), done: known.length - pending.length, total: known.length });
    } else if (status === 'running' && last?.sha === event.sha && last.pipeline === event.pipeline) {
      const { stage, done, total } = last;
      Object.assign(event, { stage, done, total });
    }
  } else if (status === 'failed') {
    event.kind = 'ci.failed';
    event.cause = 'job-failed';
    const red = incomplete ? null : firstRed(jobs, bridges);
    event.job = textOrNull(red?.name);
    event.url = eventUrl(red?.web_url) ?? event.url;
    if (incomplete && last?.kind === event.kind && last.sha === event.sha && last.pipeline === event.pipeline) {
      Object.assign(event, { job: last.job, url: last.url });
    }
  } else if (RED_ENDS.has(status)) {
    event.kind = 'ci.canceled';
    event.cause = RED_ENDS.get(status);
  } else if (status === 'success') {
    event.kind = 'ci.success';
  } else {
    event.kind = 'ci.other';
    warnings.push(`warning: pipeline status ${JSON.stringify(status)} is not in the table, dropped`);
  }
  return { event, warnings };
}

/**
 * The verdict of a subscription from what a merge request is now: `{ terminal, verdict, cause, sha, url, job, warnings }`
 * (the first row that applies), or `{ terminal: false, warnings }` when nothing is settled. A recognized conflict
 * settles an open request with no failing CI verdict. Values outside the tables are dropped with a warning.
 */
export function judge({ until, body, jobs = null, bridges = null } = {}) {
  if (!UNTIL.includes(until)) return waiting([`warning: condition ${JSON.stringify(until)} is not in the table, dropped`]);
  if (!isObj(body)) return waiting(['warning: the merge request body is missing or unreadable, asked again']);
  const url = textOrNull(body['web_url']);
  switch (body['state']) {
    case 'merged':
      return isSha(body['merge_commit_sha']) ? finished('merged', { sha: body['merge_commit_sha'], url }, []) : waiting();
    case 'closed':
      return finished('closed', { url }, []);
    case 'locked':
      return waiting();
    case 'opened':
      break;
    default:
      return waiting([`warning: merge request state ${JSON.stringify(body['state'])} is not in the table, dropped`]);
  }
  const open = readOpen(body);
  const pipelineUrl = textOrNull(open['pipeline']?.['web_url']);
  if (open.kind === 'waiting') {
    const merge = conflict(body);
    return { ...merge, warnings: [...open.warnings, ...merge.warnings] };
  }
  if (open.kind === 'red') {
    const red = firstRed(jobs, bridges);
    return finished('failed', {
      cause: 'job-failed',
      sha: open.head,
      url: red ? textOrNull(red['web_url']) ?? pipelineUrl : pipelineUrl,
      job: red ? textOrNull(red['name']) : null,
    }, open.warnings);
  }
  return finished('failed', { cause: open.kind, sha: open.head, url: pipelineUrl }, open.warnings);
}

// ---------------------------------------------------------------------------------------------
// The URL of a change

// `https://<host>[:<port>]/<group>[/<subgroup>...]/<project>/-/merge_requests/<n>`, nothing else (no query, no fragment).
const CHANGE_URL = /^https:\/\/([A-Za-z0-9][A-Za-z0-9.-]*)(?::\d{1,5})?\/([A-Za-z0-9_.\/-]+)\/-\/merge_requests\/([1-9]\d{0,15})\/?$/;

/** The URL of a merge request -> `{ host, project, change }` (host in lower case), or `null`. */
export function parseChangeUrl(url) {
  const found = typeof url === 'string' ? CHANGE_URL.exec(url) : null;
  if (!found) return null;
  const [, host, project, number] = found;
  const change = Number(number);
  if (!validateHost(host) || !validateProject(project) || !wholeNumber(change)) return null;
  return { host: host.toLowerCase(), project, change };
}
