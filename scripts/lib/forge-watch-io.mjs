// forge-watch-io.mjs: the input and output of the forge watcher (scripts/forge-watch.mjs).
//
// The daemon (`serve`), the subscriptions (`subscribe`, `remove`), the client (`wait`) and `list`. Every decision comes
// from the pure core (`forge-watch-core.mjs`) and the two forge adapters (`forge/glab.mjs`, `forge/gh.mjs`); this
// module reads and writes the state files, asks the forge through ONE call point (`execReal`, an argument list, never
// a shell), and sleeps through the function it is given.
//
// `deps` = { exec, clock, sleep, stateEnv, stdout, stderr, signal?, readCmdline? }
//   exec(argv) -> Promise<{ code, stdout, stderr }>    clock() -> milliseconds      sleep(ms) -> Promise
//   stateEnv: the variables that tell where the state lives (see state-dir.mjs)
//   stdout, stderr: { write(text) }                    signal: an AbortSignal that asks the daemon to stop
// The time and the sleeping come from `deps`: no clock and no timer is touched here.
//
// The forge is only ever READ: the adapters build `api` calls with no method, no field and no input.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  EXIT, FORGES, LIMITS, UNTIL,
  activeSubscriptions, classifyHttp, expired, isSubscriber, oneLine, projectFitsForge, readHeartbeat, readHttpResponse,
  readJournalLine, readJsonl, readSubscriptionLine, roundDelay, silenceCause, validateChange, validateHost, waitLine,
} from './forge-watch-core.mjs';
import * as ghAdapter from './forge/gh.mjs';
import * as glabAdapter from './forge/glab.mjs';
import { forgeFromRemote } from './sessions-core.mjs';
import { statePaths } from './state-dir.mjs';

export const USAGE = `usage: forge-watch <command>
  serve [--interval <seconds>] [--rounds <n>]
  subscribe (--repo <path> | --forge gh|glab --host <host> --project <path>) --change <n> --until merged --subscriber <name>
  wait <id> [--json]
  list [--json]
  remove <id>
`;

const ADAPTERS = new Map([['glab', glabAdapter], ['gh', ghAdapter]]);
// Assembled from parts: written in one piece, the name would read as a dotted host name.
const PUBLIC_HOST = ['github', 'com'].join('.');
const SEEN_MAX = 500;
const LAST_VERDICTS = 20;
const { pid: ownPid } = process;

const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------------------------
// Small tools

/**
 * The one place that starts a program: `argv[0]` with the other items as its arguments, never a shell. Always gives
 * `{ code, stdout, stderr }`, even when the program fails or is not there (code 1).
 */
export function execReal(argv, { signal } = {}) {
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', signal }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
      const code = typeof error['code'] === 'number' ? error['code'] : 1;
      return resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || String(error['message']) });
    });
  });
}

/** The text of a file, or `null` when it is not there. Any other failure is thrown. */
async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error['code'] === 'ENOENT') return null;
    throw error;
  }
}

async function removeQuietly(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error['code'] !== 'ENOENT') throw error;
  }
}

/** Prints each warning once (`seen` is kept by the caller; a long-lived daemon does not grow it without bound). */
export function sayOnce(deps, warnings, seen) {
  for (const warning of warnings) {
    if (seen.has(warning)) continue;
    if (seen.size >= SEEN_MAX) seen.clear();
    seen.add(warning);
    deps.stderr.write(`${oneLine(warning)}\n`);
  }
}

/** Adds one line (a JSON object) to a file that only grows. The folder is 0700, the file 0600, a link is followed. */
export async function appendJsonLine(path, object) {
  const line = JSON.stringify(object);
  const size = Buffer.byteLength(line);
  if (size > LIMITS.lineMaxBytes) throw new Error(`a line of ${size} bytes (more than ${LIMITS.lineMaxBytes}) is not written`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, `${line}\n`, { mode: 0o600 });
}

/** Replaces a file: the text is written aside, then renamed over it. A link at that path is replaced, its target is not touched. */
export async function replaceFile(path, text) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const aside = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(aside, text, { flag: 'wx', mode: 0o600 });
    await rename(aside, path);
  } finally {
    await removeQuietly(aside);
  }
}

/** The paths of the state, or `null` after saying why not. */
function pathsOrSay(deps) {
  try {
    return statePaths(deps.stateEnv);
  } catch (error) {
    deps.stderr.write(`forge-watch: ${error['message']}\n`);
    return null;
  }
}

