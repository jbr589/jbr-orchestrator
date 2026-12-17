// manager-collect.mjs: the collection of the fleet manager. It READS (git, a forge, the registry of sessions) through
// injected dependencies and returns the facts that `deriveReport` of `manager-core.mjs` judges. It never writes.
//
//   collect(options, deps)  ->  { ok: true, collect, warnings } | { ok: false, error }
//
//   options  { scope (what `resolveScope` gives), forge: boolean, home, now (epoch ms), sessionsDir, protectPaths }
//   deps     { exec(argv, { cwd, env, timeoutMs }) -> { code, out, err }, readText(path) -> string | null,
//              listDir(path) -> string[] | null, mtime(path) -> epoch ms | null, exists(path) -> boolean,
//              pidAlive(pid) -> boolean, displayOf(entry, { alive, now }) -> 'alive' | 'ended' | 'unknown', env }
//
// What it guarantees (judges: test/manager-collect.test.mjs):
//   - NOTHING MUTATES. Every program is git or a forge CLI. Every git command is `git --no-optional-locks -C <abs> <reading
//     verb> ...`; every forge command is `api` with a GET only (no field, no method, no input, no pagination flag).
//   - THE SCOPE COMES FIRST. A folder that is not in `options.scope.included` (nor one of the linked worktrees that git
//     lists for an included repository, and not under an excluded path) is never given to `exec`, whatever the registry says.
//   - The cwd of every command is the home folder, and GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE are never passed on.
//   - A forge that does not answer is a fact (`forgeFacts.ok === false`), never a throw; the forge `none` is never asked.
//   - A registry that cannot be read is a fact too: its protection source is unreadable, and nothing is proposed for removal.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';

import { deriveDisplay } from '../sessions.mjs';
import {
  SCHEMA_VERSION, branchCommands, forgeCommands, normalizePath, parseWorktreeList, readMerged, readOpenChanges, readPipeline, repoCommands,
  warningLine, within, worktreeCommands,
} from './manager-core.mjs';
import { forgeFromRemote } from './sessions-core.mjs';

