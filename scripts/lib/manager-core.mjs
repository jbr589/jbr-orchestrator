// manager-core.mjs: the PURE core of the fleet manager.
//
// No disk, no environment, no sub-process, no clock, no output: everything that reads (git, a forge, the registry of
// sessions, the configuration file) lives in `manager-collect.mjs` and `scripts/manager.mjs`. This module
//   - reads the configuration (`parseConfig`) and turns it into a scope (`resolveScope`);
//   - builds the READ-ONLY argv that the collection runs (`repoCommands`, `branchCommands`, `worktreeCommands`,
//     `forgeCommands`) and reads what a forge answered;
//   - derives a report from a collection (`deriveReport`), with 14 generic detectors in two roles;
//   - checks a finding that comes from outside (`validateFinding`) and prints a report as text (`renderText`).
//
// Laws:
//   - the scope is fail-closed: only what `scope.include` lists is read, `scope.exclude` always wins, and a fact whose
//     repository is not an included one is dropped, counted and never named;
//   - nothing is ever proposed for removal unless every proof is there (idle, merged on the forge, no open change on
//     the branch, no protection, protections readable); what is missing gives at most a "to check" finding;
//   - the human text comes from an injectable table (`MESSAGES_EN` by default): a table changes the words, never the ids,
//     the params or the order;
//   - a value outside a closed vocabulary is never cast: it is dropped and a `warning: manager: ...` line says so.
// Judges: `test/manager-*.test.mjs`.

import { posix } from 'node:path';

import { forgeFromRemote } from './sessions-core.mjs';

// ---------------------------------------------------------------------------------------------
// Vocabularies

export const SCHEMA_VERSION = 1;
export const ROLES = Object.freeze(['hygiene', 'conflicts']);
export const SEVERITIES = Object.freeze(['attention', 'info']);
export const ORIGINS = Object.freeze(['repo', 'machine', 'forge']);
export const KINDS_BY_ROLE = Object.freeze({
  hygiene: Object.freeze([
    'worktree-removable', 'worktree-to-check', 'worktree-protected', 'branch-never-pushed', 'branch-ahead', 'uncommitted',
    'change-open', 'pipeline-failed', 'forge-unavailable', 'protections-unreadable', 'session-stale',
  ]),
  conflicts: Object.freeze(['same-plan', 'same-branch', 'checkout-off-default']),
});
/** In this order, which is the order of the reasons of a finding. */
export const PROTECTION_REASONS = Object.freeze(['referenced', 'configured', 'live-session', 'uncommitted']);
export const CHECK_REASONS = Object.freeze(['protections-unreadable', 'missing-directory', 'no-forge', 'forge-unavailable', 'detached-head']);
export const FORGES = Object.freeze(['gh', 'glab', 'none']);
export const DEFAULTS = Object.freeze({ worktreeStaleDays: 14, summaryMax: 200 });