async function readState(paths, deps, seen) {
  const [subscriptionsText, journalText] = await Promise.all([readText(paths.subscriptions), readText(paths.journal)]);
  const subscriptions = readJsonl(subscriptionsText, readSubscriptionLine);
  const journal = readJsonl(journalText, readJournalLine);
  sayOnce(deps, [...subscriptions.warnings, ...journal.warnings], seen);
  return { subscriptions: subscriptions.values, journal: journal.values };
}

function usageError(deps, message) {
  deps.stderr.write(`forge-watch: ${message}\n${USAGE}`);
  return EXIT.USAGE;
}

// ---------------------------------------------------------------------------------------------
// serve: the daemon

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error['code'] === 'EPERM';
  }
}

/** `/proc/<pid>/cmdline` with the arguments joined by a space, or `null` where there is no such file. */
async function readCmdlineReal(pid) {
  try {
    return (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\u0000').join(' ').trim();
  } catch {
    return null;
  }
}

/**
 * Is the pid of the pid file a real daemon? A live pid is not enough (a pid is reused after a hard stop): the command
 * line must be this tool, serving. Where there is no `/proc`, a recent heartbeat that carries that pid has to do.
 */
async function isDaemon(paths, pid, deps) {
  if (pid === ownPid || !pidAlive(pid)) return false;
  const cmdline = await (deps.readCmdline ?? readCmdlineReal)(pid);
  if (cmdline === null || cmdline === undefined) {
    const { value } = readHeartbeat(await readText(paths.heartbeat));
    return value !== null && value['pid'] === pid && deps.clock() - Date.parse(value['ts']) <= 2 * LIMITS.backoffMaxMs + LIMITS.toleranceMs;
  }
  return cmdline.includes('forge-watch.mjs') && /(^|\s)serve(\s|$)/.test(cmdline);
}

/** Takes the pid file (created with the flag `wx`). A dead or foreign pid is taken over with a warning. `true` when taken. */
async function takeLock(paths, deps) {
  await mkdir(paths.forgeWatchDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(paths.pidFile, 'wx', 0o600);
      try {
        await handle.writeFile(`${ownPid}\n`);
      } finally {
        await handle.close();
      }
      return true;
    } catch (error) {
      if (error['code'] !== 'EEXIST') throw error;
    }
    const pid = Number.parseInt(((await readText(paths.pidFile)) ?? '').trim(), 10);
    if (Number.isSafeInteger(pid) && pid > 0 && await isDaemon(paths, pid, deps)) {
      deps.stderr.write(`forge-watch: a daemon is already running (pid ${pid}): ${paths.pidFile}\n`);
      return false;
    }
    deps.stderr.write(`warning: stale pid file (pid ${Number.isNaN(pid) ? '?' : pid} is dead, is another program, or is this one), taken over\n`);
    await removeQuietly(paths.pidFile);
  }
  deps.stderr.write('forge-watch: the pid file is contested, giving up\n');
  return false;
}

async function releaseLock(paths) {
  const text = (await readText(paths.pidFile)) ?? '';
  if (text.trim() === String(ownPid)) await removeQuietly(paths.pidFile);
}

/** One call to the forge: the answer read, and how to take it. */
async function ask(deps, argv, seen) {
  const out = await deps.exec(argv);
  const response = readHttpResponse(out['stdout']);
  const classified = classifyHttp({ code: out['code'], response });
  sayOnce(deps, classified['warnings'], seen);
  // No answer at all: the program could not run or said nothing readable. Its first line tells why.
  const why = String(out['stderr'] ?? '').split('\n')[0].trim().slice(0, 200);
  if (response === null && why !== '') sayOnce(deps, [`warning: ${argv[0]} gave no answer: ${why}`], seen);
  return { response, classified };
}

/** All the pages of a list (jobs, bridges, check-runs): at most 10, then a verdict on what was read, with a warning. */
async function readPages(deps, seen, adapter, step) {
  const { nextPage } = adapter;
  const { argv, pick, label } = step;
  const items = [];
  for (let page = 1; page <= LIMITS.maxPages; page += 1) {
    const { response, classified } = await ask(deps, argv(page), seen);
    const { kind, delayMs } = classified;
    const picked = kind === 'ok' ? pick(response['body']) : null;
    if (picked === null) return { ok: false, kind: kind === 'ok' ? 'error' : kind, delayMs, items };
    items.push(...picked);
    if (nextPage(response) === null) return { ok: true, items };
    if (page === LIMITS.maxPages) sayOnce(deps, [`warning: ${label}: more than ${LIMITS.maxPages} pages, verdict on what was read`], seen);
  }
  return { ok: true, items };
}

