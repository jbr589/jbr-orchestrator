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
//
// Reading only: every command is `glab api --hostname <host> -i <path>`, with no method, no field, no input.
// There is no default host: a host is always given by the caller.

import { UNTIL, isSha, validateHost, validateProject } from '../forge-watch-core.mjs';

export const id = 'glab';

const IN_PROGRESS = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);
const RED_ENDS = new Map([['canceled', 'canceled'], ['skipped', 'skipped'], ['manual', 'manual']]);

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

const idOf = (element) => (Number.isFinite(element?.['id']) ? element['id'] : Number.POSITIVE_INFINITY);

/** The first red element, by id, among the jobs and the bridges; a job that is allowed to fail is never red. */
function firstRed(jobs, bridges) {
  const all = [...(Array.isArray(jobs) ? jobs : []), ...(Array.isArray(bridges) ? bridges : [])];
  const red = all.filter((element) => isObj(element) && element['status'] === 'failed' && element['allow_failure'] !== true);
  red.sort((a, b) => idOf(a) - idOf(b));
  return red[0] ?? null;
}

/**
 * The verdict of a subscription from what a merge request is now: `{ terminal, verdict, cause, sha, url, job, warnings }`
 * (the first row that applies), or `{ terminal: false, warnings }` when nothing is settled. `detailed_merge_status`
 * never decides. A value outside a table is dropped with a warning, never cast.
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
  if (open.kind === 'waiting') return waiting(open.warnings);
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