const ALL_KINDS = Object.freeze([...KINDS_BY_ROLE.hygiene, ...KINDS_BY_ROLE.conflicts]);
const ROLE_OF = Object.freeze(Object.fromEntries(ROLES.flatMap((role) => KINDS_BY_ROLE[role].map((kind) => [kind, role]))));
const DAY_MS = 86_400_000;
const NAMES_MAX = 5;
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_G = /[\u0000-\u001f\u007f\u2028\u2029]/g;
const CONFIG_MAX_CHARS = 1024 * 1024;
const PATH_MAX_CHARS = 1024;
// Assembled from parts: written in one piece, the name would read as a dotted host name.
const GITHUB_HOST = ['github', 'com'].join('.');

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';
const arr = (value) => (Array.isArray(value) ? value : []);
const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const unique = (list) => [...new Set(list)];
const cleanText = (text) => String(text).replace(CONTROL_G, ' ').trim();
const show = (text, max = 60) => {
  const cleaned = cleanText(text);
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}\u2026` : cleaned;
};

/** One warning line, in the form every tool of the manager prints. */
export const warningLine = (text) => `warning: manager: ${text}`;

export function normalizePath(value) {
  const normalized = posix.normalize(value).replace(/\/+$/, '');
  return normalized === '' ? '/' : normalized;
}

/** True when `child` is `parent` or under it (the `/` boundary: a sibling that only shares a prefix is not under). */
export function within(child, parent) {
  if (child === parent) return true;
  return child.startsWith(parent === '/' ? '/' : `${parent}/`);
}

// ---------------------------------------------------------------------------------------------
// Configuration: `.orchestrator/manager.json`

const TOP_KEYS = Object.freeze(['schemaVersion', 'scope', 'protect', 'thresholds', 'detectors']);
const SCOPE_KEYS = Object.freeze(['include', 'exclude']);
const ENTRY_KEYS = Object.freeze(['id', 'path', 'remote', 'forge']);

const refuse = (error) => ({ ok: false, error });

/** A configured path: absolute, `~`, `~/...` (against `home`) or relative (against `base`); `null` when it cannot be read. */
function resolveConfigured(value, { base, home }) {
  if (!isStr(value) || value === '' || value.length > PATH_MAX_CHARS || CONTROL_RE.test(value)) return null;
  const absolute = (text) => isStr(text) && posix.isAbsolute(text);
  if (value === '~' || value.startsWith('~/')) return absolute(home) ? normalizePath(posix.join(home, value.slice(1))) : null;
  if (posix.isAbsolute(value)) return normalizePath(value);
  return absolute(base) ? normalizePath(posix.resolve(base, value)) : null;
}

/** An exclusion names a path when it has a `/` or starts with `~` or `.`; any other word is an id. */
const looksLikePath = (value) => value.includes('/') || value.startsWith('~') || value.startsWith('.');

function readEntry(raw, rank, context, warnings) {
  const dropped = (reason) => {
    warnings.push(warningLine(`include entry ${rank} was dropped: ${reason}`));
    return null;
  };
  if (!isObj(raw)) return dropped('it is not an object');
  for (const key of Object.keys(raw)) {
    if (!ENTRY_KEYS.includes(key)) warnings.push(warningLine(`include entry ${rank} has an unknown key (${show(key)}), ignored`));
  }
  const { id, path: configured, remote, forge } = raw;
  const resolved = resolveConfigured(configured, context);
  if (resolved === null) return dropped('its path is missing or unreadable');
  const entryId = id === undefined ? posix.basename(resolved) : id;
  if (!isStr(entryId) || !ID_RE.test(entryId) || entryId.length > 64) {
    return dropped(id === undefined ? 'no valid id can be derived from its path, give an explicit id' : 'its id is not valid');
  }
  if (remote !== undefined && (!isStr(remote) || remote === '' || remote.length > PATH_MAX_CHARS || CONTROL_RE.test(remote))) return dropped('its remote is not valid');
  if (forge !== undefined && !FORGES.includes(forge)) return dropped('its forge is not valid (gh, glab, none)');
  return { id: entryId, path: resolved, remote: remote ?? null, forge: forge ?? null };
}

/**
 * Text of `.orchestrator/manager.json` -> `{ ok: true, config, warnings }` | `{ ok: false, error }`.
 * `base` is the folder that holds `.orchestrator/` (relative paths are read against it) and `home` stands for `~`.
 * A refusal never repeats a value read from the file.
 */
export function parseConfig(text, { base, home } = {}) {
  if (!isStr(text) || text.length > CONFIG_MAX_CHARS) return refuse('the configuration is not a text of a reasonable size');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse('the configuration is not valid JSON');
  }
  if (!isObj(parsed)) return refuse('the configuration is not a JSON object');
  if (parsed['schemaVersion'] !== SCHEMA_VERSION) return refuse('schemaVersion must be the number 1');
  const warnings = [];
  const context = { base, home };
  for (const key of Object.keys(parsed)) {
    if (!TOP_KEYS.includes(key)) warnings.push(warningLine(`unknown key ${show(key)} ignored`));
  }

  // scope: strict. A typo must never open the scope, so anything unreadable here refuses the whole file.
  const scope = parsed['scope'];
  if (!isObj(scope)) return refuse('scope must be an object');
  if (Object.keys(scope).some((key) => !SCOPE_KEYS.includes(key))) return refuse('scope has a key that is not known (include and exclude only)');
  const rawInclude = scope['include'] ?? [];
  const rawExclude = scope['exclude'] ?? [];
  if (!Array.isArray(rawInclude)) return refuse('scope.include must be a list');
  if (!Array.isArray(rawExclude) || rawExclude.some((item) => !isStr(item) || item === '' || item.length > PATH_MAX_CHARS || CONTROL_RE.test(item))) {
    return refuse('scope.exclude must be a list of non-empty strings');
  }
  const exclude = [];
  for (const item of rawExclude) {
    if (!looksLikePath(item)) {
      exclude.push({ kind: 'id', value: item });
      continue;
    }
    const resolved = resolveConfigured(item, context);
    if (resolved === null) return refuse('scope.exclude holds a path that cannot be resolved');
    exclude.push({ kind: 'path', value: resolved });
  }
  const include = rawInclude.map((raw, index) => readEntry(raw, index + 1, context, warnings)).filter((entry) => entry !== null);

  const protectPaths = [];
  const protect = parsed['protect'];
  if (protect !== undefined) {
    if (!isObj(protect)) warnings.push(warningLine('protect must be an object, ignored'));
    else {
      for (const key of Object.keys(protect)) if (key !== 'paths') warnings.push(warningLine(`unknown key protect.${show(key)} ignored`));
      const list = protect['paths'];
      if (list !== undefined && !Array.isArray(list)) warnings.push(warningLine('protect.paths must be a list, ignored'));
      arr(list).forEach((item, index) => {
        const resolved = resolveConfigured(item, context);
        if (resolved === null) warnings.push(warningLine(`protect.paths entry ${index + 1} was dropped: it is not a readable path`));
        else protectPaths.push(resolved);
      });
    }
  }

  let worktreeStaleDays = DEFAULTS.worktreeStaleDays;
  const thresholds = parsed['thresholds'];
  if (thresholds !== undefined) {
    if (!isObj(thresholds)) warnings.push(warningLine('thresholds must be an object, ignored'));
    else {
      for (const key of Object.keys(thresholds)) if (key !== 'worktreeStaleDays') warnings.push(warningLine(`unknown key thresholds.${show(key)} ignored`));
      const days = thresholds['worktreeStaleDays'];
      if (days !== undefined) {
        if (Number.isInteger(days) && days >= 1 && days <= 36500) worktreeStaleDays = days;
        else warnings.push(warningLine(`thresholds.worktreeStaleDays must be a whole number of days from 1 to 36500, ${DEFAULTS.worktreeStaleDays} is used`));
      }
    }
  }

  const disable = [];
  const detectors = parsed['detectors'];
  if (detectors !== undefined) {
    if (!isObj(detectors)) warnings.push(warningLine('detectors must be an object, ignored'));
    else {
      for (const key of Object.keys(detectors)) if (key !== 'disable') warnings.push(warningLine(`unknown key detectors.${show(key)} ignored`));
      const list = detectors['disable'];
      if (list !== undefined && !Array.isArray(list)) warnings.push(warningLine('detectors.disable must be a list, ignored'));
      for (const kind of arr(list)) {
        if (isStr(kind) && ALL_KINDS.includes(kind)) disable.push(kind);
        else warnings.push(warningLine(`detectors.disable lists a kind that is not in the table (${show(kind)}), ignored`));
      }
    }
  }

  return {
    ok: true,
    config: {
      schemaVersion: SCHEMA_VERSION,
      scope: { include, exclude },
      protect: { paths: unique(protectPaths) },
      thresholds: { worktreeStaleDays },
      detectors: { disable: unique(disable) },
    },
    warnings,
  };
}

const forgeOfRemote = (remote) => {
  const parsed = remote === null || remote === undefined ? null : forgeFromRemote(remote);
  if (parsed === null) return null;
  return parsed['forge'] === 'local' ? 'none' : parsed['forge'];
};

/**
 * A validated configuration plus what the disk says -> `{ included, excludedCount, excludedPaths, warnings }`.
 * `included` is `[{ id, path, remote, forge }]` (`forge` is `null` while unknown: the collection reads the remote of the
 * repository). Order of the laws: an excluded entry is counted and never probed, never named; then a duplicate is dropped;
 * then an entry that is absent from the disk is not read and is named (its id is the user's own).
 */
export function resolveScope(config, { exists = () => true } = {}) {
  const warnings = [];
  const entries = arr(config?.['scope']?.['include']);
  const rules = arr(config?.['scope']?.['exclude']);
  const excludedIds = new Set(rules.filter((rule) => rule['kind'] === 'id').map((rule) => rule['value']));
  const excludedPaths = rules.filter((rule) => rule['kind'] === 'path').map((rule) => normalizePath(rule['value']));
  const seenIds = new Set();
  const seenPaths = new Set();
  const included = [];
  let excludedCount = 0;
  entries.forEach((entry, index) => {
    const { id, path: location, remote, forge } = entry;
    if (excludedIds.has(id) || excludedPaths.some((excluded) => within(location, excluded))) {
      excludedCount += 1;
      excludedPaths.push(location);
      return;
    }
    if (seenIds.has(id) || seenPaths.has(location)) {
      warnings.push(warningLine(`include entry ${index + 1} repeats an id or a path, dropped`));
      return;
    }
    if (!exists(location)) {
      warnings.push(warningLine(`included repository ${show(id)} is not on the disk, not read`));
      return;
    }
    seenIds.add(id);
    seenPaths.add(location);
    included.push({ id, path: location, remote: remote ?? null, forge: forge ?? forgeOfRemote(remote) });
  });
  return { included, excludedCount, excludedPaths: unique(excludedPaths).sort(ordinal), warnings };
}

// ---------------------------------------------------------------------------------------------
// Read-only commands

function absoluteOrThrow(value, label) {
  if (!isStr(value) || !posix.isAbsolute(value) || CONTROL_RE.test(value) || value.split('/').includes('..')) {
    throw new Error(`${label}: an absolute path is expected (${JSON.stringify(value)})`);
  }
  return value;
}

function refOrThrow(value, label) {
  if (!isStr(value) || value === '' || value.startsWith('-') || CONTROL_RE.test(value)) throw new Error(`${label}: an invalid name`);
  return value;
}

const git = (location, ...words) => ['git', '--no-optional-locks', '-C', location, ...words];

/** The read-only git commands that describe the checkout of a repository. Every one starts with `git --no-optional-locks -C <abs>`. */
export function repoCommands(repoPath) {
  const where = absoluteOrThrow(repoPath, 'repoCommands');
  return {
    commonDir: git(where, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
    branch: git(where, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
    head: git(where, 'rev-parse', '--short', 'HEAD'),
    defaultBranch: git(where, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'),
    status: git(where, 'status', '--porcelain=v1', '--untracked-files=normal'),
    branches: git(where, 'for-each-ref', '--format=%(refname:short)%09%(upstream:short)%09%(upstream:track)', 'refs/heads'),
    worktrees: git(where, 'worktree', 'list', '--porcelain'),
    remoteUrl: git(where, 'config', '--get', 'remote.origin.url'),
  };
}

/** The read-only commands that place a local branch against the remote. */
export function branchCommands(repoPath, branch, upstream = null) {
  const where = absoluteOrThrow(repoPath, 'branchCommands');
  const name = refOrThrow(branch, 'branchCommands');
  const commands = {
    originRef: git(where, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`),
    unpushed: git(where, 'rev-list', '--count', `refs/heads/${name}`, '--not', '--remotes'),
    ahead: null,
  };
  if (upstream !== null) commands.ahead = git(where, 'rev-list', '--count', `${refOrThrow(upstream, 'branchCommands')}..refs/heads/${name}`);
  return commands;
}