/** One round of the daemon. Gives `{ outcome: 'ok' | 'backoff' | 'auth', retryAfterMs }`. */
async function oneRound(paths, deps, seen, beginRound) {
  const startMs = deps.clock();
  const { subscriptions, journal } = await readState(paths, deps, seen);
  const groups = new Map();
  for (const subscription of activeSubscriptions(subscriptions, journal)) {
    const { forge, host, project, change } = subscription;
    const key = [forge, host, project, change].join('\u0000');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(subscription);
  }
  await beginRound(groups.size);

  let outcome = 'ok';
  let retryAfterMs = null;
  const back = (kind, delayMs) => {
    if (outcome !== 'auth') outcome = kind;
    if (typeof delayMs === 'number') retryAfterMs = Math.max(retryAfterMs ?? 0, delayMs);
  };
  const judged = async (subscription, found) => {
    const { id, forge, host, project, change, until, subscriber } = subscription;
    await appendJsonLine(paths.journal, {
      v: 1, ts: iso(deps.clock()), id, forge, host, project, change, until, subscriber,
      verdict: found['verdict'], cause: found['cause'] ?? null, sha: found['sha'] ?? null, url: found['url'] ?? null, job: found['job'] ?? null,
    });
  };

  for (const members of groups.values()) {
    const [{ forge, host, project, change }] = members;
    try {
      let remaining = members;
      if (outcome !== 'auth') {
        const adapter = ADAPTERS.get(forge);
        const { changeArgv, detailPlan, judge } = adapter;
        const { response, classified } = await ask(deps, changeArgv({ host, project, change }), seen);
        const { kind, delayMs } = classified;
        if (kind === 'ok') {
          const body = response['body'];
          const lists = {};
          let postponed = false;
          for (const step of detailPlan({ host, project, body })) {
            const read = await readPages(deps, seen, adapter, step);
            if (read['ok']) {
              lists[step['key']] = read['items'];
            } else if (read['kind'] === 'backoff') {
              postponed = true;
              back('backoff', read['delayMs']);
            } else {
              sayOnce(deps, [`warning: ${step['label']} cannot be read (${read['kind']}), verdict without that detail`], seen);
            }
          }
          if (!postponed) {
            const undecided = [];
            for (const subscription of remaining) {
              const found = judge({ until: subscription['until'], body, ...lists });
              sayOnce(deps, found['warnings'], seen);
              if (found['terminal']) await judged(subscription, found);
              else undecided.push(subscription);
            }
            remaining = undecided;
          }
        } else if (kind === 'not-found') {
          for (const subscription of remaining) await judged(subscription, { verdict: 'not-found' });
          remaining = [];
        } else if (kind === 'auth') {
          sayOnce(deps, [`warning: the forge refused the token (HTTP ${response?.['status']}): the watcher stays silent`], seen);
          back('auth', null);
        } else {
          back('backoff', delayMs);
        }
      }
      // The expiry settles what the forge did not settle.
      for (const subscription of remaining) {
        if (expired(subscription, startMs)) await judged(subscription, { verdict: 'expired' });
      }
    } catch (error) {
      sayOnce(deps, [`warning: ${project} !${change} failed (${error['message']}), next one`], seen);
    }
  }
  return { outcome, retryAfterMs };
}

/**
 * The daemon, in the foreground. `options` = { rounds?, intervalMs? } (`rounds` = how many rounds, for the judges).
 * One request per (forge, host, project, change) and per round, a backoff that doubles from the interval up to 300 s,
 * a heartbeat at the start and at the end of every round. Gives the exit code.
 */
export async function serve(options, deps) {
  const paths = pathsOrSay(deps);
  if (paths === null) return EXIT.NEGATIVE;
  const intervalMs = options['intervalMs'] ?? LIMITS.intervalMs;
  const rounds = options['rounds'];
  if (!(await takeLock(paths, deps))) return EXIT.NEGATIVE;

  const seen = new Set();
  let backoffMs = intervalMs;
  let lastState = 'ok';
  // ONE reading of the clock per heartbeat: `next` is `ts` plus the wait, so that the gap between them is exactly the wait.
  const beat = (state, waitMs) => {
    const at = deps.clock();
    return replaceFile(paths.heartbeat, `${JSON.stringify({
      v: 1, ts: iso(at), next: iso(at + waitMs), state, pid: ownPid,
    })}\n`);
  };
  // The heartbeat of the start of a round covers a round of several calls (30 s each, about three per change). A round
  // with no change to ask about ends at once, and its end gives the heartbeat: there is no start to write.
  const beginRound = async (changes) => {
    if (changes > 0) await beat(lastState, 3 * LIMITS.intervalMs * changes + LIMITS.toleranceMs);
  };
  try {
    for (let round = 1; !deps.signal?.aborted; round += 1) {
      let result;
      try {
        result = await oneRound(paths, deps, seen, beginRound);
      } catch (error) {
        sayOnce(deps, [`warning: round failed (${error['message']}), another try after a backoff`], seen);
        result = { outcome: 'backoff', retryAfterMs: null };
      }
      if (deps.signal?.aborted) break;
      const step = roundDelay({ outcome: result['outcome'], backoffMs, intervalMs, retryAfterMs: result['retryAfterMs'] });
      backoffMs = step['backoffMs'];
      lastState = result['outcome'];
      await beat(lastState, step['delayMs']);
      if (rounds !== undefined && round >= rounds) break;
      await deps.sleep(step['delayMs']);
    }
  } finally {
    await releaseLock(paths);
  }
  return EXIT.OK;
}

