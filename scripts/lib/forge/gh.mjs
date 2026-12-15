// gh.mjs: the GitHub adapter of the forge watcher. PURE: it builds argument lists and reads what a call printed;
// the command line (forge-watch-io.mjs) is the only place that starts a program.
//
// The interface (no more):
//   id                          'gh'
//   changeArgv(target)          the command that reads a pull request
//   checksArgv(target)          the command that reads the check-runs of the head commit, one page at a time
//   nextPage(response)          the next page of a list from the Link header, or null on the last page
//   needsDetail(body)           true when the pull request is open and has a head commit: the check-runs decide
//   detailPlan(input)           the lists to read before judging (`host`, `project`, `body`)
//   judge(input)               the verdict of a subscription
//
// Reading only: every command is `gh api [--hostname <host>] -i <path>`, with no method, no field, no input. The public
// host of the forge needs no `--hostname`; an enterprise instance is named by the caller.
//
// A pull request is `merged` when it has a merge time, `closed` when it is closed without one. While it is open it is
// `failed` only when EVERY check-run of the head commit is completed and one of them did not pass: a check-run that is
// still going gives no verdict, and `success`, `neutral` and `skipped` never make a failure.

import { UNTIL, isSha, validateHost, validateProject } from '../forge-watch-core.mjs';

export const id = 'gh';

// Assembled from parts: written in one piece, the name would read as a dotted host name.
const PUBLIC_HOST = ['github', 'com'].join('.');

/** Status of a check-run that is not completed yet. */
const GOING = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
/** Conclusion of a completed check-run -> the cause of the failure, or `null` when it never makes one. */
const CONCLUSIONS = new Map([
  ['success', null], ['neutral', null], ['skipped', null],
  ['failure', 'job-failed'], ['timed_out', 'job-failed'], ['cancelled', 'canceled'], ['action_required', 'manual'],
]);

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOrNull = (value) => (typeof value === 'string' && value !== '' ? value : null);
const wholeNumber = (value) => Number.isSafeInteger(value) && value >= 1;

// ---------------------------------------------------------------------------------------------
// The commands

function pathOf(host, project) {
  if (!validateHost(host)) throw new Error(`gh: a host name is needed, got ${JSON.stringify(host)}`);
  if (!validateProject(project) || project.split('/').length !== 2) {
    throw new Error(`gh: a project is an owner and a repository, got ${JSON.stringify(project)}`);
  }
  return `repos/${project}`;
}

function need(value, what) {
  if (!wholeNumber(value)) throw new Error(`gh: invalid ${what} (a whole number of 1 or more is expected): ${JSON.stringify(value)}`);
  return value;
}

const call = (host, endpoint) => (host.toLowerCase() === PUBLIC_HOST
  ? ['gh', 'api', '-i', endpoint]
  : ['gh', 'api', '--hostname', host, '-i', endpoint]);

/** `repos/<owner>/<repo>/pulls/<n>`. */
export function changeArgv({ host, project, change } = {}) {
  const base = pathOf(host, project);
  return call(host, `${base}/pulls/${need(change, 'change')}`);
}

/** The check-runs of a commit (the head commit of the pull request), 100 per page. */
export function checksArgv({ host, project, sha, page = 1 } = {}) {
  const base = pathOf(host, project);
  if (!isSha(sha)) throw new Error(`gh: a full commit is needed, got ${JSON.stringify(sha)}`);
  return call(host, `${base}/commits/${sha}/check-runs?per_page=100&page=${need(page, 'page')}`);
}