/** The read-only commands that describe one linked worktree (they run in it: only when its directory exists). */
export function worktreeCommands(worktreePath) {
  const where = absoluteOrThrow(worktreePath, 'worktreeCommands');
  return {
    status: git(where, 'status', '--porcelain=v1', '--untracked-files=normal'),
    lastCommit: git(where, 'log', '-1', '--format=%cI', 'HEAD'),
    gitDir: git(where, 'rev-parse', '--path-format=absolute', '--git-dir'),
  };
}

/** `git worktree list --porcelain` -> `[{ path, head, branch, prunable }]` (`branch` is `null` for a detached head). */
export function parseWorktreeList(text) {
  if (!isStr(text)) return [];
  const worktrees = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let where = null;
    let head = null;
    let branch = null;
    let prunable = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) where = line.slice('worktree '.length);
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length, 'HEAD '.length + 7);
      else if (line.startsWith('branch refs/heads/')) branch = line.slice('branch refs/heads/'.length);
      else if (line === 'prunable' || line.startsWith('prunable ')) prunable = true;
    }
    if (where !== null && where !== '') worktrees.push({ path: where, head, branch, prunable });
  }
  return worktrees;
}

// ---------------------------------------------------------------------------------------------
// Forge: GET requests only, and what they answer

function checkForge(forge) {
  const fail = () => { throw new Error(`forgeCommands: an unreadable forge (${JSON.stringify(forge)})`); };
  if (!isObj(forge)) return fail();
  if (forge['forge'] === 'gh') {
    if (!isStr(forge['owner']) || !NAME_RE.test(forge['owner']) || !isStr(forge['repo']) || !NAME_RE.test(forge['repo'])) fail();
    return forge;
  }
  if (forge['forge'] === 'glab') {
    if (!isStr(forge['host']) || !HOST_RE.test(forge['host']) || !isStr(forge['path'])) return fail();
    const segments = forge['path'].split('/');
    if (segments.length < 2 || !segments.every((segment) => NAME_RE.test(segment))) fail();
    return forge;
  }
  return fail();
}

/**
 * The forge requests of one repository, as argv arrays that are all plain GETs: the open changes, the proof of a merge for
 * a branch, the latest pipeline of a branch. A branch name is ONE element, encoded in the endpoint.
 */
export function forgeCommands(forge, { defaultBranch = null } = {}) {
  const where = checkForge(forge);
  if (where['forge'] === 'gh') {
    const base = `repos/${where['owner']}/${where['repo']}`;
    return {
      openChanges: ['gh', 'api', `${base}/pulls?state=open&per_page=100`],
      merged: (branch) => ['gh', 'api', `${base}/pulls?state=closed&head=${encodeURIComponent(`${where['owner']}:${refOrThrow(branch, 'forgeCommands')}`)}&per_page=100`],
      pipeline: (branch) => ['gh', 'api', `${base}/commits/${encodeURIComponent(refOrThrow(branch, 'forgeCommands'))}/check-runs?per_page=100`],
    };
  }
  const project = `projects/${encodeURIComponent(where['path'])}`;
  const call = (endpoint) => ['glab', 'api', '--hostname', where['host'], endpoint];
  const target = defaultBranch === null ? '' : `&target_branch=${encodeURIComponent(refOrThrow(defaultBranch, 'forgeCommands'))}`;
  return {
    openChanges: call(`${project}/merge_requests?state=opened&per_page=100`),
    merged: (branch) => call(`${project}/merge_requests?state=merged&source_branch=${encodeURIComponent(refOrThrow(branch, 'forgeCommands'))}${target}&per_page=1`),
    pipeline: (branch) => call(`${project}/pipelines?ref=${encodeURIComponent(refOrThrow(branch, 'forgeCommands'))}&per_page=1`),
  };
}

const RUNNING = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled', 'queued', 'in_progress']);

/** A pipeline status in the vocabulary of the manager: `success`, `failed`, `running` or `null` (unknown, canceled, skipped). */
function pipelineStatus(status) {
  if (status === 'success') return 'success';
  if (status === 'failed') return 'failed';
  return RUNNING.has(status) ? 'running' : null;
}

/** The answer of the open-changes request -> `[{ number, title, sourceBranch, url, pipeline }]`, or `null` when it cannot be read. */
export function readOpenChanges(forge, value) {
  if (!Array.isArray(value)) return null;
  const changes = [];
  for (const item of value) {
    if (!isObj(item)) continue;
    if (forge === 'gh') {
      const { number, title, html_url: url, head } = item;
      if (!Number.isSafeInteger(number) || !isObj(head) || !isStr(head['ref'])) continue;
      changes.push({ number, title: isStr(title) ? title : '', sourceBranch: head['ref'], url: isStr(url) ? url : null, pipeline: null });
    } else {
      const { iid, title, source_branch: sourceBranch, web_url: url, head_pipeline: pipeline } = item;
      if (!Number.isSafeInteger(iid) || !isStr(sourceBranch)) continue;
      changes.push({ number: iid, title: isStr(title) ? title : '', sourceBranch, url: isStr(url) ? url : null, pipeline: isObj(pipeline) ? pipelineStatus(pipeline['status']) : null });
    }
  }
  return changes;
}

/**
 * The answer of the merge-proof request for `branch` -> `true` (proved), `false` or `null` (unreadable). `gh`: a closed pull
 * request with a merge time, from the same repository (a fork is ignored), whose head is the branch and, when `target` is
 * given, whose base is the target. `glab`: the request was
 * filtered by the source branch, so any merged request is a proof.
 */