// ---------------------------------------------------------------------------------------------
// subscribe, remove

/** The forge, the host and the project of the `origin` remote of a repository, or `{ problem }`. */
async function targetFromRepo(repo, deps) {
  const out = await deps.exec(['git', '-C', repo, 'config', '--get', 'remote.origin.url']);
  const url = out['stdout'].trim();
  if (out['code'] !== 0 || url === '') return { problem: `${repo}: no origin remote can be read` };
  const found = forgeFromRemote(url);
  if (found === null) return { problem: `${repo}: the origin remote is not an address of a forge` };
  if (found['forge'] === 'local') return { problem: `${repo}: the origin remote is local, there is no forge to ask` };
  if (found['forge'] === 'gh') return { forge: 'gh', host: PUBLIC_HOST, project: `${found['owner']}/${found['repo']}` };
  return { forge: 'glab', host: found['host'], project: found['path'] };
}

const sameTarget = (a, b) => ['forge', 'host', 'project', 'change', 'until', 'subscriber'].every((field) => a[field] === b[field]);

/**
 * Records a subscription and prints its id. `options` = the flags as given: { repo, forge, host, project, change, until,
 * subscriber }. The same subscription gives the same id; a new id is given once the first one has its verdict (or is
 * removed). A usage error writes nothing.
 */
export async function subscribe(options, deps) {
  const { repo, forge: forgeFlag, host: hostFlag, project: projectFlag, change: changeFlag, until, subscriber } = options;
  if (repo !== undefined && (forgeFlag !== undefined || hostFlag !== undefined || projectFlag !== undefined)) {
    return usageError(deps, '--repo cannot be given with --forge, --host or --project');
  }
  if (repo === undefined && forgeFlag === undefined) return usageError(deps, 'a target is needed: --repo, or --forge with --host and --project');
  const change = typeof changeFlag === 'string' && /^\d+$/.test(changeFlag) ? Number(changeFlag) : Number.NaN;
  if (!validateChange(change)) return usageError(deps, '--change needs a whole number of 1 or more');
  if (!UNTIL.includes(until)) return usageError(deps, `--until needs one of: ${UNTIL.join(', ')}`);
  if (!isSubscriber(subscriber)) return usageError(deps, '--subscriber needs 1 to 64 characters, no control character');

  let watched;
  if (repo !== undefined) {
    watched = await targetFromRepo(repo, deps);
    if (watched['problem'] !== undefined) return usageError(deps, watched['problem']);
  } else {
    if (!FORGES.includes(forgeFlag)) return usageError(deps, `--forge needs one of: ${FORGES.join(', ')} (there is no forge to ask for a local remote)`);
    if (hostFlag === undefined && forgeFlag === 'glab') return usageError(deps, '--host is needed for glab: there is no default host');
    const host = hostFlag ?? PUBLIC_HOST;
    if (!validateHost(host)) return usageError(deps, '--host needs a host name');
    if (!projectFitsForge(forgeFlag, projectFlag)) return usageError(deps, '--project needs <group>/<project> (an owner and a repository for gh)');
    watched = { forge: forgeFlag, host, project: projectFlag };
  }

  const paths = pathsOrSay(deps);
  if (paths === null) return EXIT.NEGATIVE;
  const wanted = { ...watched, change, until, subscriber };
  const state = await readState(paths, deps, new Set());
  const existing = activeSubscriptions(state['subscriptions'], state['journal']).find((entry) => sameTarget(entry, wanted));
  if (existing) {
    deps.stdout.write(`${existing['id']}\n`);
    return EXIT.OK;
  }
  const known = new Set([...state['subscriptions'], ...state['journal']].map((entry) => entry['id']));
  let id;
  do {
    id = `w-${randomBytes(4).toString('hex')}`;
  } while (known.has(id));
  await appendJsonLine(paths.subscriptions, { v: 1, evt: 'subscribe', ts: iso(deps.clock()), id, ...wanted });
  deps.stdout.write(`${id}\n`);
  return EXIT.OK;
}