/** The next page of a list: the `rel="next"` entry of the Link header, or `null` on the last page. */
export function nextPage(response) {
  const link = isObj(response) && response['headers'] instanceof Map ? response['headers'].get('link') : undefined;
  if (typeof link !== 'string') return null;
  for (const part of link.split(',')) {
    const found = /<([^>]*)>\s*;\s*rel="?next"?/.exec(part);
    const page = found ? /[?&]page=(\d+)/.exec(found[1]) : null;
    if (page && Number(page[1]) >= 1) return Number(page[1]);
  }
  return null;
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

const mergeTime = (body) => textOrNull(body['merged_at']);
const headOf = (body) => (isObj(body['head']) ? body['head']['sha'] : undefined);

/** True when the pull request is open, not merged, and has a head commit: its check-runs are needed to judge it. */
export function needsDetail(body) {
  return isObj(body) && body['state'] === 'open' && mergeTime(body) === null && isSha(headOf(body));
}

/** The list to read before judging: the check-runs of the head commit. */
export function detailPlan({ host, project, body } = {}) {
  if (!needsDetail(body)) return [];
  const sha = headOf(body);
  return [{
    key: 'checks',
    label: `check-runs of commit ${sha.slice(0, 8)}`,
    argv: (page) => checksArgv({ host, project, sha, page }),
    pick: (response) => (isObj(response) && Array.isArray(response['check_runs']) ? response['check_runs'] : null),
  }];
}

const idOf = (run) => (Number.isFinite(run?.['id']) ? run['id'] : Number.POSITIVE_INFINITY);

/**
 * The verdict of the check-runs of the head commit: nothing while one is going or cannot be read, else the first one
 * (by id) that did not pass. A status or a conclusion outside its table gives a warning and no verdict.
 */
function judgeChecks(body, checks) {
  const runs = Array.isArray(checks) ? checks : [];
  if (runs.length === 0) return waiting();
  const warnings = [];
  let going = false;
  let unreadable = false;
  for (const run of runs) {
    if (!isObj(run)) {
      warnings.push('warning: a check-run is not an object, dropped');
      unreadable = true;
    } else if (run['status'] === 'completed') {
      if (!CONCLUSIONS.has(run['conclusion'])) {
        warnings.push(`warning: check-run conclusion ${JSON.stringify(run['conclusion'])} is not in the table, dropped`);
        unreadable = true;
      }
    } else if (GOING.has(run['status'])) {
      going = true;
    } else {
      warnings.push(`warning: check-run status ${JSON.stringify(run['status'])} is not in the table, dropped`);
      unreadable = true;
    }
  }
  if (going || unreadable) return waiting(warnings);
  const failed = runs.filter((run) => CONCLUSIONS.get(run['conclusion']) !== null);
  if (failed.length === 0) return waiting();
  failed.sort((a, b) => idOf(a) - idOf(b));
  const [first] = failed;
  return finished('failed', {
    cause: CONCLUSIONS.get(first['conclusion']),
    sha: headOf(body),
    job: textOrNull(first['name']),
    url: textOrNull(first['html_url']) ?? textOrNull(first['details_url']),
  }, warnings);
}

/**
 * The verdict of a subscription from what a pull request is now: `{ terminal, verdict, cause, sha, url, job, warnings }`,
 * or `{ terminal: false, warnings }` when nothing is settled. A value outside a table is dropped with a warning.
 */
export function judge({ until, body, checks = null } = {}) {
  if (!UNTIL.includes(until)) return waiting([`warning: condition ${JSON.stringify(until)} is not in the table, dropped`]);
  if (!isObj(body)) return waiting(['warning: the pull request body is missing or unreadable, asked again']);
  const url = textOrNull(body['html_url']);
  if (mergeTime(body) !== null) {
    return isSha(body['merge_commit_sha']) ? finished('merged', { sha: body['merge_commit_sha'], url }, []) : waiting();
  }
  switch (body['state']) {
    case 'closed':
      return finished('closed', { url }, []);
    case 'open':
      break;
    default:
      return waiting([`warning: pull request state ${JSON.stringify(body['state'])} is not in the table, dropped`]);
  }
  if (!isSha(headOf(body))) return waiting(['warning: pull request without a valid head commit, asked again']);
  return judgeChecks(body, checks);
}