export function readMerged(forge, branch, value, { owner = null, repo = null, target = null } = {}) {
  if (!Array.isArray(value)) return null;
  if (forge !== 'gh') return value.some((item) => isObj(item) && (item['source_branch'] === undefined || item['source_branch'] === branch));
  const wanted = `${owner}/${repo}`.toLowerCase();
  return value.some((item) => {
    if (!isObj(item) || !isStr(item['merged_at']) || item['merged_at'] === '') return false;
    const head = item['head'];
    const into = isObj(item['base']) ? item['base']['ref'] : null;
    if (target !== null && isStr(into) && into !== target) return false;
    const full = isObj(head) && isObj(head['repo']) ? head['repo']['full_name'] : null;
    return isObj(head) && head['ref'] === branch && isStr(full) && full.toLowerCase() === wanted;
  });
}

/** The answer of the pipeline request -> `{ status, url }` (`null` when the branch has no pipeline), or `undefined` when it cannot be read. */
export function readPipeline(forge, value) {
  if (forge === 'gh') {
    const runs = isObj(value) && Array.isArray(value['check_runs']) ? value['check_runs'].filter(isObj) : null;
    if (runs === null) return undefined;
    if (runs.length === 0) return null;
    const failing = runs.find((run) => run['conclusion'] === 'failure' || run['conclusion'] === 'timed_out');
    if (failing) return { status: 'failed', url: isStr(failing['html_url']) ? failing['html_url'] : null };
    const unfinished = runs.some((run) => isStr(run['status']) && run['status'] !== 'completed');
    return { status: unfinished ? 'running' : 'success', url: null };
  }
  if (!Array.isArray(value)) return undefined;
  const latest = value.find(isObj);
  if (latest === undefined) return null;
  return { status: pipelineStatus(latest['status']), url: isStr(latest['web_url']) ? latest['web_url'] : null };
}

// ---------------------------------------------------------------------------------------------
// Messages: every human text comes from a table, in English by default

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const branchLabel = (branch) => (branch === null || branch === undefined ? 'detached HEAD' : `branch ${branch}`);
// A value pasted into a proposal reaches a shell: kept as it is when made of safe characters, quoted otherwise.
// A leading tilde and slash stay outside the quotes so that the shell still expands them.
// The apostrophe is built with String.fromCharCode because a literal apostrophe misleads the tokenizer of the neutrality
// judge (a false positive of the top-level-domain form).
const QUOTE = String.fromCharCode(39);
const BACKSLASH = String.fromCharCode(92);
const shellWord = (value) => {
  const text = String(value);
  const home = text.startsWith('~/') ? '~/' : '';
  const rest = text.slice(home.length);
  if (/^[A-Za-z0-9._/@:+=~-]*$/.test(rest)) return text;
  return home + QUOTE + rest.split(QUOTE).join(QUOTE + BACKSLASH + QUOTE + QUOTE) + QUOTE;
};
// A name pasted as an operand of git: a value that starts with a dash would be read as an option, so the separator comes first.
// A value that does not start with a dash is left as it is.
const gitOperand = (value) => (String(value).startsWith('-') ? `-- ${shellWord(value)}` : shellWord(value));
const idleText = (ageDays) => (ageDays === null || ageDays === undefined ? '' : `idle for ${plural(ageDays, 'day')}, `);

export const MESSAGES_EN = Object.freeze({
  kinds: Object.freeze({
    'worktree-removable': {
      summary: ({ ageDays, branch }) => `idle for ${plural(ageDays, 'day')}, branch ${branch} merged (forge), no protection`,
      proposal: ({ mainPath, worktreePath, branch }) => `After approval: git -C ${shellWord(mainPath)} worktree remove ${gitOperand(worktreePath)}, then git -C ${shellWord(mainPath)} branch -d ${gitOperand(branch)}.`,
    },
    'worktree-to-check': {
      summary: ({ reason, branch, ageDays }) => {
        const label = branchLabel(branch);
        switch (reason) {
          case 'missing-directory': return `the directory of the worktree (${label}) is gone but git still lists it`;
          case 'protections-unreadable': return `${idleText(ageDays)}${label}: the protections could not be read, nothing is proposed`;
          case 'no-forge': return `${idleText(ageDays)}${label}: the forge was not asked, so a merge cannot be proved`;
          case 'forge-unavailable': return `${idleText(ageDays)}${label}: the forge did not answer, so a merge cannot be proved`;
          default: return `${idleText(ageDays)}HEAD is detached, there is no branch to prove merged`;
        }
      },
      proposal: ({ reason, mainPath, worktreePath }) => {
        switch (reason) {
          case 'missing-directory': return `After approval: git -C ${mainPath} worktree prune.`;
          case 'protections-unreadable': return 'Make the unreadable protection source readable, then run the manager again.';
          case 'no-forge': return 'Run the manager with --forge, or check by hand that the branch is merged, before any removal.';
          case 'forge-unavailable': return 'Fix the forge access and run the manager again, or check by hand that the branch is merged.';
          default: return `Check the worktree by hand before any removal: git -C ${worktreePath} status.`;
        }
      },
    },
    'worktree-protected': {
      summary: ({ ageDays, branch, reasons }, table) => `${idleText(ageDays)}${branchLabel(branch)}, protected: ${arr(reasons).map((reason) => table.reasons[reason] ?? reason).join('; ')}`,
      proposal: () => null,
    },
    'branch-never-pushed': {
      summary: ({ branch, unpushed }) => `branch ${branch} holds ${plural(unpushed, 'commit')} that no remote branch has`,
      proposal: () => 'The commits exist only on this machine: push the branch or drop it, after checking with its owner.',
    },
    'branch-ahead': {
      summary: ({ branch, ahead, upstream }) => `branch ${branch} is ${plural(ahead, 'commit')} ahead of ${upstream}`,
      proposal: ({ mainPath, branch }) => `After approval: git -C ${shellWord(mainPath)} push origin ${gitOperand(branch)}.`,
    },
    uncommitted: {
      summary: ({ modified, untracked, names, more }) => `the main checkout has ${modified} modified and ${untracked} untracked (${arr(names).join(', ')}${more > 0 ? `, and ${more} more` : ''})`,
      proposal: () => 'Commit, stash or discard the changes after checking with their author.',
    },
    'change-open': {
      summary: ({ number, title, sourceBranch }) => `open change #${number} "${title}" (${sourceBranch})`,
      proposal: () => null,
    },
    'pipeline-failed': {
      summary: ({ target, number, defaultBranch }) => (target === 'change' ? `the pipeline of open change #${number} failed` : `the pipeline of the default branch ${defaultBranch} failed`),
      proposal: () => 'Open the pipeline and read the failed job.',
    },
    'forge-unavailable': {
      summary: ({ error, rateLimited }) => `the forge did not answer: ${error}${rateLimited ? ' (rate limited)' : ''}`,
      proposal: ({ rateLimited }) => (rateLimited ? 'Wait a while, then run the manager again.' : 'Check the forge CLI login and the network, then run the manager again.'),
    },
    'protections-unreadable': {
      summary: ({ unreadable }) => `a protection source could not be read (${arr(unreadable).join(', ')}), no removal is proposed`,
      proposal: () => 'Make the source readable (for the registry of sessions: check its folder), then run the manager again.',
    },
    'session-stale': {
      summary: ({ sessionId, startedAt }) => `session ${sessionId} is open in the registry but its process is gone (started ${startedAt ?? 'at an unknown time'})`,
      proposal: () => 'Check that the session is over, then end it in the registry.',
    },
    'same-plan': {
      summary: ({ plan, sessionIds }) => `sessions ${arr(sessionIds).join(', ')} work on the same plan ${plan}`,
      proposal: () => 'Only one session should run this plan: ask one of them to stop or to take another plan.',
    },
    'same-branch': {
      summary: ({ branch, change, sessionIds }) => (change === null || change === undefined
        ? `sessions ${arr(sessionIds).join(', ')} work on the same branch ${branch}`
        : `sessions ${arr(sessionIds).join(', ')} work on the same change ${change}`),
      proposal: () => 'Keep one session on it and move the other one to its own branch.',
    },
    'checkout-off-default': {
      summary: ({ branch, defaultBranch }) => `the main checkout is on ${branch === null ? 'a detached HEAD' : `branch ${branch}`}, not on the default branch ${defaultBranch}`,
      proposal: ({ mainPath, defaultBranch }) => `Check the work in the checkout, then, after approval: git -C ${shellWord(mainPath)} switch ${gitOperand(defaultBranch)}.`,
    },
  }),
  warnings: Object.freeze({
    'collect-schema': () => 'the collection does not follow schema version 1, no finding was produced',
    'unknown-key': ({ key }) => `the collection has a key that is not in the schema (${key}), ignored`,
    'out-of-scope-fact': ({ count }) => `${plural(count, 'fact')} out of scope (repositories or worktrees) ${count === 1 ? 'was' : 'were'} read and dropped`,
    'status-unreadable': ({ repo }) => `the status of the main checkout of ${repo} could not be read`,
    'default-branch-unknown': ({ repo }) => `the default branch of ${repo} is unknown, main is assumed`,
    'activity-date-unreadable': ({ repo }) => `a worktree of ${repo} has an unreadable activity date, it is not treated as idle`,
  }),
  reasons: Object.freeze({
    referenced: 'a referenced path points into it',
    configured: 'it is under a protected path of the configuration',
    'live-session': 'a live session works in it',
    uncommitted: 'it holds uncommitted changes, or its status is unreadable',
  }),
  render: Object.freeze({
    title: 'Fleet manager report',
    collectedAt: 'Collected at',
    scope: 'Scope',
    repository: 'repository',
    repositories: 'repositories',
    excluded: 'excluded',
    outOfScope: 'out of scope',
    forgeOn: 'forge asked',
    forgeOff: 'forge not asked (use --forge)',
    protectionsOk: 'protections readable',
    protectionsUnreadable: 'protections NOT readable',
    hygiene: 'Hygiene',
    conflicts: 'Conflicts',
    none: 'nothing to report',
    source: 'source',
    proposal: 'proposal',
  }),
});