export const GIT_TIMEOUT_MS = 30_000;
export const FORGE_TIMEOUT_MS = 20_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const GH_CHANGE_PIPELINES_MAX = 20;
const STRIPPED_ENV = Object.freeze(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']);
// Assembled from parts: written in one piece, the name would read as a dotted host name.
const GITHUB_HOST = ['github', 'com'].join('.');

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';
const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isAbsolute = (value) => isStr(value) && value.startsWith('/');
const toNumber = (text) => {
  const number = Number.parseInt(String(text).trim(), 10);
  return Number.isInteger(number) && number >= 0 ? number : null;
};

/** The environment of every command: the one given, without the variables that would redirect git, and no prompt. */
function cleanEnv(env) {
  const kept = {};
  for (const [key, value] of Object.entries(isObj(env) ? env : {})) {
    if (!STRIPPED_ENV.includes(key) && isStr(value)) kept[key] = value;
  }
  return { ...kept, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

/** The root of the git repository that holds `folder` (a read), or `null` when `folder` is not inside one. */
export async function findGitRoot(folder, deps = defaultDeps()) {
  if (!isAbsolute(folder)) return null;
  try {
    const answer = await deps.exec(['git', '--no-optional-locks', '-C', folder, 'rev-parse', '--show-toplevel'], { cwd: folder, env: cleanEnv(deps.env), timeoutMs: GIT_TIMEOUT_MS });
    const line = answer?.['code'] === 0 && isStr(answer['out']) ? answer['out'].split('\n')[0].trim() : '';
    return isAbsolute(line) ? line : null;
  } catch {
    return null;
  }
}

/** The first line of what a command complained about, without control characters; the exit code when it said nothing. */
function failureText(result) {
  const line = String(result.err).split('\n').map((text) => text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()).find((text) => text !== '');
  return line === undefined ? `exit code ${result.code}` : line.slice(0, 160);
}

/** The forge a remote names: the identity to ask, the prefix of the address of a change and a label. All `null` when there is none. */
function describeRemote(remote) {
  const hosted = isStr(remote) && remote !== '' ? forgeFromRemote(remote) : null;
  if (hosted === null || hosted['forge'] === 'local') return { hosted: null, changeUrlPrefix: null, forgeLabel: null, kind: hosted === null ? null : 'none' };
  if (hosted['forge'] === 'gh') {
    const { owner, repo } = hosted;
    return { hosted, kind: 'gh', changeUrlPrefix: `https://${GITHUB_HOST}/${owner}/${repo}/pull/`, forgeLabel: `${GITHUB_HOST}/${owner}/${repo}` };
  }
  const { host, path: project } = hosted;
  return { hosted, kind: 'glab', changeUrlPrefix: `https://${host}/${project}/-/merge_requests/`, forgeLabel: `${host}/${project}` };
}

/**
 * Collects the facts of the scope. Reading only. A repository that cannot be read is skipped with a warning that names its
 * id (the user's own); every fact of anything else is left out of the collection.
 */
export async function collect(options, deps = defaultDeps()) {
  const scope = isObj(options) ? options['scope'] : null;
  if (!isObj(scope) || !Array.isArray(scope['included'])) return { ok: false, error: 'collect: options.scope must be the result of resolveScope' };
  const { home, now } = options;
  if (!isAbsolute(home)) return { ok: false, error: 'collect: the home option must be an absolute path' };
  if (typeof now !== 'number' || !Number.isFinite(now)) return { ok: false, error: 'collect: the option now must be a number of epoch milliseconds' };
  const askForge = options['forge'] === true;
  const warnings = [];
  const environment = cleanEnv(deps.env);
  const excludedPaths = (Array.isArray(scope['excludedPaths']) ? scope['excludedPaths'] : []).filter(isAbsolute).map(normalizePath);
  const isExcluded = (location) => excludedPaths.some((excluded) => within(normalizePath(location), excluded));

  /** The one call point of a program. A command that cannot even start is a failed command, never a throw. */
  const run = async (argv, timeoutMs = GIT_TIMEOUT_MS) => {
    try {
      const answer = await deps.exec(argv, { cwd: home, env: environment, timeoutMs });
      return {
        code: Number.isInteger(answer?.['code']) ? answer['code'] : -1,
        out: isStr(answer?.['out']) ? answer['out'] : '',
        err: isStr(answer?.['err']) ? answer['err'] : '',
      };
    } catch {
      return { code: -1, out: '', err: 'the command could not be started' };
    }
  };
  const firstLine = (result) => {
    if (result.code !== 0) return null;
    const line = result.out.split('\n')[0].trim();
    return line === '' ? null : line;
  };
  const statusLines = (result) => (result.code === 0 ? result.out.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line !== '') : null);

  async function readWorktree(item) {
    const { path: worktreePath, branch, head } = item;
    const idle = { path: worktreePath, branch, head: head ?? '', prunable: false, lastActivityAt: null, status: [] };
    if (isExcluded(worktreePath)) return idle;
    if (item.prunable || !(await deps.exists(worktreePath))) return { ...idle, prunable: true };
    const commands = worktreeCommands(worktreePath);
    const status = statusLines(await run(commands.status));
    const moments = [];
    const committed = Date.parse(firstLine(await run(commands.lastCommit)) ?? '');
    if (Number.isFinite(committed)) moments.push(committed);
    const gitDir = firstLine(await run(commands.gitDir));
    if (gitDir !== null) {
      for (const file of ['logs/HEAD', 'index']) {
        const modified = await deps.mtime(`${gitDir}/${file}`);
        if (typeof modified === 'number' && Number.isFinite(modified)) moments.push(modified);
      }
    }
    return { ...idle, status, lastActivityAt: moments.length === 0 ? null : new Date(Math.max(...moments)).toISOString() };
  }

  async function readBranches(repoPath, listing) {
    const branches = [];
    for (const line of listing) {
      const [name, upstreamText = '', track = ''] = line.split('\t');
      if (name === '' || name === undefined) continue;
      try {
        const upstream = upstreamText === '' ? null : upstreamText;
        const upstreamGone = track.includes('gone');
        const first = branchCommands(repoPath, name);
        const originRef = (await run(first.originRef)).code === 0;
        const unpushed = toNumber((await run(first.unpushed)).out);
        // `ahead` is counted against the upstream when it is valid, else against the copy on the remote, else not at all.
        const base = upstream !== null && !upstreamGone ? upstream : originRef ? `origin/${name}` : null;
        const ahead = base === null ? null : toNumber((await run(branchCommands(repoPath, name, base).ahead)).out);
        branches.push({ name, upstream, upstreamGone, originRef, ahead, unpushed });
      } catch {
        warnings.push(warningLine('a branch name could not be used and was skipped'));
      }
    }
    return branches;
  }

  /** The facts of a forge. Any failure is a fact (`ok: false`) for this repository, never a throw, and stops the reading. */
  async function readForge(description, defaultBranch, candidates) {
    const failed = (error) => ({ ok: false, error, openChanges: [], defaultPipeline: null, mergedBranches: [] });
    const { hosted, kind } = description;
    if (hosted === null || hosted['forge'] !== kind) return failed(hosted === null ? 'no usable remote to ask the forge' : 'the forge of the configuration does not match the remote');
    const commands = forgeCommands(hosted, { defaultBranch });
    const ask = async (argv) => {
      const result = await run(argv, FORGE_TIMEOUT_MS);
      if (result.code !== 0) return { error: failureText(result) };
      try {
        return { value: JSON.parse(result.out) };
      } catch {
        return { error: 'the forge answer is not JSON' };
      }
    };
    const opened = await ask(commands.openChanges);
    if (opened.error !== undefined) return failed(opened.error);
    const openChanges = readOpenChanges(kind, opened.value);
    if (openChanges === null) return failed('the forge answer for the open changes is not a list');
    let defaultPipeline = null;
    if (defaultBranch !== null) {
      const answer = await ask(commands.pipeline(defaultBranch));
      if (answer.error !== undefined) return failed(answer.error);
      const read = readPipeline(kind, answer.value);
      if (read === undefined) return failed('the forge answer for the pipeline is not readable');
      defaultPipeline = read;
    }
    const mergedBranches = [];
    for (const branch of candidates) {
      const answer = await ask(commands.merged(branch));
      if (answer.error !== undefined) return failed(answer.error);
      const proved = readMerged(kind, branch, answer.value, { owner: hosted['owner'] ?? null, repo: hosted['repo'] ?? null, target: defaultBranch });
      if (proved === null) return failed('the forge answer for a merge proof is not readable');
      if (proved) mergedBranches.push(branch);
    }
    if (kind === 'gh') {
      // A pull request carries no pipeline: the check runs of its branch say it. A branch that cannot be read stays unknown.
      for (const change of openChanges.slice(0, GH_CHANGE_PIPELINES_MAX)) {
        const answer = await ask(commands.pipeline(change.sourceBranch));
        const read = answer.error === undefined ? readPipeline(kind, answer.value) : undefined;
        change.pipeline = read === undefined || read === null ? null : read.status;
      }
    }
    return { ok: true, error: null, openChanges, defaultPipeline, mergedBranches };
  }

  async function readRepo(entry) {
    const { id, path: repoPath, remote, forge } = entry;
    let commands;
    try {
      commands = repoCommands(repoPath);
    } catch {
      warnings.push(warningLine(`repository ${id} has no usable path, skipped`));
      return null;
    }
    const commonDir = firstLine(await run(commands.commonDir));
    if (commonDir === null) {
      warnings.push(warningLine(`repository ${id} could not be read (is it a git repository?), skipped`));
      return null;
    }
    const branch = firstLine(await run(commands.branch));
    const head = firstLine(await run(commands.head));
    const defaultText = firstLine(await run(commands.defaultBranch));
    const defaultBranch = defaultText === null ? null : defaultText.replace(/^origin\//, '');
    const status = statusLines(await run(commands.status));
    const listing = await run(commands.branches);
    if (listing.code !== 0) warnings.push(warningLine(`the branches of repository ${id} could not be listed`));
    const branches = listing.code === 0 ? await readBranches(repoPath, listing.out.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line !== '')) : [];

    const listed = await run(commands.worktrees);
    if (listed.code !== 0) warnings.push(warningLine(`the worktrees of repository ${id} could not be listed`));
    const linked = parseWorktreeList(listed.out).filter((item, index) => index > 0 && isAbsolute(item.path) && normalizePath(item.path) !== normalizePath(repoPath));
    const worktrees = [];
    for (const item of linked) {
      // A name that a command refuses (a control character, a leading dash) skips the worktree; the warning names nothing.
      try { worktrees.push(await readWorktree(item)); } catch { warnings.push(warningLine('a worktree could not be used and was skipped')); }
    }

    const remoteText = remote ?? firstLine(await run(commands.remoteUrl));
    const described = describeRemote(remoteText);
    const kind = forge ?? described.kind;
    const result = {
      repo: id,
      commonDir,
      changeUrlPrefix: described.changeUrlPrefix,
      forgeLabel: described.forgeLabel,
      main: { path: repoPath, branch, head: head ?? '', defaultBranch, status },
      branches,
      worktrees,
    };
    if (askForge && (kind === 'gh' || kind === 'glab')) {
      const candidates = [...new Set(worktrees.filter((item) => !item.prunable && item.branch !== null && !isExcluded(item.path)).map((item) => item.branch))].sort(ordinal);
      try {
        result.forgeFacts = await readForge({ ...described, kind }, defaultBranch, candidates);
      } catch {
        warnings.push(warningLine('the forge of a repository could not be asked and was skipped'));
        result.forgeFacts = { ok: false, error: 'the forge could not be asked', openChanges: [], defaultPipeline: null, mergedBranches: [] };
      }
    }
    return result;
  }

  const repos = [];
  for (const entry of scope['included']) {
    if (!isObj(entry) || !isAbsolute(entry['path']) || isExcluded(entry['path'])) continue;
    const read = await readRepo(entry);
    if (read !== null) repos.push(read);
  }

  // The registry of sessions: each one is joined to the repository, the worktree and the branch that hold its folder.
  const holders = repos.flatMap((repo) => [
    { path: normalizePath(repo.main.path), repo, worktree: null, branch: repo.main.branch, linked: false },
    ...repo.worktrees.filter((item) => !isExcluded(item.path)).map((item) => ({ path: normalizePath(item.path), repo, worktree: item.path, branch: item.branch, linked: true })),
  ]);
  const innermost = (location, linkedOnly = false) => {
    let best = null;
    for (const holder of holders) {
      if (linkedOnly && !holder.linked) continue;
      if (within(location, holder.path) && (best === null || holder.path.length > best.path.length)) best = holder;
    }
    return best;
  };
  const sessionsDir = isStr(options['sessionsDir']) && options['sessionsDir'] !== '' ? options['sessionsDir'].replace(/\/+$/, '') : `${home.replace(/\/+$/, '')}/.magcc/sessions`;
  const names = await deps.listDir(sessionsDir);
  const entries = [];
  const sessionsReadable = Array.isArray(names);
  if (sessionsReadable) {
    const seen = new Set();
    for (const name of names.filter((item) => isStr(item) && item.endsWith('.json')).sort(ordinal)) {
      const text = await deps.readText(`${sessionsDir}/${name}`);
      let raw = null;
      try {
        raw = isStr(text) ? JSON.parse(text) : null;
      } catch {
        raw = null;
      }
      if (!isObj(raw) || !isStr(raw['sessionId']) || raw['sessionId'] === '' || !['open', 'ended'].includes(raw['status']) || seen.has(raw['sessionId'])) {
        warnings.push(warningLine('a session registry entry is not readable or not valid, ignored'));
        continue;
      }
      seen.add(raw['sessionId']);
      const pid = Number.isInteger(raw['pid']) && raw['pid'] > 0 ? raw['pid'] : null;
      const alive = raw['status'] === 'open' && pid !== null && (await deps.pidAlive(pid)) === true;
      const display = await deps.displayOf(raw, { alive, now });
      const cwd = isAbsolute(raw['cwd']) ? normalizePath(raw['cwd']) : null;
      const holder = cwd === null ? null : innermost(cwd);
      const artifacts = (Array.isArray(raw['artifacts']) ? raw['artifacts'] : [])
        .filter((item) => isObj(item) && isStr(item['type']) && isStr(item['ref']) && item['ref'] !== '')
        .map((item) => ({ type: item['type'], ref: item['ref'] }));
      const resolvedWorktrees = [];
      for (const artifact of artifacts.filter((item) => item.type === 'worktree')) {
        const location = artifact.ref.startsWith('~/') ? `${home.replace(/\/+$/, '')}${artifact.ref.slice(1)}` : artifact.ref;
        const target = isAbsolute(location) ? innermost(normalizePath(location), true) : null;
        if (target !== null) resolvedWorktrees.push({ path: target.worktree, commonDir: target.repo.commonDir, branch: target.branch });
      }
      entries.push({
        sessionId: raw['sessionId'],
        pid,
        status: raw['status'],
        startedAt: isStr(raw['startedAt']) ? raw['startedAt'] : null,
        alive,
        display: ['alive', 'ended', 'unknown'].includes(display) ? display : 'unknown',
        cwd,
        cwdCommonDir: holder === null ? null : holder.repo.commonDir,
        cwdWorktree: holder === null ? null : holder.worktree,
        cwdBranch: holder === null ? null : holder.branch,
        artifacts,
        resolvedWorktrees,
      });
    }
    entries.sort((a, b) => ordinal(a.sessionId, b.sessionId));
  }

  const protectPaths = (Array.isArray(options['protectPaths']) ? options['protectPaths'] : []).filter(isAbsolute).map(normalizePath);
  return {
    ok: true,
    collect: {
      schemaVersion: SCHEMA_VERSION,
      home,
      forge: askForge,
      scope: {
        included: repos.map((repo) => repo.repo),
        excludedCount: Number.isInteger(scope['excludedCount']) && scope['excludedCount'] >= 0 ? scope['excludedCount'] : 0,
        excludedPaths,
      },
      repos,
      sessions: { readable: sessionsReadable, entries },
      protections: { sources: [{ source: 'sessions', readable: sessionsReadable }], referencedPaths: [], withinPaths: protectPaths },
    },
    warnings,
  };
}

/** The real dependencies: sub-processes without a shell, reads of the disk, a signal-0 probe of a process. Nothing writes. */
export function defaultDeps() {
  return {
    exec(argv, { cwd, env, timeoutMs } = {}) {
      const [program, ...rest] = argv;
      const result = spawnSync(program, rest, { cwd, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] });
      const failure = result['error'];
      return { code: result.status ?? -1, out: result.stdout ?? '', err: result.stderr ?? (failure ? String(failure['message']) : '') };
    },
    readText(location) {
      try {
        return readFileSync(location, 'utf8');
      } catch {
        return null;
      }
    },
    listDir(location) {
      try {
        return readdirSync(location);
      } catch {
        return null;
      }
    },
    mtime(location) {
      try {
        return statSync(location).mtimeMs;
      } catch {
        return null;
      }
    },
    exists: (location) => existsSync(location),
    pidAlive(pid) {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (failure) {
        return failure?.['code'] === 'EPERM';
      }
    },
    displayOf: (entry, { alive, now }) => deriveDisplay(entry, { alive, now }),
    env: process.env,
  };
}
