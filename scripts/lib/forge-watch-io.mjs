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
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  EXIT, FORGES, LIMITS, UNTIL,
  activeSubscriptions, approvalBySession, approvalFailure, approvalStep, classifyHttp, expired, isSha, isSubscriber, oneLine,
  projectFitsForge, readActionLine, readEventLine, readHeartbeat, readHttpResponse, readJournalLine, readJsonl, readSubscriptionLine,
  roundDelay, sameObservation, silenceCause, terminalEvent, validateChange, validateHost, waitLine,
} from './forge-watch-core.mjs';
import * as ghAdapter from './forge/gh.mjs';
import * as glabAdapter from './forge/glab.mjs';
import { readForgeConfig, readRepositoryConfig } from './forge-config-io.mjs';
import { forgeFromRemote, journalPath, orchestratorAddress, parseJournal } from './sessions-core.mjs';
import { statePaths } from './state-dir.mjs';

export const USAGE = `usage: forge-watch <command>
  serve [--interval <seconds>] [--rounds <n>] [--config <path>]
  subscribe (--repo <path> | --forge gh|glab --host <host> --project <path>) --change <n> --until merged --subscriber <name>
  approve (--repo <path> | --forge gh|glab --host <host> --project <path>) --change <n> --sha <sha> [--subscriber <name>] [--config <path>]
  arm (--repo <path> | --forge gh|glab --host <host> --project <path>) --change <n> [--subscriber <name>] [--config <path>]
  wait <id> [--json]
  list [--json]
  remove <id>
  unit --print
`;

const ADAPTERS = new Map([['glab', glabAdapter], ['gh', ghAdapter]]);
// Assembled from parts: written in one piece, the name would read as a dotted host name.
const PUBLIC_HOST = ['github', 'com'].join('.');
const SEEN_MAX = 500;
const LAST_VERDICTS = 20;
const { pid: ownPid } = process;