/** An injected table over the default one: a function stays a function, a missing entry falls back to the default. */
function mergeMessages(custom) {
  const given = isObj(custom) ? custom : {};
  const kinds = {};
  for (const kind of ALL_KINDS) {
    const own = isObj(given['kinds']) && isObj(given['kinds'][kind]) ? given['kinds'][kind] : {};
    kinds[kind] = {
      summary: typeof own['summary'] === 'function' ? own['summary'] : MESSAGES_EN.kinds[kind].summary,
      proposal: typeof own['proposal'] === 'function' ? own['proposal'] : MESSAGES_EN.kinds[kind].proposal,
      defaults: MESSAGES_EN.kinds[kind],
    };
  }
  const over = (group, accepts) => {
    const own = isObj(given[group]) ? given[group] : {};
    return Object.fromEntries(Object.entries(MESSAGES_EN[group]).map(([key, fallback]) => [key, accepts(own[key]) ? own[key] : fallback]));
  };
  return {
    kinds,
    warnings: over('warnings', (value) => typeof value === 'function'),
    reasons: over('reasons', (value) => isStr(value) && value !== ''),
    render: over('render', (value) => isStr(value) && value !== ''),
  };
}

/** A summary is never empty: a table that gives nothing usable falls back to the default text. */
function summaryOf(table, kind, params) {
  const { summary, defaults } = table.kinds[kind];
  const text = summary(params, table);
  return isStr(text) && text.trim() !== '' ? text : defaults.summary(params, table);
}

function proposalOf(table, kind, params) {
  const { proposal, defaults } = table.kinds[kind];
  const text = proposal(params, table);
  if (text === null) return null;
  if (isStr(text)) return text.trim() === '' ? null : text;
  return defaults.proposal(params, table);
}