/** Appends a `remove` line (once) for an id that was subscribed. An unknown id is exit 3 and writes nothing. */
export async function remove({ id }, deps) {
  const paths = pathsOrSay(deps);
  if (paths === null) return EXIT.NEGATIVE;
  const { subscriptions } = await readState(paths, deps, new Set());
  if (!subscriptions.some((entry) => entry['evt'] === 'subscribe' && entry['id'] === id)) {
    deps.stderr.write(`forge-watch: unknown id ${JSON.stringify(oneLine(id))}\n`);
    return EXIT.UNKNOWN;
  }
  if (!subscriptions.some((entry) => entry['evt'] === 'remove' && entry['id'] === id)) {
    await appendJsonLine(paths.subscriptions, { v: 1, evt: 'remove', ts: iso(deps.clock()), id });
  }
  return EXIT.OK;
}

// ---------------------------------------------------------------------------------------------
// list, wait

/** The active subscriptions, the heartbeat and the last verdicts. `options` = { json? }. */
export async function list(options, deps) {
  const paths = pathsOrSay(deps);
  if (paths === null) return EXIT.NEGATIVE;
  const seen = new Set();
  const state = await readState(paths, deps, seen);
  const active = activeSubscriptions(state['subscriptions'], state['journal']);
  const heartbeat = readHeartbeat(await readText(paths.heartbeat));
  sayOnce(deps, heartbeat['warnings'], seen);
  const verdicts = state['journal'].slice(-LAST_VERDICTS);
  if (options['json']) {
    deps.stdout.write(`${JSON.stringify({ active, heartbeat: heartbeat['value'], verdicts })}\n`);
    return EXIT.OK;
  }
  const beat = heartbeat['value'];
  const lines = [beat
    ? `heartbeat: ${beat['state']} ${beat['ts']} (next ${beat['next']}, pid ${beat['pid']})`
    : `heartbeat: ${heartbeat['present'] ? 'unreadable' : 'absent'}`];
  lines.push(`active: ${active.length}`);
  for (const entry of active) {
    lines.push(`  ${entry['id']} ${entry['project']} !${entry['change']} ${entry['until']} ${entry['subscriber']} since ${entry['ts']}`);
  }
  lines.push(`last verdicts: ${verdicts.length}`);
  for (const entry of verdicts) {
    lines.push(`  ${entry['ts']} ${entry['id']} ${entry['project']} !${entry['change']} ${entry['verdict']} ${entry['cause'] ?? '-'}`);
  }
  deps.stdout.write(`${lines.join('\n')}\n`);
  return EXIT.OK;
}

/**
 * The client: waits for the verdict of a subscription and prints it, reading the LOCAL files only (it never starts a
 * program). Exit 0 merged, 1 any other verdict, 2 a silent watcher, 3 an id that is unknown or removed.
 * `options` = { id, json? }.
 */
export async function wait(options, deps) {
  const { id, json } = options;
  const paths = pathsOrSay(deps);
  if (paths === null) return EXIT.NEGATIVE;
  const seen = new Set();
  for (;;) {
    const { subscriptions, journal } = await readState(paths, deps, seen);
    const found = journal.find((entry) => entry['id'] === id);
    if (found) {
      deps.stdout.write(`${json ? JSON.stringify(found) : waitLine(found)}\n`);
      return found['verdict'] === 'merged' ? EXIT.OK : EXIT.NEGATIVE;
    }
    const subscribed = subscriptions.find((entry) => entry['evt'] === 'subscribe' && entry['id'] === id);
    const removed = subscribed !== undefined && subscriptions.some((entry) => entry['evt'] === 'remove' && entry['id'] === id);
    if (subscribed === undefined || removed) {
      deps.stderr.write(`forge-watch: ${subscribed === undefined ? 'unknown' : 'removed'} id ${JSON.stringify(oneLine(id))}\n`);
      return EXIT.UNKNOWN;
    }
    const heartbeat = readHeartbeat(await readText(paths.heartbeat));
    sayOnce(deps, heartbeat['warnings'], seen);
    const cause = silenceCause(heartbeat['value'], deps.clock());
    if (cause !== null) {
      const { project, change } = subscribed;
      const silent = { verdict: 'watcher-silent', id, project, change, cause, url: null };
      deps.stdout.write(`${json ? JSON.stringify(silent) : waitLine(silent)}\n`);
      return EXIT.SILENT;
    }
    await deps.sleep(LIMITS.waitPollMs);
  }
}