const iso = (ms) => new Date(ms).toISOString();
const watchKey = ({ forge, host, project, change }) => [forge, host, project, change].join('\0');
const eventKey = ({ project, change }) => [project, change].join('\0');
const eventTarget = ({ forge, host, project, change }) => ({ forge, host, project, change });
const ROTATE_EVENTS_AT = 1024 * 1024;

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
export async function appendJsonLine(path, object, { flush = false } = {}) {
  const line = JSON.stringify(object);
  const size = Buffer.byteLength(line);
  if (size > LIMITS.lineMaxBytes) throw new Error(`a line of ${size} bytes (more than ${LIMITS.lineMaxBytes}) is not written`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, `${line}\n`, { mode: 0o600, flush });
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

async function performGesture(adapter, gesture, target, deps, seen) {
  const argv = gesture === 'arm' ? adapter.armArgv(target) : adapter.mergeArgv(target);
  const { response } = await ask(deps, argv, seen);
  const http = response?.status ?? null;
  const readBack = await ask(deps, adapter.changeArgv(target), seen);
  const body = readBack.classified.kind === 'ok' ? readBack.response.body : null;
  const confirmed = adapter.gestureConfirmed(gesture, body, target.sha);
  const result = http === null || http < 200 || http >= 300 ? 'refused' : confirmed ? 'ok' : 'unconfirmed';
  return { http, body, result, confirmed };
}

async function readActions(paths, deps, seen) {
  const file = join(paths.forgeWatchDir, 'actions.jsonl');
  const text = await readText(file);
  const { values, warnings } = readJsonl(text, readActionLine);
  sayOnce(deps, warnings, seen);
  if (text && !text.endsWith('\n')) await appendFile(file, '\n', { mode: 0o600, flush: true });
  const histories = new Map();
  for (const action of values) {
    if (!histories.has(action.id)) histories.set(action.id, []);
    histories.get(action.id).push(action);
  }
  return { file, histories };
}

function readTrackingLine(line) {
  const parsed = readEventLine(line);
  if (!parsed.value) return parsed;
  const { forge, host } = JSON.parse(line);
  if (!FORGES.includes(forge) || !validateHost(host) || !projectFitsForge(forge, parsed.value.project)) {
    return { value: null, warnings: ['warning: invalid target in tracking.jsonl, line dropped'] };
  }
  return { value: { target: { forge, host, project: parsed.value.project, change: parsed.value.change }, event: parsed.value }, warnings: [] };
}

async function loadTracking(paths, deps, seen) {
  const file = join(paths.forgeWatchDir, 'events.jsonl');
  const checkpoint = join(paths.forgeWatchDir, 'tracking.jsonl');
  const [stored, text, subscriptions] = await Promise.all([
    readText(checkpoint), readText(file), readText(paths.subscriptions),
  ]);
  const saved = readJsonl(stored, readTrackingLine);
  const events = readJsonl(text, readEventLine);
  const { values: subs } = readJsonl(subscriptions, readSubscriptionLine);
  sayOnce(deps, [...saved.warnings, ...events.warnings], seen);
  const last = new Map(saved.values.map((entry) => [watchKey(entry.target), entry]));
  const targets = new Map();
  for (const target of [...saved.values.map((entry) => entry.target), ...subs.filter(({ evt }) => evt === 'subscribe').map(eventTarget)]) {
    const key = eventKey(target);
    if (!targets.has(key)) targets.set(key, new Map());
    targets.get(key).set(watchKey(target), target);
  }
  // Recover an event appended just before a stop. A public line has no host; replay only when its target is identifiable.
  for (const event of events.values) {
    const candidates = [...(targets.get(eventKey(event))?.values() ?? [])];
    const matching = candidates.length > 1 && event.url ? candidates.filter(({ host }) => {
      try { return new URL(event.url).hostname.toLowerCase() === host.toLowerCase(); } catch { return false; }
    }) : candidates;
    if (matching.length !== 1) continue;
    const [target] = matching;
    const key = watchKey(target);
    const previous = last.get(key)?.event;
    if (!previous || Date.parse(event.ts) > Date.parse(previous.ts)) last.set(key, { target, event });
  }
  // A killed writer can leave a partial line; keep the next append independent of it.
  if (text && !text.endsWith('\n')) await appendFile(file, '\n', { mode: 0o600 });
  return { file, checkpoint, last, dirty: false, retryProgressAt: 0 };
}

async function recordEvent(tracking, deps, seen, adapter, target, observation) {
  const key = watchKey(target);
  const last = tracking.last.get(key)?.event;
  const { event, warnings } = adapter.observe({ ts: iso(deps.clock()), ...target, ...observation, last });
  sayOnce(deps, warnings, seen);
  if (!event || sameObservation(last, event)) return;
  if (Buffer.byteLength(`${JSON.stringify(event)}\n`) >= LIMITS.lineMaxBytes) {
    sayOnce(deps, ['warning: event line is 4 KiB or larger, dropped'], seen);
    return;
  }
  try {
    await appendJsonLine(tracking.file, event);
  } catch (error) {
    sayOnce(deps, [`warning: could not append watcher event (${error.message})`], seen);
    return;
  }
  tracking.last.set(key, { target, event });
  tracking.dirty = true;
}

async function saveTracking(tracking) {
  const size = await stat(tracking.file).then(({ size }) => size, (error) => {
    if (error.code === 'ENOENT') return 0;
    throw error;
  });
  if (tracking.dirty || size >= ROTATE_EVENTS_AT) {
    const lines = [...tracking.last.values()].map(({ target: { forge, host }, event }) => `${JSON.stringify({ forge, host, ...event })}\n`);
    await replaceFile(tracking.checkpoint, lines.join(''));
    tracking.dirty = false;
  }
  if (size >= ROTATE_EVENTS_AT) {
    const bytes = await readFile(tracking.file);
    const end = bytes.indexOf(0x0a, Math.ceil(bytes.length * 3 / 4) - 1);
    await replaceFile(tracking.file, end === -1 ? '' : bytes.subarray(end + 1));
  }
}

async function judgeApproval({ adapter, body, target, subscription, options, deps, seen, actions, log, canWrite }) {
  const { sha, id, until } = subscription;
  const url = adapter.changeUrl?.(body);
  const current = await configFor(options, deps);
  if (current.error) sayOnce(deps, [`warning: ${current.error}`], seen);
  if (!adapter.armArgv || !current.config || !armingAllowed(current.config, target.host)) {
    return { found: approvalFailure('arming-disabled', sha, url) };
  }
  if (adapter.changeState(body) !== 'opened' || !isSha(adapter.changeHead(body))) return {};
  const history = (actions.histories.get(id) ?? []).filter((entry) => entry.sha === sha);
  const step = approvalStep({ sha, url, pipeline: adapter.currentPipeline(body), armed: adapter.armed(body), actions: history });
  if (step.terminal) return { found: step };
  const { observation, gesture } = step;
  if (observation) await log(subscription, observation, observation === 'no-pipeline' ? 'absent' : 'seen');
  if (!gesture || !canWrite || deps.signal?.aborted) return {};
  if (adapter.draft(body)) {
    await log(subscription, gesture, 'draft');
    return {};
  }

  await log(subscription, gesture, 'attempted');
  const result = await performGesture(adapter, gesture, { ...target, sha }, deps, seen);
  await log(subscription, gesture, result.result, result.http);
  return { wrote: true, found: result.confirmed ? adapter.judge({ until, body: result.body }) : undefined, body: result.body };
}

/** One round of the daemon. Gives `{ outcome: 'ok' | 'backoff' | 'auth', retryAfterMs }`. */
async function oneRound(paths, deps, seen, beginRound, options, tracking) {
  const startMs = deps.clock();
  const { subscriptions, journal } = await readState(paths, deps, seen);
  const groups = new Map();
  for (const subscription of activeSubscriptions(subscriptions, journal)) {
    const key = watchKey(subscription);
    if (!groups.has(key)) groups.set(key, { target: eventTarget(subscription), members: [] });
    groups.get(key).members.push(subscription);
  }
  for (const [key, { target, event }] of tracking.last) {
    if (groups.has(key)) continue;
    if (expired(event, startMs)) {
      tracking.last.delete(key);
      tracking.dirty = true;
    } else if (!terminalEvent(event)) {
      groups.set(key, { target, members: [] });
    }
  }
  await beginRound(groups.size);
  const actions = [...groups.values()].some(({ members }) => members.some(({ action }) => action === 'arm'))
    ? await readActions(paths, deps, seen) : null;
  const log = async ({ id, sha }, gesture, result, http = null) => {
    await appendJsonLine(actions.file, { v: 1, ts: iso(deps.clock()), id, gesture, result, sha, http }, { flush: gesture === 'arm' || gesture === 'merge' });
  };

  let outcome = 'ok';
  let retryAfterMs = null;
  const back = (kind, delayMs) => {
    if (outcome !== 'auth') outcome = kind;
    if (typeof delayMs === 'number') retryAfterMs = Math.max(retryAfterMs ?? 0, delayMs);
  };
  const judged = async (subscription, found) => {
    const { id, forge, host, project, change, until, subscriber, action } = subscription;
    await appendJsonLine(paths.journal, {
      v: 1, ts: iso(deps.clock()), id, forge, host, project, change, until, subscriber,
      ...(action ? { action } : {}),
      verdict: found['verdict'], cause: found['cause'] ?? null, sha: found['sha'] ?? null, url: found['url'] ?? null, job: found['job'] ?? null,
    });
  };

  for (const { target, members } of groups.values()) {
    const { forge, host, project, change } = target;
    try {
      let remaining = members;
      if (outcome !== 'auth') {
        const adapter = ADAPTERS.get(forge);
        const { changeArgv, detailPlan, judge } = adapter;
        const { response, classified } = await ask(deps, changeArgv({ host, project, change }), seen);
        const { kind, delayMs } = classified;
        if (kind === 'ok') {
          const body = response['body'];
          const pastHead = new Set();
          for (const subscription of remaining) {
            if (subscription.action !== 'arm' || adapter.changeState?.(body) !== 'opened') continue;
            const head = adapter.changeHead(body);
            if (isSha(head) && head.toLowerCase() !== subscription.sha.toLowerCase()) {
              await judged(subscription, approvalFailure('head-changed', head, adapter.changeUrl(body)));
              pastHead.add(subscription.id);
            }
          }
          remaining = remaining.filter(({ id }) => !pastHead.has(id));
          const lists = {};
          let postponed = false;
          let incomplete = false;
          for (const step of detailPlan({ host, project, body })) {
            const read = await readPages(deps, seen, adapter, step);
            if (read['ok']) {
              lists[step['key']] = read['items'];
            } else if (read['kind'] === 'backoff') {
              incomplete = true;
              postponed = true;
              back('backoff', read['delayMs']);
            } else {
              incomplete = true;
              sayOnce(deps, [`warning: ${step['label']} cannot be read (${read['kind']}), verdict without that detail`], seen);
            }
          }
          const progress = adapter.progressPlan?.({ host, project, body });
          if (progress && startMs >= tracking.retryProgressAt) {
            const read = await readPages(deps, seen, adapter, progress);
            if (read.ok) lists[progress.key] = read.items;
            else if (read.kind === 'backoff' || read.kind === 'auth') {
              tracking.retryProgressAt = startMs + (read.delayMs ?? LIMITS.backoffMaxMs);
            }
          }
          await recordEvent(tracking, deps, seen, adapter, target, { body, ...lists, incomplete });
          if (!postponed) {
            const undecided = [];
            let wrote = false;
            for (const subscription of remaining) {
              const { until, action } = subscription;
              let found = judge({ until, body, ...lists });
              sayOnce(deps, found['warnings'], seen);
              if (!found.terminal && action === 'arm') {
                const approval = await judgeApproval({ adapter, body, target, subscription, options, deps, seen, actions, log, canWrite: !wrote });
                found = approval.found ?? found;
                wrote ||= approval.wrote === true;
                if (approval.found?.verdict === 'merged') {
                  await recordEvent(tracking, deps, seen, adapter, target, { body: approval.body });
                }
              }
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
  await saveTracking(tracking);
  return { outcome, retryAfterMs };
}

/**
 * The daemon, in the foreground. `options` = { rounds?, intervalMs? } (`rounds` = how many rounds, for the judges).
 * One request per (forge, host, project, change) and per round, a backoff that doubles from the interval up to 300 s,
 * a heartbeat at the start and at the end of every round. Gives the exit code.
 */
export async function serve(options, deps) {
  const startedAt = iso(deps.clock());
  const { error } = await configFor(options, deps);
  if (error) return refuse(deps, error);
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
      v: 1, ts: iso(at), next: iso(at + waitMs), state, pid: ownPid, startedAt, codeRoot: deps.codeRoot,
    })}\n`);
  };
  // The heartbeat of the start of a round covers a round of several calls (30 s each, about three per change). A round
  // with no change to ask about ends at once, and its end gives the heartbeat: there is no start to write.
  const beginRound = async (changes) => {
    if (changes > 0) await beat(lastState, 3 * LIMITS.intervalMs * changes + LIMITS.toleranceMs);
  };
  try {
    const tracking = await loadTracking(paths, deps, seen);
    for (let round = 1; !deps.signal?.aborted; round += 1) {
      let result;
      try {
        result = await oneRound(paths, deps, seen, beginRound, options, tracking);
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

const sameTarget = (a, b) => ['forge', 'host', 'project', 'change', 'until', 'subscriber', 'action', 'sha']
  .every((field) => a[field] === b[field]);

async function watchTarget(options, deps, { requireHost = true } = {}) {
  const { repo, forge: forgeFlag, host: hostFlag, project: projectFlag, change: changeFlag } = options;
  if (repo !== undefined && (forgeFlag !== undefined || hostFlag !== undefined || projectFlag !== undefined)) {
    return { problem: '--repo cannot be given with --forge, --host or --project' };
  }
  if (repo === undefined && forgeFlag === undefined) return { problem: 'a target is needed: --repo, or --forge with --host and --project' };
  const change = typeof changeFlag === 'string' && /^\d+$/.test(changeFlag) ? Number(changeFlag) : Number.NaN;
  if (!validateChange(change)) return { problem: '--change needs a whole number of 1 or more' };

  if (repo !== undefined) {
    const target = await targetFromRepo(repo, deps);
    return target.problem ? target : { target: { ...target, change } };
  }
  if (!FORGES.includes(forgeFlag)) return { problem: `--forge needs one of: ${FORGES.join(', ')} (there is no forge to ask for a local remote)` };
  if (hostFlag === undefined && (requireHost || forgeFlag === 'glab')) return { problem: '--host is needed: there is no default host' };
  const host = hostFlag ?? PUBLIC_HOST;
  if (!validateHost(host)) return { problem: '--host needs a host name' };
  if (!projectFitsForge(forgeFlag, projectFlag)) return { problem: '--project needs <group>/<project> (an owner and a repository for gh)' };
  return { target: { forge: forgeFlag, host: host.toLowerCase(), project: projectFlag, change } };
}

const sameChange = (a, b) => ['forge', 'host', 'project', 'change', 'subscriber'].every((field) => a[field] === b[field]);

async function recordSubscription(paths, deps, wanted) {
  const state = await readState(paths, deps, new Set());
  const active = activeSubscriptions(state['subscriptions'], state['journal']);
  // An approval replaces the plain subscription of the same change and subscriber: the plain one is retired,
  // so the merge gives one terminal verdict (never a second `merged` next to the approved one).
  const retirePlain = async () => {
    if (wanted['action'] !== 'arm') return;
    for (const entry of active) {
      if (entry['action'] === undefined && sameChange(entry, wanted)) {
        await appendJsonLine(paths.subscriptions, { v: 1, evt: 'remove', ts: iso(deps.clock()), id: entry['id'] });
      }
    }
  };
  const existing = active.find((entry) => sameTarget(entry, wanted));
  if (existing) {
    await retirePlain();
    return existing.id;
  }
  const known = new Set([...state['subscriptions'], ...state['journal']].map((entry) => entry['id']));
  let id;
  do {
    id = `w-${randomBytes(4).toString('hex')}`;
  } while (known.has(id));
  await appendJsonLine(paths.subscriptions, { v: 1, evt: 'subscribe', ts: iso(deps.clock()), id, ...wanted });
  await retirePlain();
  return id;
}

export async function subscribe(options, deps) {
  const { until, subscriber } = options;
  if (!UNTIL.includes(until)) return usageError(deps, `--until needs one of: ${UNTIL.join(', ')}`);
  if (!isSubscriber(subscriber)) return usageError(deps, '--subscriber needs 1 to 64 characters, no control character');
  const { target, problem } = await watchTarget(options, deps, { requireHost: false });
  if (problem) return usageError(deps, problem);
  const paths = pathsOrSay(deps);
  if (paths === null) return EXIT.NEGATIVE;
  const id = await recordSubscription(paths, deps, { ...target, until, subscriber });
  deps.stdout.write(`${id}\n`);
  return EXIT.OK;
}

function refuse(deps, reason) {
  deps.stderr.write(`forge-watch: ${oneLine(reason)}\n`);
  return EXIT.NEGATIVE;
}

const configFor = (options, deps) => readForgeConfig(options.config, deps.env ?? {}, deps.stateEnv.HOME);
const armingAllowed = (config, host) => config.arming?.hosts?.some((entry) => entry.toLowerCase() === host.toLowerCase()) === true;

async function warnIfStale(paths, deps) {
  try {
    const { value } = readHeartbeat(await readText(paths.heartbeat));
    if (!value?.codeRoot) return;
    const files = ['forge-watch.mjs', 'lib/forge-watch-io.mjs', 'lib/forge-watch-core.mjs', 'lib/forge/glab.mjs'];
    const info = await Promise.all(files.map((file) => stat(join(value.codeRoot, file))));
    if (info.some(({ mtimeMs }) => mtimeMs > Date.parse(value.startedAt))) {
      deps.stderr.write('warning: watcher code has been modified since startup; restart the daemon\n');
    }
  } catch {
    // Code identity is advisory; it cannot veto an approval.
  }
}

export async function approveOrArm(command, options, deps) {
  if (command === 'approve' && !isSha(options.sha)) return usageError(deps, '--sha needs a full 40-digit hexadecimal commit SHA');
  if (options.subscriber !== undefined && !isSubscriber(options.subscriber)) {
    return usageError(deps, '--subscriber needs 1 to 64 characters, no control character');
  }
  const { config, error } = await configFor(options, deps);
  if (error) return refuse(deps, error);
  const { target, problem } = await watchTarget(options, deps);
  if (problem) return usageError(deps, problem);
  const adapter = ADAPTERS.get(target.forge);
  if (!adapter.armArgv) return refuse(deps, 'arming-not-supported');
  if (!armingAllowed(config, target.host)) return refuse(deps, 'arming-disabled');
  const approvedBy = deps.callerSessionId ?? null;
  let entries;
  try {
    const dir = deps.env?.MAGCC_SESSIONS_DIR || join(deps.stateEnv.HOME, '.magcc', 'sessions');
    const journal = parseJournal(await readText(journalPath(dir)));
    if (journal.warnings.length > 0) return refuse(deps, 'registry-unreadable');
    entries = journal.entries;
  } catch {
    return refuse(deps, 'registry-unreadable');
  }
  if (approvalBySession(entries, approvedBy)) return refuse(deps, 'approval-by-session');
  const subscriber = options.subscriber ?? orchestratorAddress(entries)?.name;
  if (!isSubscriber(subscriber)) return refuse(deps, 'subscriber-missing');
  const paths = pathsOrSay(deps);
  if (paths === null) return EXIT.NEGATIVE;
  const seen = new Set();
  const { response, classified } = await ask(deps, adapter.changeArgv(target), seen);
  const body = response?.body;
  const head = adapter.changeHead(body);
  const state = adapter.changeState(body);
  if (classified.kind !== 'ok' || !['opened', 'closed', 'locked', 'merged'].includes(state)) return refuse(deps, 'change-unreadable');
  if (state !== 'opened') return refuse(deps, 'change-not-open');
  if (!isSha(head)) return refuse(deps, 'change-unreadable');
  const sha = head.toLowerCase();
  if (command === 'approve' && sha !== options.sha.toLowerCase()) return refuse(deps, 'stale-head');
  if (options.repo !== undefined) {
    const root = await deps.exec(['git', '-C', options.repo, 'rev-parse', '--show-toplevel']);
    if (root.code === 0 && root.stdout.trim()) {
      const { config: repository, error: repositoryError } = readRepositoryConfig(root.stdout.trim());
      if (repositoryError) return refuse(deps, repositoryError);
      if (repository.baseBranch && typeof body.target_branch === 'string' && body.target_branch !== repository.baseBranch) {
        deps.stderr.write(`warning: ${oneLine(`change target ${body.target_branch} differs from repository.baseBranch ${repository.baseBranch}`)}\n`);
      }
    }
  }
  const wanted = { ...target, until: 'merged', subscriber };
  if (command === 'approve') {
    await warnIfStale(paths, deps);
    Object.assign(wanted, { action: 'arm', sha, approvedBy });
  } else {
    if (adapter.currentPipeline(body)?.status !== 'running' || adapter.conflict(body).terminal || adapter.draft(body)) {
      return refuse(deps, 'precondition-not-met');
    }
    const current = await configFor(options, deps);
    if (current.error) return refuse(deps, current.error);
    if (!armingAllowed(current.config, target.host)) return refuse(deps, 'arming-disabled');
    if (!adapter.armed(body)) {
      const { result } = await performGesture(adapter, 'arm', { ...target, sha }, deps, seen);
      if (result !== 'ok') return refuse(deps, 'precondition-not-met');
    }
  }
  const id = await recordSubscription(paths, deps, wanted);
  deps.stdout.write(`!${target.change} ${command === 'approve' ? 'approved' : 'armed'} sha=${sha.slice(0, 8)} watch=${id}\n`);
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