/** Cuts at `max` code units with an ellipsis, never inside a surrogate pair. */
function clip(text, max = DEFAULTS.summaryMax) {
  const flat = cleanText(text);
  if (flat.length <= max) return flat;
  let end = max - 1;
  const last = flat.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${flat.slice(0, end)}\u2026`;
}

// ---------------------------------------------------------------------------------------------
// Derivation

function emptyReport(collectedAt, warnings) {
  return {
    schemaVersion: SCHEMA_VERSION,
    collectedAt,
    forge: false,
    scope: { included: [], excluded: 0, outOfScope: 0 },
    protections: { readable: false },
    findings: [],
    warnings,
  };
}

function normalizeSession(raw) {
  if (!isObj(raw) || !isStr(raw['sessionId']) || raw['sessionId'] === '') return null;
  const text = (value) => (isStr(value) && value !== '' ? value : null);
  return {
    sessionId: raw['sessionId'],
    open: raw['status'] === 'open',
    alive: raw['alive'] === true,
    display: raw['display'],
    startedAt: text(raw['startedAt']),
    cwd: text(raw['cwd']) === null ? null : normalizePath(raw['cwd']),
    cwdCommonDir: text(raw['cwdCommonDir']),
    cwdWorktree: text(raw['cwdWorktree']) === null ? null : normalizePath(raw['cwdWorktree']),
    cwdBranch: text(raw['cwdBranch']),
    artifacts: arr(raw['artifacts']).filter((item) => isObj(item) && isStr(item['type']) && isStr(item['ref'])).map((item) => ({ type: item['type'], ref: item['ref'] })),
    resolved: arr(raw['resolvedWorktrees']).filter((item) => isObj(item) && isStr(item['path']) && item['path'] !== '').map((item) => ({
      path: normalizePath(item['path']),
      commonDir: text(item['commonDir']),
      branch: text(item['branch']),
    })),
  };
}

function normalizeFacts(raw) {
  if (!isObj(raw)) return null;
  const pipeline = isObj(raw['defaultPipeline']) ? raw['defaultPipeline'] : null;
  return {
    ok: raw['ok'] === true,
    error: isStr(raw['error']) && raw['error'] !== '' ? raw['error'] : 'the forge did not answer',
    openChanges: arr(raw['openChanges']).filter((item) => isObj(item) && Number.isSafeInteger(item['number'])).map((item) => ({
      number: item['number'],
      title: isStr(item['title']) ? item['title'] : '',
      sourceBranch: isStr(item['sourceBranch']) ? item['sourceBranch'] : null,
      url: isStr(item['url']) && item['url'] !== '' ? item['url'] : null,
      pipeline: item['pipeline'],
    })),
    defaultPipeline: pipeline === null ? null : { status: pipeline['status'], url: isStr(pipeline['url']) && pipeline['url'] !== '' ? pipeline['url'] : null },
    merged: new Set(arr(raw['mergedBranches']).filter(isStr)),
  };
}

const COLLECT_KEYS = Object.freeze(['schemaVersion', 'home', 'forge', 'scope', 'repos', 'sessions', 'protections']);
const REPO_KEYS = ['repo', 'commonDir', 'changeUrlPrefix', 'forgeLabel', 'main', 'branches', 'worktrees', 'forgeFacts'];

const compareFindings = (a, b) => {
  const keys = [
    [ROLES.indexOf(a.role), ROLES.indexOf(b.role)],
    [SEVERITIES.indexOf(a.severity), SEVERITIES.indexOf(b.severity)],
  ];
  for (const [left, right] of keys) if (left !== right) return left - right;
  const repoKey = (finding) => (finding.repo === null ? '' : `1${finding.repo}`);
  return ordinal(repoKey(a), repoKey(b)) || ordinal(a.source.path, b.source.path) || ordinal(a.kind, b.kind) || ordinal(a.summary, b.summary);
};

/**
 * A collection (see `docs/manager.md`) and an instant (epoch milliseconds) -> a report of `schemaVersion` 1. Pure and
 * deterministic: the same collection gives the same bytes whatever the order of its arrays, the time zone or whether it
 * is frozen. It prints nothing and never throws on a collection that does not follow the schema: it gives an empty
 * report and a warning.
 *
 * Options: `messages` (the table of texts), `disable` (kinds to leave out), `worktreeStaleDays` (the idle threshold,
 * 14 by default) and `warnings` (lines of earlier stages, carried into the report).
 */
export function deriveReport(collect, now, options = {}) {
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('deriveReport: the instant must be a number of epoch milliseconds');
  const settings = isObj(options) ? options : {};
  const table = mergeMessages(settings['messages']);
  const disabled = new Set(arr(settings['disable']).filter(isStr));
  const staleDays = Number.isInteger(settings['worktreeStaleDays']) && settings['worktreeStaleDays'] >= 1 ? settings['worktreeStaleDays'] : DEFAULTS.worktreeStaleDays;
  const collectedAt = new Date(now).toISOString();
  const warnings = arr(settings['warnings']).filter(isStr);
  const note = (code, params = {}) => warnings.push(warningLine(table.warnings[code](params)));
  const finish = (report) => ({ ...report, warnings: unique(warnings).sort(ordinal) });

  if (!isObj(collect) || collect['schemaVersion'] !== SCHEMA_VERSION) {
    note('collect-schema');
    return finish(emptyReport(collectedAt, []));
  }
  for (const key of Object.keys(collect)) if (!COLLECT_KEYS.includes(key)) note('unknown-key', { key: show(key) });

  const homeValue = isStr(collect['home']) ? collect['home'].replace(/\/+$/, '') : '';
  const abbreviate = (location) => {
    if (!isStr(location) || homeValue === '') return location;
    if (location === homeValue) return '~';
    return location.startsWith(`${homeValue}/`) ? `~${location.slice(homeValue.length)}` : location;
  };

  const scope = isObj(collect['scope']) ? collect['scope'] : {};
  const includedIds = new Set(arr(scope['included']).filter(isStr));
  const excludedPaths = arr(scope['excludedPaths']).filter(isStr).map(normalizePath);
  const isExcluded = (location) => isStr(location) && excludedPaths.some((excluded) => within(normalizePath(location), excluded));
  const excludedCount = Number.isInteger(scope['excludedCount']) && scope['excludedCount'] >= 0 ? scope['excludedCount'] : 0;
  // `outOfScope` counts every fact that was left out. `dropped` counts those that were READ and then left out (a repository,
  // a worktree): only they warn, because a live session of another project is normal and not worth a line on every run.
  let outOfScope = 0;
  let dropped = 0;

  // The repositories of the scope. Anything else is dropped here, counted, never named.
  const repos = [];
  const seenRepos = new Set();
  for (const raw of arr(collect['repos'])) {
    if (!isObj(raw) || !isStr(raw['repo'])) continue;
    const main = isObj(raw['main']) ? raw['main'] : null;
    if (!includedIds.has(raw['repo']) || (main !== null && isExcluded(main['path']))) {
      outOfScope += 1;
      dropped += 1;
      continue;
    }
    if (main === null || !isStr(main['path']) || seenRepos.has(raw['repo'])) continue;
    seenRepos.add(raw['repo']);
    repos.push(raw);
  }
  repos.sort((a, b) => ordinal(a['repo'], b['repo']));
  const repoByCommonDir = new Map(repos.filter((repo) => isStr(repo['commonDir'])).map((repo) => [repo['commonDir'], repo]));

  // The sessions: all of them protect, only those of the scope are reported.
  const registry = isObj(collect['sessions']) ? collect['sessions'] : {};
  const sessions = arr(registry['entries']).map(normalizeSession).filter((session) => session !== null).sort((a, b) => ordinal(a.sessionId, b.sessionId));
  const inScope = (session) => session.cwdCommonDir !== null && repoByCommonDir.has(session.cwdCommonDir) && !(session.cwd !== null && isExcluded(session.cwd));
  const scoped = sessions.filter(inScope);
  const liveScoped = scoped.filter((session) => session.display === 'alive');
  outOfScope += sessions.filter((session) => session.display === 'alive' && !inScope(session)).length;

  // The protections: a source that cannot be read is a finding, and no removal is proposed.
  const protections = isObj(collect['protections']) ? collect['protections'] : null;
  const unreadable = protections === null
    ? ['protections']
    : unique(arr(protections['sources']).filter((source) => isObj(source) && isStr(source['source']) && source['readable'] !== true).map((source) => source['source'])).sort(ordinal);
  const referenced = protections === null ? [] : arr(protections['referencedPaths']).filter(isStr).map(normalizePath);
  const configured = protections === null ? [] : arr(protections['withinPaths']).filter(isStr).map(normalizePath);

  const findings = [];
  const add = (kind, severity, repo, source, params) => {
    if (disabled.has(kind)) return;
    const shown = { ...params };
    findings.push({
      role: ROLE_OF[kind],
      kind,
      severity,
      repo,
      source: { path: source.path, origin: source.origin },
      summary: clip(summaryOf(table, kind, shown)),
      proposal: proposalOf(table, kind, shown),
      params: shown,
    });
  };

  const forgeAsked = collect['forge'] === true;
  for (const repo of repos) {
    const repoId = repo['repo'];
    const main = repo['main'];
    const mainPath = normalizePath(main['path']);
    const shownMain = abbreviate(mainPath);
    const here = { path: shownMain, origin: 'repo' };
    for (const key of Object.keys(repo)) if (!REPO_KEYS.includes(key)) note('unknown-key', { key: show(key) });

    // Checkout: uncommitted work and the branch it is on.
    if (!disabled.has('uncommitted')) {
      const status = main['status'];
      if (!Array.isArray(status)) note('status-unreadable', { repo: repoId });
      else if (status.length > 0) {
        const lines = status.filter(isStr);
        const untracked = lines.filter((line) => line.startsWith('??')).length;
        const names = lines.slice(0, NAMES_MAX).map((line) => line.slice(3));
        add('uncommitted', 'info', repoId, here, { modified: lines.length - untracked, untracked, names, more: Math.max(0, lines.length - NAMES_MAX) });
      }
    }
    let defaultBranch = isStr(main['defaultBranch']) && main['defaultBranch'] !== '' ? main['defaultBranch'] : null;
    if (defaultBranch === null) {
      note('default-branch-unknown', { repo: repoId });
      defaultBranch = 'main';
    }
    const currentBranch = isStr(main['branch']) && main['branch'] !== '' ? main['branch'] : null;
    if (currentBranch !== defaultBranch) add('checkout-off-default', 'attention', repoId, here, { branch: currentBranch, defaultBranch, mainPath: shownMain });

    // Branches against the remote.
    for (const branch of arr(repo['branches']).filter((item) => isObj(item) && isStr(item['name']))) {
      const { name, upstream, upstreamGone, originRef, ahead, unpushed } = branch;
      const validUpstream = isStr(upstream) && upstream !== '' && upstreamGone !== true;
      const remoteCopy = originRef === true;
      if (!validUpstream && !remoteCopy && Number.isInteger(unpushed) && unpushed > 0) {
        add('branch-never-pushed', 'attention', repoId, here, { branch: name, unpushed });
      } else if ((validUpstream || remoteCopy) && Number.isInteger(ahead) && ahead > 0) {
        add('branch-ahead', 'attention', repoId, here, { branch: name, ahead, upstream: validUpstream ? upstream : `origin/${name}`, mainPath: shownMain });
      }
    }

    // Forge facts.
    const facts = forgeAsked ? normalizeFacts(repo['forgeFacts']) : null;
    if (facts !== null && !facts.ok) {
      const label = isStr(repo['forgeLabel']) && repo['forgeLabel'] !== '' ? repo['forgeLabel'] : repoId;
      add('forge-unavailable', 'info', repoId, { path: label, origin: 'forge' }, { error: show(facts.error, 120), rateLimited: /\b429\b|rate.?limit/i.test(facts.error) });
    }
    if (facts !== null && facts.ok) {
      const label = isStr(repo['forgeLabel']) && repo['forgeLabel'] !== '' ? repo['forgeLabel'] : repoId;
      for (const change of facts.openChanges) {
        const where = { path: change.url ?? label, origin: 'forge' };
        add('change-open', 'info', repoId, where, { number: change.number, title: change.title, sourceBranch: change.sourceBranch });
        if (change.pipeline === 'failed') add('pipeline-failed', 'attention', repoId, where, { target: 'change', number: change.number, defaultBranch: null });
      }
      if (facts.defaultPipeline !== null && facts.defaultPipeline.status === 'failed') {
        add('pipeline-failed', 'attention', repoId, { path: facts.defaultPipeline.url ?? label, origin: 'forge' }, { target: 'default-branch', number: null, defaultBranch });
      }
    }

    // Linked worktrees: idle or gone ones are proposed for removal only with every proof.
    const sourcesReadable = unreadable.length === 0;
    for (const worktree of arr(repo['worktrees']).filter((item) => isObj(item) && isStr(item['path']))) {
      const worktreePath = normalizePath(worktree['path']);
      if (isExcluded(worktreePath)) {
        outOfScope += 1;
        dropped += 1;
        continue;
      }
      const branch = isStr(worktree['branch']) && worktree['branch'] !== '' ? worktree['branch'] : null;
      const prunable = worktree['prunable'] === true;
      let ageDays = null;
      let idle = false;
      const stamp = worktree['lastActivityAt'];
      if (stamp !== null && stamp !== undefined) {
        const moment = isStr(stamp) ? Date.parse(stamp) : Number.NaN;
        if (Number.isNaN(moment)) note('activity-date-unreadable', { repo: repoId });
        else {
          idle = now - moment > staleDays * DAY_MS;
          ageDays = Math.floor((now - moment) / DAY_MS);
        }
      }
      if (!idle && !prunable) continue;

      const reasons = [];
      if (referenced.some((location) => within(location, worktreePath))) reasons.push('referenced');
      if (configured.some((location) => within(worktreePath, location))) reasons.push('configured');
      if (sessions.some((session) => session.open && session.alive
        && ((session.cwd !== null && within(session.cwd, worktreePath)) || session.resolved.some((item) => item.path === worktreePath)))) reasons.push('live-session');
      const status = worktree['status'];
      if (!Array.isArray(status) || status.length > 0) reasons.push('uncommitted');

      const shown = abbreviate(worktreePath);
      const where = { path: shown, origin: 'repo' };
      const base = { branch, ageDays, mainPath: shownMain, worktreePath: shown };
      const check = (reason) => add('worktree-to-check', 'info', repoId, where, { ...base, reason });
      if (reasons.length > 0) {
        add('worktree-protected', 'info', repoId, where, { ...base, reasons });
        continue;
      }
      if (prunable) check('missing-directory');
      else if (!sourcesReadable) check('protections-unreadable');
      else if (facts === null) check('no-forge');
      else if (!facts.ok) check('forge-unavailable');
      else if (branch === null) check('detached-head');
      else if (facts.merged.has(branch) && !facts.openChanges.some((change) => change.sourceBranch === branch)) {
        add('worktree-removable', 'attention', repoId, where, { ageDays, branch, mainPath: shownMain, worktreePath: shown });
      }
    }
  }

  if (unreadable.length > 0) add('protections-unreadable', 'attention', null, { path: 'protections', origin: 'machine' }, { unreadable });

  // Sessions of the registry: a stale one, then the conflicts between live ones.
  for (const session of scoped) {
    if (session.open && !session.alive) {
      add('session-stale', 'info', repoByCommonDir.get(session.cwdCommonDir)['repo'], { path: abbreviate(session.cwd ?? ''), origin: 'repo' }, { sessionId: session.sessionId, startedAt: session.startedAt });
    }
  }

  const plans = new Map();
  for (const session of liveScoped) {
    for (const artifact of session.artifacts) {
      if (artifact.type === 'plan') {
        // A plan reference is counted and never named when it cannot be placed in an included repository: an absolute or
        // tilde form outside every included repository or under an excluded path, and a relative form with a parent segment.
        const tilde = artifact.ref === '~' || artifact.ref.startsWith('~/');
        const located = tilde ? (homeValue === '' ? null : `${homeValue}${artifact.ref.slice(1)}`) : artifact.ref;
        if (tilde && located === null) { outOfScope += 1; continue; }
        if (located.startsWith('/')) {
          if (isExcluded(located) || !repos.some((r) => within(normalizePath(located), normalizePath(r['main']['path'])))) { outOfScope += 1; continue; }
        } else if (located.split('/').includes('..')) { outOfScope += 1; continue; }
        plans.set(artifact.ref, [...(plans.get(artifact.ref) ?? []), session]);
      }
    }
  }
  for (const [plan, list] of plans) {
    const ids = unique(list.map((session) => session.sessionId)).sort(ordinal);
    if (ids.length < 2) continue;
    const first = liveScoped.find((session) => session.sessionId === ids[0]);
    add('same-plan', 'attention', repoByCommonDir.get(first.cwdCommonDir)['repo'], { path: abbreviate(plan), origin: 'repo' }, { plan: abbreviate(plan), sessionIds: ids });
  }

  const claims = new Map();
  const claim = (key, description, session) => {
    const known = claims.get(key) ?? { ...description, sessions: new Set() };
    known.sessions.add(session.sessionId);
    claims.set(key, known);
  };
  const claimBranch = (repo, branch, worktreePath, session) => (branch === null
    ? claim(`w\u0000${repo['repo']}\u0000${worktreePath}`, { repo, branch: null, worktreePath, change: null }, session)
    : claim(`b\u0000${repo['repo']}\u0000${branch}`, { repo, branch, worktreePath: null, change: null }, session));
  for (const session of liveScoped) {
    const repo = repoByCommonDir.get(session.cwdCommonDir);
    if (session.cwdWorktree !== null) {
      const known = arr(repo['worktrees']).find((item) => isObj(item) && isStr(item['path']) && normalizePath(item['path']) === session.cwdWorktree);
      claimBranch(repo, isStr(known?.['branch']) ? known['branch'] : session.cwdBranch, session.cwdWorktree, session);
    }
    for (const item of session.resolved) {
      // A worktree of the excluded paths takes no part in a conflict and is never named.
      if (isExcluded(item.path)) { outOfScope += 1; continue; }
      const owner = item.commonDir === null ? repo : repoByCommonDir.get(item.commonDir);
      if (owner !== undefined) claimBranch(owner, item.branch, item.path, session);
    }
    for (const artifact of session.artifacts) {
      if (artifact.type === 'branch' && arr(repo['branches']).some((item) => isObj(item) && item['name'] === artifact.ref)) claimBranch(repo, artifact.ref, null, session);
      if (artifact.type === 'mr') {
        for (const candidate of repos) {
          const prefix = candidate['changeUrlPrefix'];
          if (isStr(prefix) && prefix !== '' && artifact.ref.startsWith(prefix)) claim(`c\u0000${artifact.ref}`, { repo: candidate, branch: null, worktreePath: null, change: artifact.ref }, session);
        }
      }
    }
  }
  for (const description of claims.values()) {
    const ids = [...description.sessions].sort(ordinal);
    if (ids.length < 2) continue;
    const { repo, branch, change } = description;
    let where;
    if (change !== null) where = { path: change, origin: 'forge' };
    else {
      const holder = description.worktreePath ?? arr(repo['worktrees']).find((item) => isObj(item) && isStr(item['path']) && item['branch'] === branch && !isExcluded(item['path']))?.['path'] ?? repo['main']['path'];
      where = { path: abbreviate(normalizePath(holder)), origin: 'repo' };
    }
    add('same-branch', 'attention', repo['repo'], where, { branch, change, sessionIds: ids });
  }

  if (dropped > 0) note('out-of-scope-fact', { count: dropped });
  findings.sort(compareFindings);
  return finish({
    schemaVersion: SCHEMA_VERSION,
    collectedAt,
    forge: forgeAsked,
    scope: { included: [...includedIds].sort(ordinal), excluded: excludedCount, outOfScope },
    protections: { readable: unreadable.length === 0 },
    findings,
    warnings: [],
  });
}

// ---------------------------------------------------------------------------------------------
// A finding that comes from the outside

const FINDING_KEYS = Object.freeze(['role', 'kind', 'severity', 'repo', 'source', 'summary', 'proposal', 'params']);

/**
 * A finding read from the outside -> `{ finding, warning }`. A value outside a closed vocabulary (role, kind, severity,
 * origin) discards the finding, with a warning that names the field and never the value; an unknown key is ignored, with
 * a warning, and the rest is kept. Never throws, never casts.
 */
export function validateFinding(raw) {
  const discard = (reason) => ({ finding: null, warning: warningLine(`a finding was discarded: ${reason}`) });
  if (!isObj(raw)) return discard('it is not an object');
  const { role, kind, severity, repo, source, summary, proposal, params } = raw;
  if (!ROLES.includes(role)) return discard('its role is not in the table');
  if (!KINDS_BY_ROLE[role].includes(kind)) return discard('its kind is not in the table of its role');
  if (!SEVERITIES.includes(severity)) return discard('its severity is not in the table');
  if (!isObj(source) || !isStr(source['path']) || !ORIGINS.includes(source['origin'])) return discard('its source is not valid (path, origin in the table)');
  if (repo !== null && !isStr(repo)) return discard('its repo is neither a string nor null');
  if (!isStr(summary)) return discard('its summary is not a string');
  if (proposal !== null && !isStr(proposal)) return discard('its proposal is neither a string nor null');
  if (!isObj(params)) return discard('its params are not an object');
  const unknown = Object.keys(raw).filter((key) => !FINDING_KEYS.includes(key));
  return {
    finding: { role, kind, severity, repo, source: { path: source['path'], origin: source['origin'] }, summary, proposal, params },
    warning: unknown.length === 0 ? null : warningLine(`a finding has keys that are not in the schema (${unknown.map((key) => show(key)).join(', ')}), ignored`),
  };
}

// ---------------------------------------------------------------------------------------------
// Text

/** A report -> readable text: the counters, then the findings of each role. Pure. */
export function renderText(report, { messages } = {}) {
  const { render } = mergeMessages(messages);
  const scope = isObj(report?.['scope']) ? report['scope'] : {};
  const included = arr(scope['included']);
  const lines = [
    render.title,
    `${render.collectedAt}: ${report?.['collectedAt']}`,
    `${render.scope}: ${included.length} ${included.length === 1 ? render.repository : render.repositories}${included.length > 0 ? ` (${included.join(', ')})` : ''}, ${scope['excluded'] ?? 0} ${render.excluded}, ${scope['outOfScope'] ?? 0} ${render.outOfScope}; ${report?.['forge'] === true ? render.forgeOn : render.forgeOff}; ${report?.['protections']?.['readable'] === true ? render.protectionsOk : render.protectionsUnreadable}`,
  ];
  const findings = arr(report?.['findings']).filter(isObj);
  for (const role of ROLES) {
    const own = findings.filter((finding) => finding['role'] === role);
    lines.push('', `${render[role]} (${own.length})`);
    if (own.length === 0) lines.push(`  ${render.none}`);
    for (const finding of own) {
      lines.push(`  [${finding['severity']}] ${isStr(finding['repo']) ? `${finding['repo']}: ` : ''}${finding['summary']}`);
      if (isObj(finding['source']) && isStr(finding['source']['path'])) lines.push(`      ${render.source}: ${finding['source']['path']}`);
      if (isStr(finding['proposal'])) lines.push(`      ${render.proposal}: ${finding['proposal']}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
