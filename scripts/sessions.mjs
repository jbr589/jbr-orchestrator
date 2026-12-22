// sessions.mjs: the command line of the session tooling. It launches sessions in the background, keeps
// a journal of them, reports their state and closes them behind guards that fail closed. One command, `close-and-clean`,
// also removes the worktree and the local branch of a session that it closes.
//
//   node scripts/sessions.mjs launch --name N --plan P --worktree W --tier fast|standard|deep|apex --prompt-file F
//                                    [--add-dir D]... [--permission-mode M] [--harness H] [--confirm] [--json]
//   node scripts/sessions.mjs launch --proposal <id> --confirm [--json]
//   node scripts/sessions.mjs propose <the options of launch, except --confirm>
//   node scripts/sessions.mjs withdraw --proposal <id> [--json]
//   node scripts/sessions.mjs list [--json] [--harness H]
//   node scripts/sessions.mjs orchestrator [--json]  |  orchestrator --set --name N
//   node scripts/sessions.mjs verdict --name N --closable | --remaining | --pushed
//   node scripts/sessions.mjs assign --name N [--worktree W] [--branch B]
//   node scripts/sessions.mjs report --file F [--json]
//   node scripts/sessions.mjs reply --name N --file F [--json]
//   node scripts/sessions.mjs write --name N --file F [--wait] [--json]
//   node scripts/sessions.mjs deliver --id f-<16 hex> [--json]
//   node scripts/sessions.mjs questions [--all] [--json]
//   node scripts/sessions.mjs status [--json]
//   node scripts/sessions.mjs close <name> [--session-id S] [--check] [--json] [--base B] [--forge gh|glab|none]
//                                           [--work-pushed | --relieved-by <next> | --force --reason <text>]
//   node scripts/sessions.mjs close-batch [--confirm] [--json]
//   node scripts/sessions.mjs forced-closures [--since <date>] [--json]
//   node scripts/sessions.mjs fix --change <n> [--repo <path>] [--dry-run] [--json]
//   node scripts/sessions.mjs close-and-clean <name> [--session-id S] [--confirm] [--json] [--base B] [--forge gh|glab|none]
//   node scripts/sessions.mjs close-after-merge --change <n> [--repo <path>]
//
// Every command takes --dir <folder>: the folder of the registry is --dir, else MAGCC_SESSIONS_DIR, else
// ~/.magcc/sessions. Exit codes: 0 done, 1 refused or failed, 2 usage error.
//
// What each command writes. In the registry, the only file the tool ever writes is `journal.jsonl` in that
// folder (append only, one JSON line per event). The `<sessionId>.json` entries belong to the hooks: they are
// read here, never written. The one command that changes anything else is `close-and-clean --confirm`: it
// removes the linked worktree of the session and its local branch (see below); every other command deletes
// nothing, and no command ever deletes a branch of the remote.
//   launch    without --confirm it prints the command and writes nothing; with --confirm it starts the
//             session in the background and appends a `launched` line, which carries the number of the session
//             (`sessionNumber`, the `S<n>` address of the thread), its `harness` and, when the command runs inside a
//             session, `launcherSessionId`. The number is given under a lock and kept in `<state folder>/sessions/`
//             (`number.lock`, `number.high`): the registry folder never holds more than the journal and the hook entries
//   orchestrator --set   appends an `orchestrator` line (the address that sessions report to); without
//             --set it only reads that address
//   propose   freezes a launch (the prompt, the options) under `<state folder>/proposals/` and launches nothing; `launch --proposal`
//             replays the guards of `launch` at the go and launches the frozen prompt; `withdraw` retires a pending proposal
//   verdict   appends a `verdict` line (`closable`, `remaining` or `pushed`)
//   assign    appends an `assigned` line: a worktree or a branch that `close` must judge with the session
//   report    a session tells its launcher (else the orchestrator) that its work is done, blocked or in question: it reads a
//             file of fixed English labels (`Verdict:`, `MR:`, `SHA:`, `Integration:`, `Open points:`, `Detail:`), appends a
//             `report` line to the journal and one state line to the thread (`WAITING_CI`, `DONE`, `BLOCKED` or `QUESTION`),
//             and, for a `done` report of a change of its own repository, subscribes the orchestrator to the merge of the
//             change in the forge watcher. The sender is found, never typed. A refusal writes nothing
//   reply     the orchestrator answers a session: a MESSAGE of the thread for a Claude session (`PENDING:` when it has no armed
//             wait), one turn of the session for an OpenCode session
//   write     hands a brief to an OpenCode session as one turn of that session (`--wait` waits for the turn)
//   deliver   delivers a MESSAGE of the thread to each open, numbered OpenCode recipient (one turn each; idempotent)
//             A turn needs the `turnArgv` member of the adapter of the harness; without it the verbs refuse
//             `harness-not-supported` and write nothing. The adapter of OpenCode has one, but it needs a model that the verbs do not pass
//             yet: its turns are refused `invalid-turn`, also writing nothing. The turns, their slot files and their logs live in the state folder
//   questions lists the questions that the sessions of the tool asked their human and that nobody answered yet (with --all, the
//             answered ones too), newest first: the session name, the header of the question and its time. It reads the two
//             files that the question hooks write (`<state folder>/questions/asked.jsonl` and `answered.jsonl`) and the journal,
//             and writes nothing. Only the open sessions that the tool launched count, never the orchestrator. The questions of
//             an OpenCode session are not read: they need the adapter of that harness, which has no member for them yet
//   status    prints the state of every session and appends a `state` line for each launched session
//             whose state changed since the last line that recorded it
//   close     asks the guard; with --check it only answers and writes nothing; otherwise a refusal
//             appends a `close-refused` line, and an accepted close stops the session (the conversation
//             is kept, the worktree and the branches stay) and appends a `closed` line
//             The options `--work-pushed`, `--relieved-by <next>` and `--force --reason <text>` stop the session with a narrower guard and
//             delete nothing; the `closed` line then says how (`mode`) and what stays (`left`). `--force` lifts only `worktree-dirty`,
//             `other-work-not-integrated` and `attribution-doubtful`, and writes a `close-forced` line first (read by `forced-closures`)
//   close-batch   judges every open registered session with the guard of `close`; with --confirm it stops the closable ones
//   fix       sends the red pipeline of a change back to the worktree that `close --work-pushed` left on its branch (a session with a brief)
//   close-and-clean   a guard of its own (it asks for no verdict and no `done` plan, and lets an idle session
//             through). It runs `git fetch origin` first, with or without --confirm: the one thing it writes
//             without --confirm, remote refs. Without --confirm it then says what it would do and writes nothing
//             more. With --confirm, once the guard is green, in this order and never in parallel: it stops the
//             session when it occupies the worktree (working, blocked, idle, done or failed) and reads the list of the harness again for at most 15 seconds (still
//             alive, or the list unreadable: `stop-failed`, nothing is cleaned); appends a `closed` line;
//             removes the worktree (`git worktree remove`, never --force); deletes the local branch
//             (`git branch -d`, never -D); appends a `cleaned` line. The branch of the remote is never touched. A
//             gesture that fails ends the cleaning (`partial-cleanup`, exit 1). With --forge none (the default
//             for a local remote) no forge is asked: `change-open` and `change-not-merged` are not judged, and
//             the tip of the branch must be in origin/<base> (a squash merge is not recognised)
//   list      reads the entries and the journal; it writes nothing and starts no process but the
//             read-only listing of the harness (none at all with --harness none)
//
// What a session shows as in `list` (`display`):
//   ended    the entry says it ended
//   alive    the entry is open, a process answers, and it started at most 24 hours ago
//   unknown  anything else (open but nothing answers, too old, unreadable start time, status
//            outside open|ended). The age limit guards against a recycled pid.
// The process that answers is, first, the one the harness reports for the same `sessionId` (the entry and
// the harness are joined by session id, never by pid); when the harness cannot be asked, or does not list
// the session, it is the pid recorded in the entry. Reading the harness never prints a warning: a user
// without a harness gets the pid of the entry, in silence.
//
// Problems go to stderr as "warning: ..." lines and never change the exit code of `list`.
//
// Test overrides: MAGCC_SESSIONS_HARNESS_BIN replaces the binary of the harness and MAGCC_SESSIONS_SETTINGS
// the settings files that give the reference permission mode. With one of them set, `launch --confirm`,
// `close` (without --check) and `close-and-clean --confirm` refuse to act unless MAGCC_SESSIONS_TEST=1 is also set;
// the other commands read. With MAGCC_SESSIONS_TEST=1, three more overrides are honoured by `close-and-clean`:
// MAGCC_SESSIONS_TEST_STOP_WAIT_MS (the wait for a stopped session, in milliseconds), MAGCC_SESSIONS_TEST_PROC_DIR
// (a folder that stands for /proc) and MAGCC_SESSIONS_TEST_SELF_PID (the process that starts the chain of parents).
// MAGCC_SESSIONS_TEST_NUMBER_LOCK_WAIT_MS (the bounded wait of the number lock of `launch`, in milliseconds) counts in test mode too,
// and so does MAGCC_SESSIONS_TEST_ADAPTERS: the path of a module whose default export maps a harness id to an adapter; it replaces
// the adapter table for `reply`, `write` and `deliver`.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  appendFileSync, chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { isSafeExecutable, parseConfig, sessionsSchema } from './lib/config-core.mjs';
import { readSession } from './lib/harness/claude-code-transcript.mjs';
import { adapterFor } from './lib/harness/index.mjs';
import { attachArgv, CAPTURE_LINES_MAX, createRunner, resumeSelection, sameWindow } from './lib/runner/tmux.mjs';
import { runTerminal } from './lib/terminal/command.mjs';
import {
  LAUNCH_TIERS, PROMPT_MAX, STOP_WAIT_MS, addDirGuard, afterMergeChange, afterMergeDirtyPath, cleanGuard, closeBranches, closeCandidates, closeGuard, collectCommands, discoveryCommands,
  factsFromCollect, forgeFromRemote, hasProcessAncestor, isIntegrated, journalEvent, journalPath, judgeChanges, lastActiveStateTs, lastVerdict,
  latestTimestamp, orchestratorAddress, parentPid, parseJournal, parsePolicyOverlay, parseWorktreesPorcelain, permissionGuard, promptSuffix, readPolicy,
  reasonAdvice, reliefReasons, serializeLine, snapshot, splitForced, stateChanges, validBranchName, validatePrompt,
} from './lib/sessions-core.mjs';
import {
  PROPOSAL_ID_RE, batchText, changeFacts, fixAdvice, fixBrief, fixName, forcedClosures, forcedLine, jobIdOf, judgeFix, keptWorktree, lastChangeEvent, lockIsStale,
  mixedOptions, parseSince, proposalState, traceTail,
} from './lib/lifecycle-core.mjs';
import { deliveryRecipients, deliveryText, openTargets } from './lib/message-core.mjs';
import { parseLines, questionList } from './lib/questions-core.mjs';
import { parseReport, reportRecipient, reportSummary, subscriptionFor } from './lib/report-core.mjs';
import { scrub } from './lib/scrub-core.mjs';
import { lowerBoundText, parsePrices, taskCost } from './lib/task-cost-core.mjs';
import { ID_RE as THREAD_ID_RE, ThreadRefusal, buildLine, reportKind } from './lib/thread-core.mjs';
import { nextSessionNumber, orchestratorOf, resolveThreadSender, threadSessions } from './lib/thread-identity.mjs';
import {
  appendDelivery, appendLine, deliveryState, numberDirectory, readHighMark, readPresence, readThread, threadPaths, withNumberLock, writeHighMark,
} from './lib/thread-io.mjs';
import { classifyHttp, readEventLine, readHttpResponse, readJsonl, validateChange } from './lib/forge-watch-core.mjs';
import { readRepositoryConfig } from './lib/forge-config-io.mjs';
import { applyPlan, inspectTargets, readExclude, readToolSources } from './lib/provision-io.mjs';
import {
  baseMissingMessage, chooseBase, hookWiring, planProvision, provisionedFiles, provisionLines, SETTINGS_TARGET,
} from './lib/provision-core.mjs';
import { changeArgv as githubChangeArgv } from './lib/forge/gh.mjs';
import { changeArgv as gitlabChangeArgv } from './lib/forge/glab.mjs';
import { APP_FOLDER, stateRoot } from './lib/state-dir.mjs';
import { withTurnSlot } from './lib/turn-io.mjs';

const STALE_MS = 24 * 60 * 60 * 1000;
const STATUSES = ['open', 'ended'];
const ARTIFACT_TYPES = ['idea', 'plan', 'mr', 'worktree', 'branch', 'adr', 'board'];
const FORGES = ['gh', 'glab', 'none'];
const DEFAULT_HARNESS = 'claude-code';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));

const USAGE = `usage: node scripts/sessions.mjs <command> [options]

  launch --name N --plan P --worktree W --tier fast|standard|deep|apex --prompt-file F
         [--add-dir D]... [--permission-mode M] [--harness H] [--harness-option O]... [--confirm] [--json]
  launch --proposal <id> --confirm [--json]
  propose <the options of launch, except --confirm>
  withdraw --proposal <id> [--json]
  list [--json] [--harness H]
  orchestrator [--json]  |  orchestrator --set --name N
  verdict --name N --closable | --remaining | --pushed
  assign --name N [--worktree W] [--branch B]
  report --file F [--json]
  reply --name N --file F [--json]
  write --name N --file F [--wait] [--json]
  deliver --id f-<16 hex> [--json]
  questions [--all] [--json]
  status [--json]
  open --name N --launcher F
  view --name N [--lines N]
  resume [--name N | --all] [--confirm] [--json]
  attach
  close <name> [--session-id S] [--check] [--json] [--base B] [--forge gh|glab|none]
        [--work-pushed | --relieved-by <next> | --force --reason <text>]
  close-batch [--confirm] [--json]
  forced-closures [--since <date>] [--json]
  fix --change <n> [--repo <path>] [--dry-run] [--json]
  close-and-clean <name> [--session-id S] [--confirm] [--json] [--base B] [--forge gh|glab|none]
  close-after-merge --change <n> [--repo <path>]

Every command takes --dir <folder> (else MAGCC_SESSIONS_DIR, else ~/.magcc/sessions).
Every command takes --config <file> (else MAGCC_SESSIONS_CONFIG, else the user configuration).
`;

// ---------------------------------------------------------------------------------------------
// Environment: read here and nowhere else.

function readEnvironment() {
  const { env, pid: ownPid } = process;
  const {
    MAGCC_SESSIONS_DIR: dir,
    MAGCC_SESSIONS_CONFIG: configFile,
    XDG_CONFIG_HOME: xdgConfigHome,
    MAGCC_SESSIONS_HARNESS_BIN: harnessBin,
    MAGCC_SESSIONS_SETTINGS: settings,
    MAGCC_SESSIONS_TEST: testFlag,
    MAGCC_SESSIONS_TEST_STOP_WAIT_MS: stopWait,
    MAGCC_SESSIONS_TEST_PROC_DIR: procDir,
    MAGCC_SESSIONS_TEST_SELF_PID: selfPid,
    MAGCC_SESSIONS_TEST_ADAPTERS: testAdapters,
    CLAUDE_CODE_SESSION_ID: launcher,
  } = env;
  const testMode = testFlag === '1';
  // The three overrides of `close-and-clean` count in test mode only.
  const waitMs = Number(stopWait);
  const fakeSelf = Number(selfPid);
  const home = homedir();
  return {
    dir: dir || join(home, '.magcc', 'sessions'),
    home,
    configFile,
    configHome: xdgConfigHome && isAbsolute(xdgConfigHome) ? xdgConfigHome : join(home, '.config'),
    harnessBin: harnessBin || null,
    settings: settings || null,
    testMode,
    stopWaitMs: testMode && stopWait !== undefined && Number.isInteger(waitMs) && waitMs >= 0 ? waitMs : STOP_WAIT_MS,
    procDir: testMode && procDir ? procDir : '/proc',
    selfPid: testMode && selfPid !== undefined && Number.isInteger(fakeSelf) && fakeSelf > 0 ? fakeSelf : ownPid,
    launcherSessionId: launcher || null,
    testAdapters: testMode && testAdapters ? testAdapters : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Output. Everything printed on stdout goes through `out` in ONE write, so that a reader that closes
// the pipe early (`| head`) is told once and never gets a stack trace.

let stdoutClosed = false;
const DISPLAY_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Escape interpolated values, leaving line breaks from the template itself intact. */
function display(parts, ...values) {
  return String.raw({ raw: parts }, ...values.map((value) => String(value).replace(DISPLAY_CONTROL, '?')));
}

function out(text) {
  if (!stdoutClosed) process.stdout.write(text);
}

function err(text) {
  process.stderr.write(text.replace(DISPLAY_CONTROL, (char) => char === '\n' ? char : '?'));
}

function warn(message) {
  err(display`warning: ${message}\n`);
}

function onStdoutError(error) {
  const code = error && typeof error === 'object' ? error['code'] : undefined;
  if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END') {
    stdoutClosed = true;
    process.exitCode = 0;
    return;
  }
  throw error;
}

function printJson(value) {
  out(`${JSON.stringify(value, null, 2)}\n`);
}

class Usage extends Error {}

class Refusal extends Error {
  constructor(code, message) {
    super(message);
    this.refusal = code;
  }
}

class ConfigRefusal extends Error {
  constructor(file, key, reason) {
    super(display`config-refused: ${file}: ${key}: ${reason}`);
  }
}

/** Resolve and validate the entire sessions file before running a command. */
function loadSessionsConfig(ctx, flag) {
  const explicit = flag ?? (ctx.configFile || undefined);
  const file = explicit ?? join(ctx.configHome, APP_FOLDER, 'sessions.json');
  const refuse = (key, reason) => new ConfigRefusal(file, key, reason);
  const expand = (path) => path.startsWith('~/') ? join(ctx.home, path.slice(2)) : path;
  const utf8 = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let bytes;
  try {
    if (!statSync(file).isFile()) throw refuse('$', 'wrong-type');
    bytes = readFileSync(file);
  } catch (error) {
    if (error instanceof ConfigRefusal) throw error;
    if (error?.code === 'ENOENT' && explicit === undefined) return {};
    throw refuse('$', 'missing-file');
  }
  let text;
  try {
    text = utf8(bytes);
  } catch {
    throw refuse('$', 'wrong-type');
  }
  const parsed = parseConfig(text, sessionsSchema);
  if (!parsed.ok) throw refuse(parsed.error.path, parsed.error.reason);
  const { config } = parsed;
  const executable = (path, ...keyParts) => {
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      // Missing and unreadable executables are refused by the same check.
    }
    if (!isSafeExecutable(stat, process.getuid?.())) throw refuse(keyParts.join('.'), 'unsafe-command');
  };
  for (const [id, options] of Object.entries(config.harnesses ?? {})) {
    if (options.bin !== undefined) executable(options.bin, 'harnesses', id, 'bin');
  }
  const { open } = config.terminal ?? {};
  if (open) executable(open[0], 'terminal', 'open[0]');
  const statPath = (key) => {
    const path = expand(config[key]);
    try {
      return { path, stat: statSync(path) };
    } catch {
      throw refuse(key, 'missing-file');
    }
  };
  const readText = (key, maxBytes = Infinity) => {
    const { path, stat } = statPath(key);
    if (!stat.isFile()) throw refuse(key, 'wrong-type');
    if (stat.size > maxBytes) throw refuse(key, 'out-of-range');
    let data;
    try {
      data = readFileSync(path);
    } catch {
      throw refuse(key, 'missing-file');
    }
    if (data.length > maxBytes) throw refuse(key, 'out-of-range');
    try {
      return utf8(data);
    } catch {
      throw refuse(key, 'wrong-type');
    }
  };
  let { settingsRoot } = config;
  if (settingsRoot !== undefined) {
    const { path, stat } = statPath('settingsRoot');
    if (!stat.isDirectory()) throw refuse('settingsRoot', 'wrong-type');
    settingsRoot = path;
  }
  const overlay = config.modelPolicyOverlay === undefined
    ? undefined : parsePolicyOverlay(readText('modelPolicyOverlay'));
  if (overlay === null) throw refuse('modelPolicyOverlay', 'wrong-type');
  const extraPrompt = config.promptSuffixFile === undefined ? '' : readText('promptSuffixFile', 16 * 1024);
  if (extraPrompt.includes('\0')) throw refuse('promptSuffixFile', 'wrong-type');
  return { ...config, settingsRoot, overlay, extraPrompt };
}

/** Quoting of one argument for a shell: raw when safe, '...' otherwise, $'...' when it has a control character. */
function quote(text) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  if (!/[\u0000-\u001f\u007f]/.test(text)) return `'${text.replace(/'/g, `'\\''`)}'`;
  const body = text.replace(/[\\']/g, (c) => `\\${c}`).replace(/[\u0000-\u001f\u007f]/g, (c) => {
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (c === '\t') return '\\t';
    return `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
  return `$'${body}'`;
}

// ---------------------------------------------------------------------------------------------
// Sub-processes: ONE call point, an argv array, never a shell.

/** The command with the binary of the harness replaced by the test override, when there is one. */
function harnessArgv(ctx, argv) {
  const bin = ctx.harnessBin || ctx.config.harnesses?.[ctx.harnessId]?.bin;
  return bin ? [bin, ...argv.slice(1)] : argv;
}

function execute(ctx, argv, { cwd, timeoutMs = 60_000, harness = false } = {}) {
  const words = harness ? harnessArgv(ctx, argv) : argv;
  const { env: inherited } = process;
  const r = spawnSync(words[0], words.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...inherited, GIT_TERMINAL_PROMPT: '0' },
  });
  const failure = r['error'];
  return { code: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? (failure ? String(failure['message']) : '') };
}

const git = (ctx, args) => execute(ctx, ['git', ...args]);

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---------------------------------------------------------------------------------------------
// `list`: the entries written by the hooks

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * What an entry shows as: 'ended', 'alive' or 'unknown'. `alive` (only `true` counts) is the answer of the
 * process probe and `now` the clock in epoch milliseconds, both injected. A status outside open|ended gives
 * 'unknown' and a warning. Never throws.
 */
export function deriveDisplay(entry, { alive, now = new Date().getTime() } = {}) {
  try {
    const status = entry && typeof entry === 'object' ? entry['status'] : undefined;
    if (!STATUSES.includes(status)) {
      const id = entry && typeof entry === 'object' && typeof entry['sessionId'] === 'string' ? ` of session ${entry['sessionId']}` : '';
      warn(`status ${JSON.stringify(status) ?? 'undefined'}${id} is not open or ended, shown as unknown`);
      return 'unknown';
    }
    if (status === 'ended') return 'ended';
    if (alive !== true) return 'unknown';
    const startedAt = entry['startedAt'];
    if (typeof startedAt !== 'string') return 'unknown';
    const started = Date.parse(startedAt);
    if (!Number.isFinite(started)) return 'unknown';
    return now - started > STALE_MS ? 'unknown' : 'alive';
  } catch {
    return 'unknown';
  }
}

/** The valid artifacts of an entry; the others are discarded, one warning each. */
function cleanArtifacts(raw, sessionId) {
  if (!Array.isArray(raw)) return [];
  const kept = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      warn(`session ${sessionId}: an artifact is not an object, discarded`);
      continue;
    }
    const { type, ref, at } = item;
    if (typeof type !== 'string' || !ARTIFACT_TYPES.includes(type)) {
      warn(`session ${sessionId}: artifact type "${type}" is outside the vocabulary, discarded`);
    } else if (typeof ref !== 'string' || ref === '') {
      warn(`session ${sessionId}: artifact "${type}" has no usable ref, discarded`);
    } else if (typeof at !== 'string') {
      warn(`session ${sessionId}: artifact "${type}" has no usable time, discarded`);
    } else {
      kept.push({ type, ref, at });
    }
  }
  return kept;
}

const textOrNull = (value) => (typeof value === 'string' ? value : null);

/**
 * The pids that can vouch for an entry, in order: the one the harness reports for the SAME session id (when
 * the harness was asked and lists it), then the one recorded in the entry.
 */
function candidatePids(sessionId, entryPid, liveSessions) {
  const listed = Array.isArray(liveSessions) ? liveSessions.find((session) => session['sessionId'] === sessionId) : undefined;
  return [listed ? listed['pid'] : null, entryPid];
}

function describeEntry(entry, { now, isAlive, liveSessions }) {
  const { sessionId, status, pid, cwd, startedAt, endedAt, artifacts } = entry;
  const knownPid = Number.isInteger(pid) ? pid : null;
  const alive = status === 'open'
    && candidatePids(sessionId, knownPid, liveSessions).some((candidate) => Number.isInteger(candidate) && candidate > 0 && isAlive(candidate) === true);
  return {
    sessionId,
    status: status ?? null,
    display: deriveDisplay(entry, { alive, now }),
    pid: knownPid,
    cwd: textOrNull(cwd),
    startedAt: textOrNull(startedAt),
    endedAt: textOrNull(endedAt),
    artifacts: cleanArtifacts(artifacts, sessionId),
  };
}

/** Alive first, then newest start first (an unreadable start last), then by session id. */
function compareSessions(a, b) {
  const aliveA = a.display === 'alive';
  const aliveB = b.display === 'alive';
  if (aliveA !== aliveB) return aliveA ? -1 : 1;
  const timeA = Date.parse(a.startedAt);
  const timeB = Date.parse(b.startedAt);
  const okA = Number.isFinite(timeA);
  const okB = Number.isFinite(timeB);
  if (okA && okB && timeA !== timeB) return timeB - timeA;
  if (okA !== okB) return okA ? -1 : 1;
  if (a.sessionId < b.sessionId) return -1;
  return a.sessionId > b.sessionId ? 1 : 0;
}

/**
 * Reads the folder and returns `{ dir, sessions }`; a missing folder gives no session. `liveSessions` is what
 * the harness reports (`[{ sessionId, pid, ... }]`), or `null` when it was not asked or could not be read.
 */
export function listSessions({
  dir = readEnvironment().dir,
  now = new Date().getTime(),
  isAlive = probePid,
  liveSessions = null,
} = {}) {
  let names;
  try {
    names = readdirSync(dir).filter((file) => file.endsWith('.json')).sort();
  } catch {
    return { dir, sessions: [] };
  }
  const sessions = [];
  for (const file of names) {
    let entry;
    try {
      entry = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch {
      warn(`${file} is not readable JSON, ignored`);
      continue;
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      warn(`${file} is not a JSON object, ignored`);
      continue;
    }
    if (typeof entry['sessionId'] !== 'string' || entry['sessionId'] === '') {
      warn(`${file} has no sessionId, ignored`);
      continue;
    }
    sessions.push(describeEntry(entry, { now, isAlive, liveSessions }));
  }
  sessions.sort(compareSessions);
  return { dir, sessions };
}

function formatLine(session) {
  const count = session.artifacts.length;
  const suffix = count > 0 ? ` [${count} artifacts]` : '';
  return display`${session.display} ${session.sessionId} ${session.cwd ?? '-'}${suffix}`;
}

// ---------------------------------------------------------------------------------------------
// The journal and the harness

function readJournal(ctx, { quiet = false } = {}) {
  let text = '';
  try {
    text = readFileSync(journalPath(ctx.dir), 'utf8');
  } catch {
    // No journal yet: nothing was recorded.
  }
  const { entries, warnings } = parseJournal(text);
  if (!quiet) for (const line of warnings) err(display`${line}\n`);
  return entries;
}

/** The `<sessionId>.json` entries of the hooks: read only, and only `.json` files (never the journal). */
function readHookEntries(ctx) {
  let files = [];
  try {
    files = readdirSync(ctx.dir).filter((file) => file.endsWith('.json'));
  } catch {
    return [];
  }
  const entries = [];
  for (const file of files) {
    try {
      const entry = JSON.parse(readFileSync(join(ctx.dir, file), 'utf8'));
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) entries.push(entry);
    } catch {
      // An unreadable entry is ignored.
    }
  }
  return entries;
}

/** Appends ONE line to the journal, the only file the tool writes. Returns the line, or `null` when it was dropped. */
function appendEvent(ctx, fields) {
  const { line, warnings } = journalEvent(fields, { now: new Date() });
  for (const text of warnings) err(display`${text}\n`);
  if (!line) return null;
  mkdirSync(ctx.dir, { recursive: true, mode: 0o700 });
  appendFileSync(journalPath(ctx.dir), serializeLine(line), { encoding: 'utf8', mode: 0o600 });
  return line;
}

/**
 * Appends the `launched` line of a session with its number. The journal is read again, the number is worked out, the line is
 * appended and the high mark is written, all under the number lock (a leaf lock: nothing else is taken, no process is started).
 * A lock that stays taken is refused after the session was started: the message says that the session runs unrecorded.
 */
function appendLaunched(ctx, fields) {
  const directory = numberDirectory(process.env);
  try {
    return withNumberLock(directory, () => {
      const number = nextSessionNumber(readJournal(ctx, { quiet: true }), readHighMark(directory));
      const line = appendEvent(ctx, { ...fields, sessionNumber: number });
      if (line) writeHighMark(directory, number);
      return line;
    }, { env: process.env });
  } catch (error) {
    if (error instanceof ThreadRefusal) throw new Refusal(error.code, `${error.message}; the session was started but no line was recorded: it runs unregistered`);
    throw error;
  }
}

/**
 * What the harness lists: `{ readable, sessions }`. Without an adapter, or when the answer is not a JSON list,
 * it is unreadable (and nothing is then recorded from it). `quiet` keeps the warnings back (`list`).
 */
function readLive(ctx, adapter, { quiet = false, journal } = {}) {
  const unreadable = { readable: false, sessions: [] };
  if (adapter?.parseEvents) return readOpenCodeActivity(ctx, adapter, { quiet, journal });
  if (!adapter?.listArgv) return unreadable;
  const r = execute(ctx, adapter.listArgv(), { harness: true, timeoutMs: 30_000 });
  if (r.code !== 0) {
    if (!quiet) warn(`the session list of the harness cannot be read (exit ${r.code})`);
    return unreadable;
  }
  let data;
  try {
    data = JSON.parse(r.out);
  } catch {
    data = null;
  }
  if (!Array.isArray(data)) {
    if (!quiet) warn('the session list of the harness is not a list');
    return unreadable;
  }
  const { sessions, warnings } = adapter.parseSessions(r.out);
  if (!quiet) for (const line of warnings) err(display`${line}\n`);
  return { readable: true, sessions };
}

/** A tmux runner whose per-window launch files live under the tool's state folder. */
function makeRunner(ctx, config) {
  return createRunner(config, { launchDir: join(stateRoot({ ...process.env, HOME: ctx.home }), 'tmux-launch') });
}

function openCodeJournal(ctx) {
  return join(stateRoot({ ...process.env, HOME: ctx.home }), 'harness', 'opencode-events.jsonl');
}

function readOpenCodeActivity(ctx, adapter, { quiet, journal }) {
  let text = '';
  let readable = true;
  try {
    text = readFileSync(openCodeJournal(ctx), 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      readable = false;
      if (!quiet) err('WARN: cannot read the OpenCode events journal\n');
    }
  }
  const { entries, warnings } = adapter.parseEvents(text, { titles: ctx.config.harnesses?.[adapter.id]?.titles });
  if (!quiet) for (const warning of warnings) err(`${warning}\n`);
  const states = adapter.activityBySession(entries);
  const launched = (journal ?? readJournal(ctx)).filter((line) => line.event === 'launched' && line.harness === adapter.id && line.sessionId);
  const sessions = launched.map(({ name, sessionId, worktree }) => {
    const alive = adapter.isAlive(sessionId, { procDir: ctx.procDir, bin: ctx.config.harnesses?.[adapter.id]?.bin });
    const state = states.get(sessionId) ?? (alive === true ? 'working' : 'unknown');
    return { name, sessionId, ref: sessionId, cwd: worktree, pid: null, state };
  });
  return { readable, sessions };
}

/** The snapshot of the journal, the hook entries and the live sessions; the state changes are recorded on demand. */
function photograph(ctx, adapter, { record }) {
  const entries = readJournal(ctx);
  const live = readLive(ctx, adapter, { journal: entries });
  const hookEntries = readHookEntries(ctx);
  const snap = snapshot(entries, hookEntries, live.sessions, { now: new Date() });
  if (live.readable && record) {
    for (const change of stateChanges(entries, snap)) appendEvent(ctx, { event: 'state', ...change });
  }
  return { snap, entries, live, hookEntries };
}

function adapterOf(values) {
  const { harness } = values;
  return adapterFor(harness ?? DEFAULT_HARNESS);
}

/** An adapter is required by the commands that act on the harness: a harness without one is refused. */
function requireAdapter(values) {
  const adapter = adapterOf(values);
  if (adapter) return adapter;
  const { harness } = values;
  throw new Refusal('no-adapter', `there is no adapter for the harness "${harness}"`);
}

// ---------------------------------------------------------------------------------------------
// launch

const inside = (child, base) => {
  const rel = relative(base, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const realOrRaw = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** A linked worktree of a git repository, given as an absolute path: `{ worktree, repo }`, or a refusal. */
function resolveWorktree(ctx, value) {
  const refuse = (message) => new Refusal('invalid-worktree', message);
  if (!isAbsolute(value)) throw refuse('--worktree must be an absolute path');
  let real;
  try {
    real = realpathSync(value);
    if (!statSync(real).isDirectory()) throw new Error('not a folder');
  } catch {
    throw refuse(`--worktree is not an existing folder (${value})`);
  }
  const probe = git(ctx, ['-C', real, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir', '--show-toplevel']);
  const [commonDir, gitDir, topLevel] = probe.out.split('\n').map((line) => line.trim());
  if (probe.code !== 0 || !commonDir || !gitDir || !topLevel) throw refuse(`--worktree is not a git worktree (${value})`);
  if (realOrRaw(topLevel) !== real) throw refuse('--worktree must be the top folder of a worktree');
  if (realOrRaw(gitDir) === realOrRaw(commonDir)) throw refuse('--worktree is the main worktree of its repository: a session works in a linked worktree');
  if (basename(commonDir) !== '.git') throw refuse('the repository of --worktree has no main worktree');
  return { worktree: real, repo: realOrRaw(dirname(commonDir)) };
}

/** The `permissions.defaultMode` of the CALLER (the settings of the tool, never those of the target worktree), or `null`. */
function referenceMode(ctx, adapter) {
  const files = ctx.settings ? ctx.settings.split(delimiter).filter(Boolean)
    : adapter.permissionFiles?.(ctx.config.settingsRoot ?? TOOL_ROOT) ?? [];
  let mode = null;
  for (const file of files) {
    try {
      const found = JSON.parse(readFileSync(file, 'utf8'))?.permissions?.defaultMode;
      if (typeof found === 'string' && found !== '') mode = found;
    } catch {
      // Absent or unreadable: without effect.
    }
  }
  return mode;
}

/** The worktrees of the repository, as real paths (a worktree gone from the disk is left out). */
function repoWorktrees(ctx, repo) {
  const listed = execute(ctx, discoveryCommands({ repo }).find((command) => command['key'] === 'worktrees')['argv']);
  if (listed.code !== 0) return null;
  const found = [];
  for (const { path, branch } of parseWorktreesPorcelain(listed.out)) {
    try {
      found.push({ path: realpathSync(path), branch });
    } catch {
      // Gone from the disk: nothing to look at.
    }
  }
  return found;
}

function checkAddDirs(ctx, requested, repo) {
  if (requested.length === 0) return [];
  const dirs = [];
  const missing = [];
  for (const dir of requested) {
    if (!isAbsolute(dir)) {
      dirs.push(dir);
      continue;
    }
    try {
      dirs.push(realpathSync(dir));
    } catch {
      missing.push(`add-dir ${JSON.stringify(dir)}: folder not found`);
    }
  }
  if (missing.length > 0) throw new Refusal('add-dir-refused', missing.join('; '));
  const worktrees = repoWorktrees(ctx, repo);
  const guard = addDirGuard(dirs, worktrees === null ? [] : Array.from(worktrees, (item) => item['path']));
  if (!guard.ok) throw new Refusal('add-dir-refused', guard.refusals.join('; '));
  return guard.dirs;
}

function resolveModel(adapter, tier, overlay) {
  if (!LAUNCH_TIERS.includes(tier)) throw new Refusal('invalid-tier', `tier ${JSON.stringify(tier)} is not one of ${LAUNCH_TIERS.join('|')}`);
  let text = null;
  try {
    text = readFileSync(join(TOOL_ROOT, 'setup', 'model-policy.toml'), 'utf8');
  } catch {
    // Reported by readPolicy.
  }
  const policy = readPolicy(text, { provider: adapter.provider, tier, overlay });
  for (const line of policy.warnings) err(display`${line}\n`);
  if (!policy.ok) throw new Refusal('model-unresolved', policy.reason);
  return { model: policy.model, effort: policy.effort };
}

function requireTestedVersion(ctx, adapter) {
  if (!adapter.testedVersions) return;
  const version = execute(ctx, [adapter.id, '--version'], { harness: true, timeoutMs: 5000 });
  const proved = version.out.trim().replace(/^opencode v/, '');
  if (version.code !== 0 || !adapter.testedVersions.includes(proved)) {
    throw new Refusal('untested-version', `tmux requires a tested ${adapter.id} version: ${adapter.testedVersions.join(', ')}`);
  }
}

function createOpenCodeSession(ctx, adapter, { sessionId, name, worktree, deniedTools }) {
  const argv = adapter.createSessionArgv({ sessionId, name, cwd: worktree, deniedTools });
  const result = execute(ctx, argv, { cwd: worktree, harness: true, timeoutMs: 30_000 });
  let created;
  try { created = JSON.parse(result.out)?.data; } catch { /* Handled by the identity check below. */ }
  const expected = JSON.parse(argv.at(-1)).permissions;
  if (result.code !== 0 || created?.id !== sessionId || created.title !== name || created.location?.directory !== worktree
    || !Array.isArray(created.permissions) || created.permissions.length !== expected.length
    || !expected.every((rule, index) => {
      const actual = created.permissions[index];
      return actual?.action === rule.action && actual.resource === rule.resource && actual.effect === rule.effect;
    })) {
    throw new Refusal('session-create-failed', 'OpenCode did not confirm the requested session and permissions');
  }
}

/**
 * The provisioning of a linked worktree of a repository that is not the tool's own (see `provision-core.mjs`): what
 * `launch` would copy and exclude, or a refusal. `null` when there is nothing to do (another harness, or the tool's own
 * repository, which carries its commands and hooks already). Reads only; `apply()` writes.
 */
function prepareProvision(ctx, adapter, worktree) {
  if (adapter.id !== 'claude-code') return null;
  const common = (folder) => {
    const probe = git(ctx, ['-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
    return probe.code === 0 && isAbsolute(probe.out.trim()) ? realOrRaw(probe.out.trim()) : null;
  };
  const commonDir = common(worktree);
  if (commonDir === null) {
    warn('provisioning is skipped: the git directory of the worktree cannot be read, so the commands and hooks of the tool are not provisioned');
    return null;
  }
  if (commonDir === common(TOOL_ROOT)) return null;

  const sources = readToolSources(TOOL_ROOT);
  const listed = provisionedFiles(sources.relatives);
  const want = new Map(listed.files.map((path) => [path, sources.contents.get(path.slice('.claude/'.length))]));
  const warnings = [...sources.warnings, ...listed.warnings];
  const wiring = sources.settingsText === null
    ? { text: null, warnings: ['the tool has no .claude/settings.json: no hook is wired'] }
    : hookWiring(sources.settingsText, listed.files.filter((path) => path.startsWith('.claude/hooks/')));
  warnings.push(...wiring.warnings);
  if (wiring.text !== null) want.set(SETTINGS_TARGET, Buffer.from(wiring.text));
  const files = [...want.keys()].sort();
  if (files.length === 0) return { plan: { status: 'unchanged' }, warnings, lines: () => [], apply: () => [] };

  const tracked = git(ctx, ['--literal-pathspecs', '-C', worktree, 'ls-files', '-z', '--', ...files]);
  if (tracked.code !== 0) throw new Refusal('provision-refused', 'the files tracked by the worktree cannot be listed: nothing was provisioned');
  const exclude = readExclude(commonDir);
  if (exclude.problem) throw new Refusal('provision-refused', display`${exclude.problem}: nothing was provisioned`);
  const plan = planProvision({
    files,
    facts: inspectTargets(worktree, files, want, new Set(tracked.out.split('\0').filter(Boolean))),
    excludeText: exclude.text,
  });
  if (plan.status === 'refused') {
    const named = plan.refusals.map(({ path, reason }) => `${path} (${reason})`).join(', ');
    throw new Refusal('provision-refused', display`refusing to write ${named}: nothing was provisioned and nothing was launched`);
  }
  return {
    plan,
    warnings,
    lines: (confirmed) => provisionLines(plan, { confirmed, excludeFile: exclude.file }),
    apply() {
      if (plan.status !== 'provisioned') return { written: [], same: [], differing: [] };
      try {
        return applyPlan({ worktree, plan, want, exclude });
      } catch (error) {
        throw new Refusal('provision-failed', display`cannot provision ${error instanceof Error ? error.message : String(error)}: nothing was launched`);
      }
    },
  };
}

/**
 * Everything that `launch` decides before it writes or starts anything: the guards, the prompt, the model, the command, the name.
 * `frozen` (`{ bytes }`) replaces the prompt file: a proposal launches the copy that it froze. Returns the facts of the launch, or
 * `{ exit }` when the test overrides refuse it. Reads only; `propose` stops here, `launch` goes on with `runLaunch`.
 */
function prepareLaunch(ctx, values, { frozen = null } = {}) {
  const {
    name, plan, worktree: worktreeArg, tier, 'prompt-file': promptFile, 'add-dir': addDirsArg, 'permission-mode': modeArg, confirm, json,
    'harness-option': harnessOptions = [],
  } = values;
  const missing = ['name', 'plan', 'worktree', 'tier', ...(frozen ? [] : ['prompt-file'])].filter((key) => !values[key]);
  if (missing.length > 0) throw new Usage(`launch: missing option(s): ${Array.from(missing, (key) => `--${key}`).join(', ')}`);
  if (!NAME_RE.test(name)) throw new Refusal('invalid-name', `a name is 1 to 64 characters of letters, digits, dot, dash and underscore, starting with a letter or a digit (${NAME_RE})`);
  const adapter = requireAdapter(values);
  const tmux = ctx.config.runner === 'tmux' ? requireTmux(ctx) : null;
  for (const option of harnessOptions) {
    if (!adapter.harnessOptions.includes(option)) {
      throw new Refusal('invalid-harness-option', `${adapter.id} does not support ${JSON.stringify(option)}`);
    }
  }
  if (!adapter.permissionFiles && (modeArg !== undefined || addDirsArg?.length)) {
    throw new Refusal('invalid-harness-option', `${adapter.id} does not support --permission-mode or --add-dir`);
  }

  const { worktree, repo } = resolveWorktree(ctx, worktreeArg);
  if (ctx.config.worktreeRoot !== undefined) {
    const home = realOrRaw(ctx.home);
    let root;
    try {
      root = realpathSync(join(home, ctx.config.worktreeRoot));
    } catch {
      throw new Refusal('invalid-worktree', 'configured worktreeRoot cannot be resolved');
    }
    if (!inside(root, home) || !inside(worktree, root)) {
      throw new Refusal('invalid-worktree', '--worktree must be inside the configured worktreeRoot under the home directory');
    }
  }

  let planReal;
  try {
    planReal = realpathSync(isAbsolute(plan) ? plan : resolve(worktree, plan));
  } catch {
    planReal = null;
  }
  if (planReal === null || !planReal.endsWith('.agent.md') || !inside(planReal, worktree) || !statSync(planReal).isFile()) {
    throw new Refusal('invalid-plan', `--plan must be an existing .agent.md file inside the worktree (${plan})`);
  }

  let bytes;
  if (frozen) bytes = frozen.bytes;
  else {
    try {
      bytes = readFileSync(resolve(promptFile));
    } catch {
      throw new Refusal('prompt-unreadable', `--prompt-file cannot be read (${promptFile})`);
    }
  }
  const text = bytes.toString('utf8');
  if (text.trim() === '') throw new Refusal('prompt-empty', '--prompt-file is empty');
  const extra = ctx.config.extraPrompt ? `\n${ctx.config.extraPrompt}` : '';
  const suffix = adapter.promptSuffix ?? promptSuffix;
  const prompt = `${text.trimEnd()}${suffix({ toolPath: TOOL_ROOT, name })}${extra}`;
  const promptCheck = validatePrompt(prompt);
  if (!promptCheck.ok) {
    throw new Refusal(promptCheck.reason, promptCheck.reason === 'prompt-invalid'
      ? '--prompt-file has a NUL byte'
      : `the final prompt (text plus instructions) is over the limit of one argument (${PROMPT_MAX} bytes)`);
  }

  const addDirs = checkAddDirs(ctx, addDirsArg ?? [], repo);
  const mode = permissionGuard(modeArg, referenceMode(ctx, adapter));
  if (!mode.ok) throw new Refusal('permission-refused', mode.reason);
  const { model, effort } = resolveModel(adapter, tier, ctx.config.overlay);

  let argv;
  let sessionId;
  try {
    sessionId = adapter.sessionIdFromSlug ? adapter.sessionIdFromSlug(name) : undefined;
    argv = adapter.launchArgv({
      sessionId, name, model: sessionId && !model.includes('/') ? `${adapter.provider}/${model}` : model,
      effort, permissionMode: mode.mode, addDirs, prompt, harnessOptions, interactive: tmux !== null,
      deniedTools: ctx.config.harnesses?.[adapter.id]?.deniedTools,
    });
  } catch (error) {
    throw new Refusal('invalid-launch', String(error['message']));
  }
  const command = `cd ${quote(worktree)} && ${Array.from(harnessArgv(ctx, argv), quote).join(' ')}`;
  const summary = { name, plan: planReal, worktree, tier, model, effort, permissionMode: mode.mode, addDirs };

  if (confirm && ctx.overrideActive && !ctx.testMode) {
    err('Refused: a test override is set (MAGCC_SESSIONS_HARNESS_BIN or MAGCC_SESSIONS_SETTINGS) and MAGCC_SESSIONS_TEST=1 is not: nothing was launched or written.\n');
    err(display`The command that was prepared, to run by hand:\n${command}\n`);
    return { exit: 1 };
  }

  const entries = readJournal(ctx);
  const live = readLive(ctx, adapter, { journal: entries });
  const known = snapshot(entries, [], live.sessions, { now: new Date() }).sessions;
  const taken = live.sessions.some((session) => session['name'] === name)
    || known.some((session) => session['name'] === name && session['state'] !== 'closed' && !session['unmanaged'])
    || (sessionId && entries.some((row) => row.event === 'launched' && row.sessionId === sessionId));
  if (taken) throw new Refusal('name-taken', `a session named "${name}" already exists`);
  if (confirm && !live.readable) throw new Refusal('harness-unreadable', 'cannot check that the name is free (the session list of the harness is unreadable)');
  if (!orchestratorAddress(entries)) {
    if (confirm) throw new Refusal('orchestrator-not-set', 'no orchestrator address: run "orchestrator --set --name <name>" first, or the reports would have no recipient');
    warn('no orchestrator address set: run "orchestrator --set --name <name>" before --confirm');
  }

  const provisioning = prepareProvision(ctx, adapter, worktree);
  return {
    adapter, tmux, name, worktree, repo, planReal, bytes, tier, model, effort, mode, addDirs, harnessOptions, argv, sessionId, command, summary,
    provisioning, permissionMode: modeArg,
  };
}

async function cmdLaunch(ctx, values) {
  if (values.proposal !== undefined) return cmdLaunchProposal(ctx, values);
  const prepared = prepareLaunch(ctx, values);
  if (prepared.exit !== undefined) return prepared.exit;
  return runLaunch(ctx, values, prepared);
}

/** The second half of `launch`: prints the command, or (with --confirm) provisions, starts the session and records it. */
async function runLaunch(ctx, values, prepared, { proposal } = {}) {
  const { confirm, json } = values;
  const { adapter, tmux, name, worktree, repo, planReal, argv, command, summary, provisioning } = prepared;
  let { sessionId } = prepared;
  if (!confirm) {
    for (const line of [...(provisioning?.warnings ?? []).map((text) => `warning: ${text}`), ...(provisioning?.lines(false) ?? [])]) err(display`${line}\n`);
    if (json) printJson({ confirmed: false, ...summary, command });
    else out(display`${command}\n`);
    return 0;
  }
  if (provisioning) {
    const applied = provisioning.apply();
    const raced = applied.differing.map((path) => `warning: ${path} appeared during the launch and is not the tool's file: it is not overwritten`);
    for (const line of [...provisioning.warnings.map((text) => `warning: ${text}`), ...provisioning.lines(true), ...raced]) err(display`${line}\n`);
  }

  if (tmux || adapter.superviseTurn) {
    const launched = { event: 'launched', harness: adapter.id, name, plan: planReal, repo, worktree, state: 'working', proposal };
    const runner = tmux && makeRunner(ctx, tmux);
    runner?.prepareLaunch();
    if (adapter.superviseTurn) {
      Object.assign(launched, { ref: sessionId, sessionId });
      if (tmux) requireTestedVersion(ctx, adapter);
      const journal = openCodeJournal(ctx);
      const deniedTools = ctx.config.harnesses?.[adapter.id]?.deniedTools ?? [];
      createOpenCodeSession(ctx, adapter, { sessionId, name, worktree, deniedTools });
      if (!appendEvent(ctx, launched)) return 1;
      const child = adapter.superviseTurn({ argv: harnessArgv(ctx, argv), sessionId, cwd: worktree, journal, env: process.env });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
      if (runner) {
        const resume = harnessArgv(ctx, adapter.resumeArgv({ sessionId, cwd: worktree }));
        openRecordedWindow(ctx, runner, { ...launched, argv: resume, identityEnv: adapter.sessionEnv(sessionId) });
      }
    } else {
      sessionId = randomUUID();
      const interactive = [...argv.slice(0, 1), '--session-id', sessionId, ...argv.slice(1)];
      const { tmux: identity } = runner.openWindow({ name, cwd: worktree, argv: harnessArgv(ctx, interactive) });
      Object.assign(launched, { ref: sessionId.slice(0, 8), sessionId });
      if (!appendEvent(ctx, launched) || !appendEvent(ctx, { event: 'window', name, sessionId, tmux: identity })) return 1;
    }
    if (json) printJson({ confirmed: true, ...summary, ...(proposal ? { proposal } : {}), ref: launched.ref, sessionId });
    else out(display`Launched ${name} (${sessionId}). Follow it with "status --harness ${adapter.id}".\n`);
    return 0;
  }

  const run = execute(ctx, argv, { cwd: worktree, timeoutMs: 120_000, harness: true });
  if (run.code !== 0) {
    err(display`Launch failed (exit ${run.code}): ${(run.err || run.out).trim().split('\n')[0]}\n`);
    err(display`The command stays available to run by hand:\n${command}\n`);
    return 1;
  }
  const ref = adapter.parseLaunchOutput(`${run.out}\n${run.err}`);
  let found = null;
  for (let attempt = 0; attempt < 5 && ref; attempt++) {
    found = readLive(ctx, adapter, { quiet: true }).sessions.find((session) => session['ref'] === ref) ?? null;
    if (found) break;
    sleep(800);
  }
  if (!found) warn('the session was launched but the harness does not list it yet: recorded without a session id');
  const line = appendLaunched(ctx, {
    event: 'launched',
    name,
    ref: found?.['ref'] ?? ref ?? undefined,
    sessionId: found?.['sessionId'],
    pid: found?.['pid'] ?? undefined,
    plan: planReal,
    repo,
    worktree,
    state: found?.['state'] ?? 'working',
    harness: adapter.id,
    launcherSessionId: ctx.launcherSessionId ?? undefined,
    proposal,
  });
  if (!line) return 1;
  const shown = found?.['ref'] ?? ref;
  if (json) printJson({ confirmed: true, ...summary, ...(proposal ? { proposal } : {}), ref: shown ?? null, sessionId: found?.['sessionId'] ?? null, sessionNumber: line['sessionNumber'] });
  else out(display`Launched ${name} (${shown ?? 'short id unknown'}). Follow it with "status"; close it with "close ${name}".\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// proposals: a launch that waits for a go
//
//   <state>/proposals/<id>.md     the exact bytes of the prompt file (0600; the folder is 0700)
//   <state>/proposals/<id>.json   the record: what `launch` needs to replay its guards at the go
//   <state>/proposals/<id>.lock   exists only while a launch or a withdrawal of the proposal runs (created O_EXCL)
// The journal knows a proposal by one line only: `proposal-withdrawn`, or the `launched` line that carries its id.

const proposalsDir = (ctx) => join(stateRoot({ ...process.env, HOME: ctx.home }), 'proposals');
const proposalPath = (ctx, id, extension) => join(proposalsDir(ctx), `${id}.${extension}`);

const REFUSED_PROPOSAL_STATE = { withdrawn: 'proposal-withdrawn', launched: 'proposal-launched' };

function proposalId(value) {
  if (typeof value !== 'string' || !PROPOSAL_ID_RE.test(value)) throw new Refusal('proposal-unknown', 'a proposal id is p-<8 hex>');
  return value;
}

/** The record of a proposal, or the refusal `proposal-unknown`. */
function readProposalRecord(ctx, id) {
  let record;
  try {
    record = JSON.parse(readFileSync(proposalPath(ctx, id, 'json'), 'utf8'));
  } catch {
    throw new Refusal('proposal-unknown', `no proposal "${id}"`);
  }
  const fields = ['name', 'plan', 'worktree', 'tier', 'harness', 'promptSha256'];
  if (!record || typeof record !== 'object' || record.id !== id || !fields.every((key) => typeof record[key] === 'string' && record[key] !== '')
    || !NAME_RE.test(record.name) || !Number.isInteger(record.promptBytes) || !/^[0-9a-f]{64}$/.test(record.promptSha256)) {
    throw new Refusal('proposal-unknown', `the record of proposal "${id}" is unreadable`);
  }
  return record;
}

/** The record of a proposal that is still waiting for a go: a withdrawn or a launched one is refused with its own code. */
function requirePending(ctx, id) {
  const record = readProposalRecord(ctx, id);
  const state = proposalState(readJournal(ctx, { quiet: true }), id);
  if (state !== 'pending') throw new Refusal(REFUSED_PROPOSAL_STATE[state], `proposal "${id}" is ${state}`);
  return record;
}

/** Is the process named by a lock file alive? */
function lockOwnerAlive(lock) {
  try {
    return probePid(JSON.parse(readFileSync(lock, 'utf8')).pid);
  } catch {
    return false;
  }
}

/** Takes the lock of a proposal (O_EXCL, with the pid and the time written on the same descriptor); a lock that is held is `proposal-in-progress`. */
function takeProposalLock(ctx, id) {
  const lock = proposalPath(ctx, id, 'lock');
  const held = new Refusal('proposal-in-progress', `proposal "${id}" is being launched or withdrawn`);
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      let judged;
      try {
        judged = readFileSync(lock, 'utf8');
        stale = lockIsStale({ content: judged, mtimeMs: statSync(lock).mtimeMs, now: Date.now(), pidAlive: lockOwnerAlive(lock) });
      } catch {
        // The lock went away between the two calls: take it on the next round.
        continue;
      }
      if (!stale) throw held;
      // Taking over is atomic: the stale lock is renamed to a name that only this process uses, so that two takers never both remove
      // "the" lock (the second would remove the fresh lock of the first). What was moved is checked: not the lock that was judged
      // stale means that a launch took the lock in between, and that lock is given back.
      const grave = `${lock}.${process.pid}.${randomBytes(4).toString('hex')}.stale`;
      try {
        renameSync(lock, grave);
      } catch {
        continue;
      }
      let moved = null;
      try {
        moved = readFileSync(grave, 'utf8');
      } catch { /* Unreadable: not the stale lock. */ }
      if (moved !== judged) {
        try {
          linkSync(grave, lock);
        } catch { /* Someone holds the name again: the lock that was moved is gone with its launch, which has the lock it took. */ }
        rmSync(grave, { force: true });
        throw held;
      }
      rmSync(grave, { force: true });
      continue;
    }
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }));
    } catch (error) {
      closeSync(fd);
      rmSync(lock, { force: true });
      throw error;
    }
    closeSync(fd);
    return lock;
  }
  throw held;
}

/** The frozen prompt: read once, never through a link; its size and its digest must be those of the record. */
function readFrozenCopy(ctx, id, record) {
  let bytes;
  try {
    const fd = openSync(proposalPath(ctx, id, 'md'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) throw new Error('not a file');
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Refusal('proposal-modified', `the copy of the prompt of "${id}" is missing or unreadable`);
  }
  if (bytes.length !== record.promptBytes || createHash('sha256').update(bytes).digest('hex') !== record.promptSha256) {
    throw new Refusal('proposal-modified', `the copy of the prompt of "${id}" changed since the proposal`);
  }
  return bytes;
}

function cmdPropose(ctx, values) {
  if (values.confirm) throw new Usage('propose: --confirm does not exist here (the go is a human gesture: launch --proposal <id> --confirm)');
  if (values.proposal !== undefined) throw new Usage('propose: --proposal does not exist here');
  const prepared = prepareLaunch(ctx, { ...values, confirm: undefined, json: undefined });
  if (prepared.exit !== undefined) return prepared.exit;
  const { name, planReal, worktree, tier, bytes, addDirs, harnessOptions, adapter, permissionMode, summary } = prepared;

  const dir = proposalsDir(ctx);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const entries = readJournal(ctx, { quiet: true });
  let id = null;
  for (let attempt = 0; attempt < 16 && id === null; attempt++) {
    const candidate = `p-${randomBytes(4).toString('hex')}`;
    if (entries.some((line) => line['proposal'] === candidate)) continue;
    try {
      writeFileSync(proposalPath(ctx, candidate, 'md'), bytes, { flag: 'wx', mode: 0o600 });
      id = candidate;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  if (id === null) throw new Error('no free proposal id');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const record = {
    schema: 1, id, ts: new Date().toISOString(), name, plan: planReal, worktree, tier, harness: adapter.id, addDirs, harnessOptions,
    permissionMode: permissionMode ?? null, promptSha256: sha, promptBytes: bytes.length, proposedBy: ctx.launcherSessionId ?? null,
  };
  try {
    writeFileSync(proposalPath(ctx, id, 'json'), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    rmSync(proposalPath(ctx, id, 'md'), { force: true });
    throw error;
  }
  if (values.json) printJson({ proposal: id, ...summary, promptSha256: sha, promptBytes: bytes.length });
  else {
    out(display`Proposal ${id} recorded (nothing was launched): ${name}.\n`);
    out(display`The go is a human gesture: launch --proposal ${id} --confirm. To retire it: withdraw --proposal ${id}.\n`);
  }
  return 0;
}

async function cmdLaunchProposal(ctx, values) {
  const mixed = mixedOptions(values);
  if (mixed.length > 0) throw new Refusal('mixed-options', `--proposal cannot be combined with ${Array.from(mixed, (key) => `--${key}`).join(', ')}`);
  if (!values.confirm) throw new Usage('launch --proposal <id> needs --confirm (the go is a human gesture)');
  const id = proposalId(values.proposal);
  requirePending(ctx, id);
  const lock = takeProposalLock(ctx, id);
  try {
    const record = requirePending(ctx, id); // read again under the lock
    const bytes = readFrozenCopy(ctx, id, record);
    ctx.harnessId = record.harness;
    const frozen = {
      name: record.name, plan: record.plan, worktree: record.worktree, tier: record.tier, harness: record.harness, confirm: true, json: values.json,
      'add-dir': Array.isArray(record.addDirs) ? record.addDirs : [], 'harness-option': Array.isArray(record.harnessOptions) ? record.harnessOptions : [],
      ...(typeof record.permissionMode === 'string' ? { 'permission-mode': record.permissionMode } : {}),
    };
    const prepared = prepareLaunch(ctx, frozen, { frozen: { bytes } });
    if (prepared.exit !== undefined) return prepared.exit;
    return await runLaunch(ctx, frozen, prepared, { proposal: id });
  } finally {
    rmSync(lock, { force: true });
  }
}

function cmdWithdraw(ctx, values) {
  if (values.proposal === undefined) throw new Usage('withdraw: --proposal <id> is required');
  const id = proposalId(values.proposal);
  requirePending(ctx, id);
  const lock = takeProposalLock(ctx, id); // serialises with `launch --proposal`: a proposal that a launch holds is not withdrawn
  try {
    const record = requirePending(ctx, id);
    if (!appendEvent(ctx, { event: 'proposal-withdrawn', name: record.name, proposal: id })) return 1;
    if (values.json) printJson({ ok: true, proposal: id, name: record.name });
    else out(display`Proposal ${id} withdrawn (${record.name}).\n`);
    return 0;
  } finally {
    rmSync(lock, { force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// tmux windows and terminal attachment

function requireTmux(ctx) {
  for (const key of ['server', 'session']) {
    if (!ctx.config.tmux?.[key]) throw new Refusal('config-missing', `config-missing: sessions.tmux.${key}`);
  }
  return ctx.config.tmux;
}

function lastWindow(entries, { name, sessionId }) {
  return entries.findLast((line) => line.event === 'window' && line.name === name && line.sessionId === sessionId)?.tmux;
}

function registeredTarget(entries, name) {
  if (!name) throw new Usage('--name is required');
  const closed = new Set(entries.filter((line) => line.event === 'closed').map((line) => line.sessionId));
  const matches = entries.filter((row) => row.event === 'launched' && row.name === name
    && row.sessionId && !closed.has(row.sessionId));
  if (matches.length !== 1) throw new Refusal('window-target', 'the name must identify exactly one open registered session with an id');
  return matches[0];
}

function openRecordedWindow(ctx, runner, { name, sessionId, worktree, argv, identityEnv }) {
  const { tmux } = runner.openWindow({ name, cwd: worktree, argv, identityEnv });
  if (!appendEvent(ctx, { event: 'window', name, sessionId, tmux })) throw new Error('could not record the tmux window');
  return tmux;
}

function cmdOpen(ctx, values) {
  const config = requireTmux(ctx);
  const { launcher, name, json } = values;
  if (!launcher || !isAbsolute(launcher)) throw new Usage('open: --launcher must be an absolute executable path');
  let stat;
  try { stat = lstatSync(launcher); } catch { /* An unreadable launcher fails the same check. */ }
  if (!isSafeExecutable(stat, process.getuid?.())) throw new Refusal('unsafe-command', 'open: unsafe --launcher executable');
  const entries = readJournal(ctx);
  const target = registeredTarget(entries, name);
  const runner = makeRunner(ctx, config);
  const previous = lastWindow(entries, target);
  if (previous?.socket === runner.server) {
    const snapshot = runner.snapshot();
    if (snapshot === null) throw new Refusal('window-unverified', 'could not verify the previous tmux window');
    if (snapshot && snapshot.server_pid === previous.server_pid && snapshot.server_started === previous.server_started
      && snapshot.windows.has(previous.window_id)) throw new Refusal('window-already-open', 'the recorded window is still open');
  }
  const tmux = openRecordedWindow(ctx, runner, { ...target, argv: [launcher] });
  if (json) printJson({ name, sessionId: target.sessionId, tmux });
  else out(display`Opened ${name} (${tmux.window_id}).\n`);
  return 0;
}

function cmdView(ctx, { name, lines: lineArg = '40' }) {
  const config = requireTmux(ctx);
  const lines = Number(lineArg);
  if (!/^[1-9]\d*$/.test(lineArg) || !Number.isInteger(lines) || lines > CAPTURE_LINES_MAX) {
    throw new Refusal('invalid-lines', `--lines must be between 1 and ${CAPTURE_LINES_MAX}`);
  }
  const entries = readJournal(ctx);
  const target = registeredTarget(entries, name);
  const identity = lastWindow(entries, target);
  const runner = makeRunner(ctx, config);
  if (!identity || identity.socket !== runner.server || !sameWindow(identity, runner.pane(identity.pane_id)?.tmux)) {
    throw new Refusal('window-unverified', 'could not verify the recorded tmux pane');
  }
  const view = runner.capture(identity, { lines });
  if (view.code !== 0 || !sameWindow(identity, runner.pane(identity.pane_id)?.tmux)) {
    throw new Refusal('capture-failed', 'could not capture the recorded tmux pane');
  }
  const tail = view.out.replace(/\r?\n$/, '').split(/\r?\n/).slice(-lines).join('\n');
  if (tail || view.out) out(`${tail}\n`);
  return 0;
}

function cmdResume(ctx, { name, all, confirm, json }) {
  const config = requireTmux(ctx);
  if (name === '' || (name && all) || (confirm && !name && !all)) {
    throw new Usage('resume takes --name or --all; one is required with --confirm');
  }
  if (confirm && ctx.overrideActive && !ctx.testMode) throw new Refusal('test-override', 'test overrides require test mode');
  const runner = makeRunner(ctx, config);
  const entries = readJournal(ctx);
  const server = runner.snapshot();
  if (server === null) throw new Refusal('window-unverified', 'could not read tmux server identity');
  let claude;
  const selection = resumeSelection(name ? entries.filter((line) => line.name === name) : entries, {
    socket: runner.server, snapshot: server, now: new Date(),
    worktreeExists(path) {
      try { return statSync(path).isDirectory(); } catch { return false; }
    },
    isAlive({ sessionId, harness }) {
      const adapter = adapterFor(harness);
      if (adapter?.isAlive) return adapter.isAlive(sessionId, { procDir: ctx.procDir, bin: ctx.config.harnesses?.[harness]?.bin });
      if (!adapter) return null;
      claude ??= readLive({ ...ctx, harnessId: harness }, adapter, { quiet: true });
      if (!claude.readable) return null;
      return claude.sessions.some((session) => session.sessionId === sessionId && session.pid !== null);
    },
  });
  if (confirm) {
    for (const entry of selection.candidates) {
      const adapter = adapterFor(entry.harness);
      const target = { ...ctx, harnessId: entry.harness };
      requireTestedVersion(target, adapter);
      const argv = harnessArgv(target, adapter.resumeArgv({ ...entry, cwd: entry.worktree }));
      entry.tmux = openRecordedWindow(ctx, runner, { ...entry, argv, identityEnv: adapter.sessionEnv?.(entry.sessionId) });
    }
  }
  if (json) printJson({ confirmed: Boolean(confirm), ...selection });
  else {
    for (const entry of selection.candidates) out(display`${confirm ? 'Resumed' : 'Can resume'} ${entry.name} (${entry.sessionId}).\n`);
    for (const entry of selection.excluded) out(display`Skipped ${entry.name}: ${entry.reason}.\n`);
    if (!selection.candidates.length && !selection.excluded.length) out('(no recorded window)\n');
  }
  return 0;
}

function cmdAttach(ctx) {
  const config = requireTmux(ctx);
  const attach = attachArgv(config);
  const opener = ctx.config.terminal?.open;
  if (!opener) {
    out(`${attach.map(quote).join(' ')}\n`);
    throw new Refusal('no-terminal', 'configure an opener in the terminal section of sessions.json');
  }
  const result = runTerminal(opener, { attach, title: config.session });
  if (result.status !== 0) {
    if (result.error?.code === 'ETIMEDOUT') throw new Refusal('terminal-failed', 'the terminal opener timed out');
    throw new Refusal('terminal-failed', `the terminal opener exited with ${result.status ?? 'no status'}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// orchestrator, verdict, status

function cmdOrchestrator(ctx, values) {
  const { set, name, json } = values;
  if (set) {
    if (!name) throw new Usage('orchestrator --set: --name <name> is required');
    const adapter = requireAdapter(values);
    const live = readLive(ctx, adapter);
    if (!live.readable) throw new Refusal('harness-unreadable', 'the session list of the harness is unreadable: the address is not set');
    const matches = live.sessions.filter((session) => session['name'] === name);
    if (matches.length === 0) throw new Refusal('name-not-found', `the harness lists no session named "${name}"`);
    if (matches.length > 1) throw new Refusal('name-ambiguous', `${matches.length} sessions are named "${name}": rename one first`);
    const [session] = matches;
    const line = appendEvent(ctx, {
      event: 'orchestrator', name: session['name'], ref: session['ref'], sessionId: session['sessionId'], pid: session['pid'] ?? undefined, state: session['state'],
    });
    if (!line) return 1;
    const address = orchestratorAddress([line]);
    if (json) printJson(address);
    else out(display`Orchestrator address set: ${session['name']} (${session['ref']}).\n`);
    return 0;
  }
  const address = orchestratorAddress(readJournal(ctx));
  if (!address) {
    err('No orchestrator address set: run "orchestrator --set --name <name>" first.\n');
    return 1;
  }
  if (json) printJson(address);
  else out(display`${address['name']} (${address['ref'] ?? '?'})\n`);
  return 0;
}

function cmdVerdict(ctx, values) {
  const { name, closable, remaining, pushed } = values;
  if (!name) throw new Usage('verdict: --name is required');
  if ([closable, remaining, pushed].filter(Boolean).length !== 1) throw new Usage('verdict: exactly one of --closable, --remaining and --pushed is required');
  const verdict = closable ? 'closable' : remaining ? 'remaining' : 'pushed';
  const { snap, entries, live } = photograph(ctx, adapterOf(values), { record: false });
  const registered = snap.sessions.filter((session) => session['name'] === name && !session['unmanaged']);
  if (registered.length === 0) throw new Refusal('not-registered', `"${name}" is not a session that the tool launched`);
  const target = registered.filter((session) => session['state'] !== 'closed').pop() ?? registered[registered.length - 1];
  // A session that is acting when it records its verdict gets that fact written first: a `working` or `blocked` state line that is newer
  // than a verdict then means work done after it (the monitor closes nothing for such a session), never a change noticed late.
  if (live.readable) {
    for (const change of stateChanges(entries, snap)) {
      if (change['sessionId'] === target['sessionId'] && ['working', 'blocked'].includes(change['state'])) appendEvent(ctx, { event: 'state', ...change });
    }
  }
  const line = appendEvent(ctx, {
    event: 'verdict', name: target['name'], ref: target['ref'] ?? undefined, sessionId: target['sessionId'] ?? undefined, verdict,
  });
  if (!line) return 1;
  out(display`Verdict recorded: ${line['verdict']} (${target['name']}).\n`);
  return 0;
}

function cmdStatus(ctx, values) {
  const { json } = values;
  const { snap } = photograph(ctx, adapterOf(values), { record: true });
  if (json) {
    printJson(snap);
    return 0;
  }
  const { orchestrator } = snap;
  const lines = [orchestrator ? display`Orchestrator: ${orchestrator['name']} (${orchestrator['ref'] ?? '?'})` : 'Orchestrator: address not set'];
  if (snap.sessions.length === 0) lines.push('(no session)');
  for (const session of snap.sessions) {
    const mark = session['unmanaged'] ? ' [unmanaged - never closable]' : '';
    const plan = session['plan'] ? ` - ${basename(session['plan'])}` : '';
    lines.push(display`${session['state'].padEnd(8)} ${String(session['ref'] ?? '-').padEnd(9)} ${session['name']}${mark}${plan}`);
  }
  out(`${lines.join('\n')}\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// close

/** When a worktree was born: the creation time of its `.git`, else its change time, else `null` (unknown, so retained). */
function birthOf(path) {
  try {
    const stat = statSync(join(path, '.git'));
    return new Date(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs).toISOString();
  } catch {
    return null;
  }
}

function refuseClose(ctx, { name, session, reasons, check, json }) {
  if (!check && session) {
    appendEvent(ctx, { event: 'close-refused', name: session['name'], ref: session['ref'] ?? undefined, sessionId: session['sessionId'] ?? undefined, reasons });
  }
  if (json) printJson(check ? { closable: false, reasons } : { ok: false, reasons });
  else {
    err(display`Close refused for "${name}":\n`);
    for (const reason of reasons) err(`  - ${reason}: ${reasonAdvice(reason)}\n`);
  }
  return 1;
}

/** An empty `--base` is a usage error: it must not fall back silently to another base. */
function requireBaseFlag(command, baseFlag) {
  if (baseFlag === '') throw new Usage(`${command}: --base needs a branch name (it is empty)`);
}

/** The base branch of a close: `--base`, else `baseBranch` of the repository file, else `main` (`{ base, source }`). */
function closeBase(baseFlag, repo) {
  if (baseFlag !== undefined) return chooseBase({ flag: baseFlag });
  const { config, error } = readRepositoryConfig(repo);
  if (error) throw new Refusal('config-refused', error);
  return chooseBase({ configured: config.baseBranch });
}

/**
 * Refuses, naming the base, when the base that nobody asked for (the repository file or the default) has no `origin/<base>` in
 * the repository (after the fetch). A base given with `--base` keeps the guard's own refusal.
 */
function requireBaseRef(ctx, repo, chosen) {
  if (chosen.source !== 'flag' && git(ctx, ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${chosen.base}`]).code !== 0) {
    throw new Refusal('base-not-found', display`${baseMissingMessage(chosen)}`);
  }
}

/**
 * The options of `close` that say HOW the session is stopped: the plain guard, `--work-pushed`, `--relieved-by <next>` or `--force --reason`.
 * Usage errors only; nothing is read.
 */
function closeMode(ctx, values) {
  const { 'work-pushed': workPushed, 'relieved-by': relievedBy, force, reason } = values;
  if ([workPushed === true, relievedBy !== undefined, force === true].filter(Boolean).length > 1) {
    throw new Usage('close: --force, --work-pushed and --relieved-by exclude one another');
  }
  if (force === true && (reason === undefined || reason.trim() === '')) throw new Usage('close: --force needs --reason <text> (why the refusal is lifted)');
  if (reason !== undefined && force !== true) throw new Usage('close: --reason needs --force');
  if (relievedBy !== undefined && !NAME_RE.test(relievedBy)) throw new Usage('close: --relieved-by needs the name of the session that takes over');
  if (workPushed === true) return { mode: 'work-pushed' };
  if (relievedBy !== undefined) return { mode: 'relieved', next: relievedBy };
  if (force === true) return { mode: 'normal', force: true, reason: scrub(reason, { homeDir: ctx.home }).trim() };
  return { mode: 'normal' };
}

/**
 * Collects the facts of a close and judges them with the guard of the mode. Returns `{ reasons, kept, isLocal }`: the reasons that
 * refuse (empty = go), what a stop would leave in place (`kept`, `null` when the facts were not read), and whether the remote is local.
 * Reads only (`git fetch` aside). A refusal that is not a reason (the base or the forge flag is wrong) is thrown.
 */
function judgeClose(ctx, { session, snap, entries, hookEntries, baseFlag, forgeFlag, mode = 'normal', next }) {
  const unreadable = (reasons = ['facts-unreadable']) => ({ reasons, kept: null, isLocal: false });
  const { repo, worktree: launchPath, plan: planPath, artifacts } = session;
  const hookEntry = hookEntries.find((entry) => entry['sessionId'] === session['sessionId']);
  if (!repo || !launchPath || !session['launchedAt'] || hookEntry?.artifactsIncomplete === true) return unreadable();

  const chosenBase = closeBase(baseFlag, repo);
  const { base } = chosenBase;
  if (!validBranchName(base)) return unreadable();
  const remote = git(ctx, ['-C', repo, 'config', '--get', 'remote.origin.url']);
  const deduced = remote.code === 0 ? forgeFromRemote(remote.out.trim()) : null;
  const isLocal = deduced !== null && deduced['forge'] === 'local';
  if (forgeFlag === 'none' && !isLocal) {
    throw new Refusal('forge-none-needs-local-remote', '--forge none is only allowed when the remote is local (a path or a file URL): a forge must be asked for the merge requests');
  }
  if (deduced === null) return unreadable();
  if ((forgeFlag === 'gh' || forgeFlag === 'glab') && deduced['forge'] !== forgeFlag) {
    throw new Refusal('forge-mismatch', `--forge ${forgeFlag} does not match the remote of the repository (${deduced['forge']})`);
  }

  // What `assign` recorded for the session counts as its own: the worktrees and the branches are judged with the rest.
  const assigned = entries.filter((line) => line['event'] === 'assigned' && line['sessionId'] === session['sessionId']);
  const allArtifacts = [
    ...(artifacts ?? []),
    ...assigned.filter((line) => line['branch']).map((line) => ({ type: 'branch', ref: line['branch'] })),
  ];

  // Worktrees and branches to check: what the hooks saw AND what git sees (artifacts alone are not enough).
  const worktrees = repoWorktrees(ctx, repo);
  const refs = execute(ctx, discoveryCommands({ repo }).find((command) => command['key'] === 'refs')['argv']);
  if (worktrees === null || worktrees.length === 0 || refs.code !== 0) return unreadable();
  const launchWorktree = realOrRaw(launchPath);
  const candidates = closeCandidates({
    launchWorktree,
    artifactWorktrees: [
      ...Array.from(allArtifacts.filter((item) => item['type'] === 'worktree'), (item) => realOrRaw(item['ref'])),
      ...assigned.filter((line) => line['worktree']).map((line) => realOrRaw(line['worktree'])),
    ],
    hookCwd: typeof hookEntry?.['cwd'] === 'string' ? realOrRaw(hookEntry['cwd']) : null,
    worktrees: Array.from(worktrees, ({ path, branch }) => ({ path, branch, born: birthOf(path) })),
    mainWorktree: worktrees[0]['path'],
    launchedAt: session['launchedAt'],
    refs: refs.out,
  });
  if (!candidates.ok) return unreadable(candidates.reasons);
  const current = worktrees.find((item) => item['path'] === launchWorktree)?.['branch'] ?? null;
  const branches = closeBranches(allArtifacts, { current, branches: candidates.branches });

  let planRel = null;
  if (planPath) {
    const root = [launchPath, repo].find((candidate) => inside(planPath, candidate));
    if (root) planRel = relative(root, planPath).split(sep).join('/');
  }

  const present = candidates.worktrees.filter((path) => worktrees.some((item) => item['path'] === path));
  let commands;
  try {
    commands = collectCommands({
      repo,
      forge: deduced,
      base,
      worktrees: Array.from(present, (path) => ({ path })),
      branches: Array.from(branches.branches, (branch) => ({ name: branch })),
      planPath: planRel,
    });
  } catch {
    return unreadable();
  }
  const outputs = {};
  for (const { key, argv } of commands) outputs[key] = execute(ctx, argv, { timeoutMs: 120_000 });
  if (outputs['fetch']?.code === 0) requireBaseRef(ctx, repo, chosenBase);
  const facts = factsFromCollect(commands, outputs, { forge: deduced });

  const guard = closeGuard({
    registered: true,
    state: session['state'],
    plan: facts.plan,
    changes: facts.changes,
    worktrees: facts.worktrees,
    branches: facts.branches,
    branchUnknown: branches.unknown,
    verdict: lastVerdict(entries, session),
    lastArtifactTs: latestTimestamp([...Array.from(artifacts ?? [], (item) => item['at']), facts.lastCommitTs]),
    lastStateTs: lastActiveStateTs(entries, session),
  }, { mode });
  const reasons = [...guard.reasons];
  if (mode === 'relieved') for (const reason of reliefReasons({ session, next, sessions: snap.sessions })) if (!reasons.includes(reason)) reasons.push(reason);

  const head = git(ctx, ['-C', launchWorktree, 'rev-parse', 'HEAD']);
  const kept = {
    worktree: launchWorktree,
    branch: current,
    sha: head.code === 0 && /^[0-9a-f]{40}$/.test(head.out.trim()) ? head.out.trim() : null,
    left: [
      ...Array.from(present, (target) => ({ type: 'worktree', target })),
      ...Array.from(branches.branches, (target) => ({ type: 'branch', target })),
    ],
  };
  return { reasons, kept, isLocal };
}

/**
 * Does this command run inside the session that is about to be stopped, or inside a process that this session holds? A session never
 * stops itself. `[]` when not, `['self']` when so, `['facts-unreadable']` when the chain of parent processes cannot be read.
 */
function selfReasons(ctx, adapter, session) {
  const caller = adapter.callerSessionId?.(process.env);
  if (caller && session['sessionId'] === caller) return ['self'];
  if (!session['pid']) return [];
  const holds = hasProcessAncestor(session['pid'], ctx.selfPid, (pid) => parentPid(readProcStat(ctx, pid)));
  if (holds === true) return ['self'];
  return holds === null ? ['facts-unreadable'] : [];
}

/** Stops the session in its window, or through the harness. `{}` when it is stopped; `{ reasons }` or `{ failed }` (a message) when not. */
function stopSession(ctx, adapter, session, entries) {
  const identity = lastWindow(entries, session);
  if (identity) {
    const runner = makeRunner(ctx, requireTmux(ctx));
    return exitTmuxSession(ctx, adapter, session, runner, identity) ? {} : { reasons: ['stop-failed'] };
  }
  let stop;
  try {
    stop = adapter.stopArgv(session['ref']);
  } catch {
    return { reasons: ['facts-unreadable'] };
  }
  const stopped = execute(ctx, stop, { timeoutMs: 60_000, harness: true });
  if (stopped.code !== 0) return { failed: display`Stop failed (exit ${stopped.code}): ${(stopped.err || stopped.out).trim().split('\n')[0]}\n` };
  return {};
}

/** The session of a close: the one that `--session-id` names, else the only open one of that name, else the last one. */
function closeTarget(registered, name, sessionIdArg) {
  if (sessionIdArg !== undefined) {
    const found = registered.find((item) => item['sessionId'] === sessionIdArg);
    if (!found) throw new Refusal('ambiguous-target', `--session-id matches no registered session named "${name}"`);
    return found;
  }
  if (registered.length === 0) return null;
  const open = registered.filter((item) => item['state'] !== 'closed');
  if (open.length > 1) throw new Refusal('name-ambiguous', `several registered sessions are named "${name}": designate one with --session-id`);
  return open[0] ?? registered[registered.length - 1];
}

/** The fields of a `closed` line for a mode (the plain close keeps the historical line). */
function closedFields(session, { mode, next, forced }, kept) {
  const base = { event: 'closed', name: session['name'], ref: session['ref'], sessionId: session['sessionId'] ?? undefined, state: 'closed' };
  const stopMode = mode === 'work-pushed' ? 'work-pushed' : mode === 'relieved' ? 'relieved' : forced ? 'forced' : null;
  if (stopMode === null || kept === null) return base;
  return {
    ...base, mode: stopMode, relievedBy: mode === 'relieved' ? next : undefined, branch: kept.branch ?? undefined, sha: kept.sha ?? undefined, left: kept.left,
  };
}

function cmdClose(ctx, values, positionals) {
  const { 'session-id': sessionIdArg, check, json, base: baseFlag, forge: forgeFlag } = values;
  if (positionals.length !== 1) throw new Usage('close: exactly one session name is required');
  const [name] = positionals;
  if (forgeFlag !== undefined && !FORGES.includes(forgeFlag)) throw new Usage(`close: --forge is one of ${FORGES.join('|')}`);
  requireBaseFlag('close', baseFlag);
  const how = closeMode(ctx, values);
  const adapter = requireAdapter(values);
  if (ctx.config.runner === 'tmux') requireTmux(ctx);
  if (!check && ctx.overrideActive && !ctx.testMode) {
    err('Refused: a test override is set (MAGCC_SESSIONS_HARNESS_BIN or MAGCC_SESSIONS_SETTINGS) and MAGCC_SESSIONS_TEST=1 is not: nothing was stopped or written.\n');
    return 1;
  }

  const { snap, entries, hookEntries } = photograph(ctx, adapter, { record: !check });
  const registered = snap.sessions.filter((session) => session['name'] === name && !session['unmanaged']);
  const refuse = (reasons, session) => refuseClose(ctx, { name, session, reasons, check, json });

  const session = closeTarget(registered, name, sessionIdArg);
  if (session === null) return refuse(['not-registered'], null);
  if (session['state'] === 'closed') {
    if (check) throw new Refusal('already-closed', `"${name}" is already closed: nothing to check`);
    out(display`"${name}" is already closed.\n`);
    return 0;
  }

  const itself = selfReasons(ctx, adapter, session);
  if (itself.length > 0) return refuse(itself, session);
  const judged = judgeClose(ctx, { session, snap, entries, hookEntries, baseFlag, forgeFlag, mode: how.mode, next: how.next });
  // `--force` lifts the three judgment calls of its table; what is left still refuses.
  const { lifted, remaining } = how.force ? splitForced(judged.reasons) : { lifted: [], remaining: judged.reasons };
  if (remaining.length > 0) return refuse(remaining, session);

  const note = judged.isLocal ? 'Note: no forge was asked for merge requests (local remote).\n' : '';
  if (check) {
    // With --force the check says which refusals the force would lift (`lifted`), so that the audit line it would write is no surprise.
    if (json) printJson({ closable: true, reasons: [], ...(lifted.length > 0 ? { lifted } : {}) });
    else out(display`"${name}" can be closed${lifted.length > 0 ? ` (--force lifts: ${lifted.join(', ')})` : ''}.\n` + note);
    return 0;
  }

  const stop = stopSession(ctx, adapter, session, entries);
  if (stop.reasons) return refuse(stop.reasons, session);
  if (stop.failed) {
    err(stop.failed);
    return 1;
  }
  // The audit line of a forced close comes before the closure: a reader that finds the closure finds why the guard was lifted.
  if (lifted.length > 0 && !appendEvent(ctx, {
    event: 'close-forced', name: session['name'], ref: session['ref'] ?? undefined, sessionId: session['sessionId'] ?? undefined, lifted, reason: how.reason,
  })) return 1;
  if (!appendEvent(ctx, closedFields(session, { ...how, forced: lifted.length > 0 }, judged.kept))) return 1;
  if (json) printJson({ ok: true, reasons: [] });
  else if (how.mode === 'normal' && lifted.length === 0) out(display`Closed "${name}" (the conversation is kept).\n` + note);
  else out(display`Stopped "${name}" (${how.mode === 'normal' ? `forced: ${lifted.join(', ')} lifted` : how.mode}; nothing was deleted: worktree, branch and conversation stay).\n` + note);
  return 0;
}

/** Every open session that the tool launched, judged with the guard of `close`; with `--confirm` the closable ones are stopped. */
function cmdCloseBatch(ctx, values) {
  const { confirm, json } = values;
  const adapter = requireAdapter(values);
  if (ctx.config.runner === 'tmux') requireTmux(ctx);
  if (confirm && ctx.overrideActive && !ctx.testMode) {
    err('Refused: a test override is set (MAGCC_SESSIONS_HARNESS_BIN or MAGCC_SESSIONS_SETTINGS) and MAGCC_SESSIONS_TEST=1 is not: nothing was stopped or written.\n');
    return 1;
  }
  const { snap, entries, hookEntries } = photograph(ctx, adapter, { record: confirm === true });
  const { orchestrator } = snap;
  const candidates = snap.sessions.filter((session) => !session['unmanaged'] && session['launchedAt'] && session['state'] !== 'closed'
    && !(orchestrator && (session['name'] === orchestrator['name'] || (session['sessionId'] && session['sessionId'] === orchestrator['sessionId']))));

  const closable = [];
  const refused = [];
  for (const session of candidates) {
    const item = { name: session['name'], sessionId: session['sessionId'] ?? null };
    let reasons;
    try {
      // A session never stops itself, nor the session that holds this very command.
      reasons = selfReasons(ctx, adapter, session);
      if (reasons.length === 0) reasons = judgeClose(ctx, { session, snap, entries, hookEntries }).reasons;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      reasons = ['facts-unreadable'];
    }
    if (reasons.length > 0) {
      refused.push({ ...item, reasons });
      continue;
    }
    if (!confirm) {
      closable.push(item);
      continue;
    }
    const stop = stopSession(ctx, adapter, session, entries);
    if (stop.failed) err(stop.failed);
    if (stop.reasons || stop.failed) {
      refused.push({ ...item, reasons: stop.reasons ?? ['stop-failed'] });
      continue;
    }
    if (!appendEvent(ctx, closedFields(session, { mode: 'normal' }, null))) return 1;
    closable.push(item);
  }
  const result = confirm ? { confirmed: true, closed: closable, refused } : { confirmed: false, closable, refused };
  if (json) printJson(result);
  else out(`${batchText({ confirmed: confirm === true, closable, refused })}\n`);
  return confirm && refused.length > 0 ? 1 : 0;
}

/** `forced-closures [--since <date>]`: the closures that `close --force` made, oldest first. Read only. */
function cmdForcedClosures(ctx, values) {
  const { since, json } = values;
  let sinceMs = null;
  if (since !== undefined) {
    sinceMs = parseSince(since);
    if (sinceMs === null) throw new Usage('forced-closures: --since needs a date (YYYY-MM-DD, or a full ISO instant with its zone)');
  }
  const found = forcedClosures(readJournal(ctx), { sinceMs });
  if (json) printJson({ forcedClosures: found });
  else if (found.length === 0) out('No forced closure.\n');
  else out(`${found.map((item) => display`${forcedLine(item)}`).join('\n')}\n`);
  return 0;
}

/** `assign --name N [--worktree W] [--branch B]`: tells the tool that a worktree or a branch belongs to a session, so that `close` judges it too. */
function cmdAssign(ctx, values) {
  const { name, worktree: worktreeArg, branch } = values;
  if (!name) throw new Usage('assign: --name is required');
  if (worktreeArg === undefined && branch === undefined) throw new Usage('assign: at least one of --worktree and --branch is required');
  if (branch !== undefined && !validBranchName(branch)) throw new Usage('assign: --branch is not a valid branch name');
  const { snap } = photograph(ctx, adapterOf(values), { record: false });
  const registered = snap.sessions.filter((session) => session['name'] === name && !session['unmanaged']);
  if (registered.length === 0) throw new Refusal('not-registered', `"${name}" is not a session that the tool launched`);
  const open = registered.filter((session) => session['state'] !== 'closed');
  if (open.length > 1) throw new Refusal('name-ambiguous', `several registered sessions are named "${name}"`);
  const target = open[0] ?? registered[registered.length - 1];

  let repo = null;
  let worktree;
  if (worktreeArg !== undefined) {
    const resolved = resolveWorktree(ctx, worktreeArg);
    worktree = resolved.worktree;
    repo = resolved.repo;
    if (target['repo'] && realOrRaw(target['repo']) !== repo) throw new Refusal('worktree-other-repository', `${worktree} is not a worktree of the repository of "${name}"`);
  }
  if (branch !== undefined) {
    const home = repo ?? (target['repo'] ? realOrRaw(target['repo']) : null);
    if (home === null) throw new Refusal('repository-unknown', `the repository of "${name}" is unknown: give --worktree`);
    if (git(ctx, ['-C', home, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).code !== 0) throw new Refusal('branch-unknown', `no local branch "${branch}" in the repository of "${name}"`);
  }
  const line = appendEvent(ctx, {
    event: 'assigned', name: target['name'], ref: target['ref'] ?? undefined, sessionId: target['sessionId'] ?? undefined, worktree, branch,
  });
  if (!line) return 1;
  out(display`Assigned to "${name}": ${[worktree, branch].filter(Boolean).join(' ')}.\n`);
  return 0;
}

function exitTmuxSession(ctx, adapter, session, runner, identity) {
  if (!adapter.exitSteps || !adapter.readSessionCard || identity.socket !== runner.server) return false;
  const pane = runner.pane(identity.pane_id);
  if (!sameWindow(identity, pane?.tmux)) return false;
  const options = { home: ctx.home, procDir: ctx.procDir, bin: ctx.harnessBin ?? ctx.config.harnesses?.[adapter.id]?.bin };
  const card = adapter.readSessionCard(session.sessionId, options);
  if (!card || (session.pid !== null && session.pid !== card.pid)) return false;
  const parentOf = (pid) => parentPid(readProcStat(ctx, pid));
  if (hasProcessAncestor(pane.panePid, card.pid, parentOf) !== true
    || hasProcessAncestor(card.pid, ctx.selfPid, parentOf) !== false) return false;

  const currentSteps = () => {
    const screen = runner.capture(identity, { escapes: true });
    return screen.code === 0 ? adapter.exitSteps(screen.out) : [];
  };
  let steps = currentSteps();
  if (steps[0] === 'Escape') {
    if (!runner.sendExitKey(identity, 'Escape', pane.panePid)) return false;
    const deadline = performance.now() + 1000;
    do {
      sleep(100);
      steps = currentSteps();
    } while (steps[0] === 'Escape' && performance.now() < deadline);
  }
  if (steps[0] !== '/exit' || !steps.every((key) => runner.sendExitKey(identity, key, pane.panePid))) return false;

  const deadline = performance.now() + ctx.stopWaitMs;
  for (;;) {
    try {
      const stat = readFileSync(join(ctx.procDir, String(card.pid), 'stat'), 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
      if (['Z', 'X'].includes(fields[0]) || (/^\d+$/.test(fields[19] ?? '') && fields[19] !== card.procStart)) return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return true;
      return false;
    }
    const left = deadline - performance.now();
    if (left <= 0) return false;
    sleep(Math.min(STOP_POLL_MS, left));
  }
}

// ---------------------------------------------------------------------------------------------
// close-and-clean

const OCCUPYING_STATES = ['working', 'blocked', 'idle', 'done', 'failed'];
const ENDED_STATES = ['stopped', 'done', 'failed', 'closed'];
const PROTECTED_BRANCHES = ['main', 'master'];
const STOP_POLL_MS = 200;
const HEAD_SHA = /^[0-9a-f]{40}$/;

/** The text of `<proc folder>/<pid>/stat`, or `null`. */
function readProcStat(ctx, pid) {
  try {
    return readFileSync(join(ctx.procDir, String(pid), 'stat'), 'utf8');
  } catch {
    return null;
  }
}

/** The changes of a branch on the forge: `{ readable, open, merged }` (nothing is asked of a local remote). */
function readChanges(ctx, { repo, forge, base, branch }) {
  const unreadable = { readable: false, open: false, merged: null };
  let commands;
  try {
    commands = collectCommands({ repo, forge, base, worktrees: [], branches: [{ name: branch }] }).filter((command) => command['key'].startsWith('change:'));
  } catch {
    return unreadable;
  }
  if (commands.length !== 1) return unreadable;
  const asked = execute(ctx, commands[0]['argv'], { timeoutMs: 60_000 });
  let list = null;
  if (asked.code === 0) {
    try {
      list = JSON.parse(asked.out);
    } catch {
      list = null;
    }
  }
  return judgeChanges(forge['forge'], list, { branch, base });
}

/** Is a local branch integrated? `true`, `false`, `null` (cannot tell) or `'absent'` (the branch is gone, nothing to lose). */
function branchIntegrated(ctx, { repo, forge, base, branch }) {
  if (!validBranchName(branch)) return null;
  const tip = git(ctx, ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (tip.code === 1) return 'absent';
  const headSha = tip.out.trim();
  if (tip.code !== 0 || !HEAD_SHA.test(headSha)) return null;
  const ancestor = git(ctx, ['-C', repo, 'merge-base', '--is-ancestor', headSha, `refs/remotes/origin/${base}`]);
  if (ancestor.code !== 0 && ancestor.code !== 1) return null;
  if (ancestor.code === 0 || forge['forge'] === 'local') return ancestor.code === 0;
  const change = readChanges(ctx, { repo, forge, base, branch });
  return change.readable ? isIntegrated({ headSha, ancestorOfBase: false, merged: change.merged }) : null;
}

/**
 * Is some other work of the session not integrated? The worktrees born since the launch and the branches whose tip is after
 * it (`closeCandidates`), apart from the launch worktree and its branch. `true`, `false` or `null` (cannot tell).
 */
function otherWorkNotIntegrated(ctx, { repo, forge, base, wt, branch, candidates, listed }) {
  for (const path of candidates.worktrees) {
    if (path === wt) continue;
    const status = git(ctx, ['-C', path, 'status', '--porcelain']);
    if (status.code !== 0) return null;
    if (status.out.trim() !== '') return true;
    if (listed.find((item) => item['path'] === path)?.['branch']) continue; // a branch: judged with the branches below
    const tip = git(ctx, ['-C', path, 'rev-parse', 'HEAD']);
    const headSha = tip.out.trim();
    if (tip.code !== 0 || !HEAD_SHA.test(headSha)) return null;
    const ancestor = git(ctx, ['-C', repo, 'merge-base', '--is-ancestor', headSha, `refs/remotes/origin/${base}`]);
    if (ancestor.code !== 0 && ancestor.code !== 1) return null;
    if (ancestor.code === 1) return true;
  }
  for (const other of candidates.branches) {
    if (other === branch) continue;
    const integrated = branchIntegrated(ctx, { repo, forge, base, branch: other });
    if (integrated === null) return null;
    if (integrated === false) return true;
  }
  return false;
}

/** Does another live session have this worktree (or a folder inside it) as its folder? `true`, `false` or `null` (cannot tell). */
function worktreeShared(others, target, wt) {
  for (const other of others) {
    if (other['sessionId'] === target['sessionId']) continue;
    const { state, cwd } = other;
    if (!OCCUPYING_STATES.includes(state)) {
      if (state === 'unknown') return null; // never "not shared" for want of reading what the session occupies
      continue;
    }
    if (typeof cwd !== 'string' || cwd === '') return null;
    const folder = realOrRaw(cwd);
    if (folder === wt || inside(folder, wt)) return true;
  }
  return false;
}

/** The cost of a session, `{ cost: { durationMs, costUsd, lowerBound }, bound }` (`bound`: the text of a lower bound), or `null` when its transcript or the table of prices cannot be read. */
function sessionCost(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  let table;
  try {
    table = parsePrices(readFileSync(join(TOOL_ROOT, 'scripts', 'task-cost-prices.json'), 'utf8'));
  } catch {
    return null;
  }
  const read = readSession({ home: homedir(), sessionId });
  if (read === null) return null;
  const { report } = taskCost({ id: sessionId, calls: read.calls, firstMs: read.firstMs, lastMs: read.lastMs }, table.prices);
  const { durationMs, costUsd, lowerBound, models } = report;
  return { cost: { durationMs, costUsd, lowerBound }, bound: lowerBoundText(models) };
}

/** Reads the list of the harness again until the session is gone or has ended, for at most `ctx.stopWaitMs`. An end that cannot be seen is not an end. */
function waitForStop(ctx, adapter, sessionId) {
  const limit = performance['now']() + ctx.stopWaitMs;
  for (;;) {
    const live = readLive(ctx, adapter, { quiet: true });
    if (live.readable) {
      const found = live.sessions.find((session) => session['sessionId'] === sessionId);
      if (found === undefined || ENDED_STATES.includes(found['state'])) return true;
    }
    const left = limit - performance['now']();
    if (left <= 0) return false;
    sleep(Math.min(STOP_POLL_MS, left));
  }
}

/** The lines of the text of `close-and-clean`: eight at most. */
function cleanLines({ name, headline, confirmed, reasons, cost, bound, gestures, notJudged }) {
  const lines = [display`close-and-clean ${name}: ${headline}`];
  if (reasons.length > 0) lines.push(`reasons: ${reasons.join(', ')}`);
  if (gestures.length > 0 && notJudged.length > 0) lines.push(`not judged: ${notJudged.join(', ')} (no forge)`);
  if (cost) lines.push(`cost: ${Math.round(cost.durationMs / 1000)} s, $${cost.costUsd.toFixed(4)}${cost.lowerBound ? ` (${bound})` : ''}`);
  for (const { gesture, target, done } of gestures) lines.push(display`${done ? 'done' : confirmed ? 'remaining' : 'planned'}: ${gesture} ${target}`);
  if (reasons.length > 0) lines.push(`${reasons[0]}: ${reasonAdvice(reasons[0])}`);
  else if (!confirmed) lines.push(display`to proceed: close-and-clean ${name} --confirm`);
  return lines.slice(0, 8);
}

function cmdCleanClose(ctx, values, positionals) {
  const { 'session-id': sessionIdArg, confirm = false, json, base: baseFlag, forge: forgeFlag } = values;
  if (positionals.length !== 1) throw new Usage('close-and-clean: exactly one session name is required');
  const [name] = positionals;
  if (forgeFlag !== undefined && !FORGES.includes(forgeFlag)) throw new Usage(`close-and-clean: --forge is one of ${FORGES.join('|')}`);
  requireBaseFlag('close-and-clean', baseFlag);
  const adapter = requireAdapter(values);
  if (confirm && ctx.overrideActive && !ctx.testMode) {
    err('Refused: a test override is set (MAGCC_SESSIONS_HARNESS_BIN or MAGCC_SESSIONS_SETTINGS) and MAGCC_SESSIONS_TEST=1 is not: nothing was stopped, removed or written.\n');
    return 1;
  }

  let cost = null;
  let bound = '';
  let gestures = [];
  let notJudged = [];
  const show = (headline, reasons) => {
    const shown = { name, headline, confirmed: confirm, reasons, cost, bound, gestures, notJudged };
    if (json) printJson({ closable: reasons.length === 0, confirmed: confirm, reasons, cost, gestures, notJudged });
    else if (reasons.length === 0) out(`${cleanLines(shown).join('\n')}\n`);
    else err(`${cleanLines(shown).join('\n')}\n`);
    return reasons.length === 0 ? 0 : 1;
  };
  const refuse = (reasons) => show('refused', reasons);

  // 1. Which session: a session of the registry, not closed, and not the one that runs this command.
  const { snap, entries, hookEntries, live } = photograph(ctx, adapter, { record: false });
  const named = snap.sessions.filter((session) => session['name'] === name && !session['unmanaged'] && session['state'] !== 'closed');
  const matching = sessionIdArg === undefined ? named : named.filter((session) => session['sessionId'] === sessionIdArg);
  if (matching.length === 0) return refuse(['session-not-found']);
  if (matching.length > 1) return refuse(['session-ambiguous']);
  const [session] = matching;
  if (lastWindow(entries, session)) throw new Refusal('runner-not-supported', 'use close for a session in a recorded tmux window');
  if (!live.readable) return refuse(['facts-unreadable']);
  const { orchestrator } = snap;
  const sameId = typeof session['sessionId'] === 'string' && orchestrator?.['sessionId'] === session['sessionId'];
  const samePid = Number.isInteger(session['pid']) && orchestrator?.['pid'] === session['pid'];
  if (orchestrator && (sameId || samePid || orchestrator['name'] === session['name'])) return refuse(['self']);
  const usablePid = Number.isInteger(session['pid']) && session['pid'] > 0;
  // A session that occupies the worktree without a pid that can be followed cannot be told apart from this one: nothing is judged.
  if (!usablePid && OCCUPYING_STATES.includes(session['state'])) return refuse(['facts-unreadable']);
  if (usablePid) {
    const holds = hasProcessAncestor(session['pid'], ctx.selfPid, (pid) => parentPid(readProcStat(ctx, pid)));
    if (holds === true) return refuse(['self']);
    if (holds === null) return refuse(['facts-unreadable']);
  }

  // 2. The facts. A fact that is not collected stays missing: the guard reads it as unreadable.
  const facts = { state: session['state'] };
  const refused = () => refuse(cleanGuard(facts).reasons);
  const { repo, worktree: launchPath, launchedAt, artifacts } = session;
  const hookEntry = hookEntries.find((entry) => entry['sessionId'] === session['sessionId']);
  if (!repo || !launchPath || !launchedAt || hookEntry?.artifactsIncomplete === true) return refused();

  const chosenBase = closeBase(baseFlag, repo);
  const { base } = chosenBase;
  const remote = git(ctx, ['-C', repo, 'config', '--get', 'remote.origin.url']);
  const forge = remote.code === 0 ? forgeFromRemote(remote.out.trim()) : null;
  const isLocal = forge !== null && forge['forge'] === 'local';
  if (forgeFlag === 'none' && !isLocal) {
    throw new Refusal('forge-none-needs-local-remote', '--forge none is only allowed when the remote is local (a path or a file URL): a forge must be asked for the merge requests');
  }
  if (forge === null) return refused();
  if ((forgeFlag === 'gh' || forgeFlag === 'glab') && forge['forge'] !== forgeFlag) {
    throw new Refusal('forge-mismatch', `--forge ${forgeFlag} does not match the remote of the repository (${forge['forge']})`);
  }
  if (isLocal) notJudged = ['change-open', 'change-not-merged'];

  let refsCommand;
  try {
    refsCommand = discoveryCommands({ repo }).find((command) => command['key'] === 'refs');
  } catch {
    return refused();
  }
  const worktrees = repoWorktrees(ctx, repo);
  const refs = execute(ctx, refsCommand['argv']);
  if (worktrees === null || worktrees.length === 0 || refs.code !== 0) return refused();
  const wt = realOrRaw(launchPath);
  const mainWorktree = worktrees[0]['path'];
  facts.linked = worktrees.some((item) => item['path'] === wt) && wt !== mainWorktree;
  if (!facts.linked || !validBranchName(base)) return refused();

  const current = git(ctx, ['-C', wt, 'branch', '--show-current']);
  const branch = current.code === 0 ? current.out.trim() : '';
  if (!validBranchName(branch)) return refused();
  facts.protectedBranch = [...PROTECTED_BRANCHES, base].includes(branch);

  let commands;
  try {
    commands = collectCommands({ repo, forge, base, worktrees: [{ path: wt }], branches: [{ name: branch }] })
      .filter((command) => command['key'] === 'fetch' || command['key'].startsWith('wt-status:') || command['key'].startsWith('change:'));
  } catch {
    return refused();
  }
  const outputs = {};
  for (const { key, argv } of commands) {
    outputs[key] = execute(ctx, argv, { timeoutMs: 120_000 });
    if (key === 'fetch' && outputs[key].code !== 0) return refused(); // the facts are those of the remote as it is now
  }
  requireBaseRef(ctx, repo, chosenBase);
  const status = outputs[`wt-status:${wt}`];
  if (status.code === 0) facts.clean = status.out.trim() === '';
  if (isLocal) facts.change = 'not-judged';
  else {
    let list = null;
    const asked = outputs[`change:${branch}`];
    if (asked.code === 0) {
      try {
        list = JSON.parse(asked.out);
      } catch {
        list = null;
      }
    }
    facts.change = judgeChanges(forge['forge'], list, { branch, base });
  }
  const tip = git(ctx, ['-C', wt, 'rev-parse', 'HEAD']);
  if (tip.code === 0) facts.headSha = tip.out.trim();
  if (HEAD_SHA.test(facts.headSha ?? '')) {
    const ancestor = git(ctx, ['-C', repo, 'merge-base', '--is-ancestor', facts.headSha, `refs/remotes/origin/${base}`]);
    if (ancestor.code === 0 || ancestor.code === 1) facts.ancestorOfBase = ancestor.code === 0;
  }
  facts.shared = worktreeShared(live.sessions, session, wt);
  const candidates = closeCandidates({
    launchWorktree: wt,
    artifactWorktrees: Array.from((artifacts ?? []).filter((item) => item['type'] === 'worktree'), (item) => realOrRaw(item['ref'])),
    hookCwd: typeof hookEntry?.['cwd'] === 'string' ? realOrRaw(hookEntry['cwd']) : null,
    worktrees: Array.from(worktrees, ({ path, branch: onBranch }) => ({ path, branch: onBranch, born: birthOf(path) })),
    mainWorktree,
    launchedAt,
    refs: refs.out,
  });
  facts.otherWork = candidates.ok ? otherWorkNotIntegrated(ctx, { repo, forge, base, wt, branch, candidates, listed: worktrees }) : null;

  const guard = cleanGuard(facts);
  if (!guard.ok) return refuse(guard.reasons);

  // 3. The cost, read only once nothing else refuses.
  const priced = sessionCost(session['sessionId']);
  if (priced === null) return refuse(['cost-unreadable']);
  ({ cost, bound } = priced);

  // 4. The gestures: the stop when the session occupies the worktree (done and failed too), then the removal of the worktree and the deletion of the local branch.
  let stop = null;
  if (OCCUPYING_STATES.includes(session['state'])) {
    try {
      stop = adapter.stopArgv(session['ref']);
    } catch {
      return refuse(['facts-unreadable']);
    }
    gestures.push({ gesture: 'stop', target: session['ref'], done: false });
  }
  const removal = { gesture: 'worktree-remove', target: wt, done: false };
  const deletion = { gesture: 'branch-d', target: branch, done: false };
  gestures.push(removal, deletion);
  if (!confirm) return show('closable', []);

  if (stop) {
    const stopped = execute(ctx, stop, { timeoutMs: 60_000, harness: true });
    if (stopped.code !== 0 || !waitForStop(ctx, adapter, session['sessionId'])) return refuse(['stop-failed']);
    gestures[0].done = true;
  }
  appendEvent(ctx, { event: 'closed', name: session['name'], ref: session['ref'] ?? undefined, sessionId: session['sessionId'] ?? undefined, state: 'closed' });

  // Never --force, never -D, never the branch of the remote: a gesture that fails ends the cleaning.
  const cleaned = { event: 'cleaned', name: session['name'], ref: session['ref'] ?? undefined, sessionId: session['sessionId'] ?? undefined, cost };
  const removed = execute(ctx, ['git', '-C', repo, 'worktree', 'remove', wt], { timeoutMs: 120_000 });
  if (removed.code === 0) {
    removal.done = true;
    cleaned['worktree'] = wt;
    const deleted = execute(ctx, ['git', '-C', repo, 'branch', '-d', '--', branch], { timeoutMs: 60_000 });
    if (deleted.code === 0) {
      deletion.done = true;
      cleaned['branch'] = branch;
    }
  }
  const complete = removal.done && deletion.done;
  appendEvent(ctx, { ...cleaned, partial: !complete });
  return show(complete ? 'done' : 'partial', complete ? [] : ['partial-cleanup']);
}

// ---------------------------------------------------------------------------------------------
// report, reply, write, deliver: the messages between sessions

const newLineId = () => `f-${randomBytes(8).toString('hex')}`;

/** The real top folder of the git worktree of the current folder, or `null`. */
function currentWorktree(ctx) {
  const probe = execute(ctx, ['git', 'rev-parse', '--show-toplevel']);
  const top = probe.out.trim();
  return probe.code === 0 && isAbsolute(top) ? realOrRaw(top) : null;
}

/**
 * Who is calling: never typed, found from the journal. A Claude caller whose id is in no journal line is `not-registered` (it was
 * not launched by this tool), except while a session launched without an id waits to be bound (then the repair is named).
 */
function resolveCaller(ctx, entries, hookEntries) {
  const claudeSessionId = ctx.launcherSessionId ?? undefined;
  try {
    return resolveThreadSender({ claudeSessionId, worktree: claudeSessionId ? null : currentWorktree(ctx) }, entries, hookEntries);
  } catch (error) {
    const waiting = threadSessions(entries).sessions.some((session) => session.open && session.lateBinding && session.harness === 'claude');
    if (error instanceof ThreadRefusal && error.code === 'sender-unresolved' && claudeSessionId && !waiting) {
      throw new Refusal('not-registered', 'this session was not launched by the sessions tool: its id is in no line of the journal');
    }
    throw error;
  }
}

function readMessageFile(file) {
  let text;
  try {
    text = readFileSync(resolve(file), 'utf8');
  } catch {
    throw new Refusal('prompt-unreadable', `--file cannot be read (${file})`);
  }
  if (text.trim() === '') throw new Refusal('prompt-empty', '--file is empty');
  return text.trimEnd();
}

/** The `origin` of a worktree read as a forge remote (`forgeFromRemote`), or `null`. */
function originOf(ctx, worktree) {
  const remote = git(ctx, ['-C', worktree, 'remote', 'get-url', 'origin']);
  return remote.code === 0 ? forgeFromRemote(remote.out.trim()) : null;
}

/** Subscribes the orchestrator to the merge of a change through the forge watcher; a failure only warns (the report is written). */
function subscribeOrchestrator(ctx, target, subscriber) {
  const watcher = join(TOOL_ROOT, 'scripts', 'forge-watch.mjs');
  const run = execute(ctx, [
    process.execPath, watcher, 'subscribe', '--forge', target.forge, '--host', target.host, '--project', target.project,
    '--change', String(target.change), '--until', 'merged', '--subscriber', subscriber,
  ], { timeoutMs: 15_000 });
  if (run.code !== 0) {
    warn(`the orchestrator could not be subscribed to ${target.project} !${target.change} (${(run.err || `exit ${run.code}`).trim().split('\n')[0].slice(0, 200)}): subscribe by hand with forge-watch.mjs subscribe`);
  }
}

function cmdReport(ctx, values) {
  const { file, json, name, from } = values;
  if (name !== undefined || from !== undefined) throw new Usage('report: the sender is never typed (there is no --name or --from); it is found from the current session');
  if (!file) throw new Usage('report: --file is required');
  let text;
  try {
    text = readFileSync(resolve(file), 'utf8');
  } catch {
    throw new Refusal('report-unreadable', `--file cannot be read (${file})`);
  }
  const report = parseReport(text);
  const entries = readJournal(ctx);
  const sender = resolveCaller(ctx, entries, readHookEntries(ctx));
  if (sender.role === 'orchestrator') throw new Refusal('orchestrator-cannot-report', 'the orchestrator does not send a report');
  const recipient = reportRecipient(entries, sender);
  if (!recipient) throw new Refusal('orchestrator-unresolved', 'no orchestrator address is registered: run "orchestrator --set --name <name>" first, then send the report again');
  if (recipient.warning) warn(recipient.warning);
  const registered = threadSessions(entries).sessions.filter((session) => session.number === sender.number).at(-1);

  const { change } = report;
  const record = buildLine({
    id: newLineId(), ts: new Date().toISOString(), from: sender.address, session_id: sender.session_id, harness: sender.harness,
    writer: 'command', kind: reportKind({ verdict: report.verdict, mr: change }),
    mr: change ? { project: change.project, number: change.number } : null, sha: report.sha, body: report.openPoints,
  });
  let subscription = null;
  if (report.verdict === 'done' && change) {
    const worktrees = [registered?.worktree, currentWorktree(ctx)].filter(Boolean);
    const origin = Array.from(worktrees, (worktree) => originOf(ctx, worktree)).find(Boolean) ?? null;
    subscription = subscriptionFor(change, origin);
    if (subscription.warning) warn(subscription.warning);
  }

  // Everything is checked: now write. The thread first (its lock may refuse), then the journal, then the watcher.
  appendLine(threadPaths(process.env), record, { env: process.env });
  const line = appendEvent(ctx, {
    event: 'report', name: sender.name, ref: registered?.ref ?? undefined, sessionId: sender.session_id, to: recipient.name,
    summary: reportSummary(report), detail: report.detail ?? undefined, verdict: report.verdict, change: change ?? undefined, sha: report.sha ?? undefined,
    integration: report.integration ?? undefined,
  });
  if (!line) warn('the report event was not recorded in the journal');
  if (subscription?.subscribe) subscribeOrchestrator(ctx, subscription.subscribe, orchestratorOf(entries).current.name);
  if (recipient.direction === 'to-launcher') {
    err(display`PENDING: report ${record.id} is addressed to ${recipient.name} (${recipient.address}), the session that launched this one, not to the orchestrator: tell it yourself, for example with "node ${join(TOOL_ROOT, 'scripts', 'thread.mjs')} say ${recipient.address} --file <file>"\n`);
  }
  if (json) printJson({ id: record.id, to: recipient.name, kind: record.kind });
  else out(display`${record.id}\n`);
  return 0;
}

/** The one open session of the tool called `name`, or a refusal. */
function singleTarget(entries, name) {
  const targets = openTargets(entries, name);
  if (targets.length === 0) throw new Refusal('target-not-found', `no open session of the tool is called "${name}"`);
  if (targets.length > 1) throw new Refusal('target-ambiguous', `${targets.length} open sessions are called "${name}"`);
  return targets[0];
}

/**
 * The adapter that can start a turn of a session of this harness: the one of the test seam (test mode only), else the one of the
 * table of the tool. `null` when there is none, or when it has no `turnArgv` (the verbs then refuse `harness-not-supported`).
 */
async function turnAdapter(ctx, harnessId) {
  let adapter = null;
  if (ctx.testAdapters) {
    const adapters = (await import(pathToFileURL(resolve(ctx.testAdapters)).href)).default;
    adapter = isObjectLike(adapters) && Object.hasOwn(adapters, harnessId) ? adapters[harnessId] : null;
  } else {
    adapter = adapterFor(harnessId);
  }
  return typeof adapter?.turnArgv === 'function' ? adapter : null;
}

const isObjectLike = (value) => value !== null && typeof value === 'object';

function requireTurnAdapter(adapter, harnessId) {
  if (!adapter) throw new Refusal('harness-not-supported', `the adapter of the harness "${harnessId}" cannot start a turn of a session here`);
}

/** The text of a turn: the message, then the instructions of the tool. Refuses a prompt that one argument cannot carry. */
function turnPrompt(text, name) {
  const prompt = `${text}${promptSuffix({ toolPath: TOOL_ROOT, name })}`;
  const check = validatePrompt(prompt);
  if (!check.ok) throw new Refusal(check.reason, `the final prompt (text plus instructions) must be non-empty, without NUL, and at most ${PROMPT_MAX} bytes`);
  return prompt;
}

/**
 * Starts one turn of an OpenCode session through its adapter, under the slot of that session (`session-busy` while a turn runs).
 * `beforeStart` runs once the slot is ours and nothing refused, right before the start. The `working` state of the session is
 * recorded just before the start: a send attempt invalidates any earlier verdict.
 */
async function startTurn(ctx, adapter, session, prompt, { beforeStart } = {}) {
  let argv;
  try {
    argv = adapter.turnArgv({ sessionId: session.sessionId, prompt });
  } catch (error) {
    throw new Refusal('invalid-turn', `the adapter could not build the command of the turn: ${error?.message ?? error}`);
  }
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((word) => typeof word !== 'string' || word === '' || word.includes('\u0000'))) {
    throw new Refusal('invalid-turn', 'the adapter did not return a command (a list of words)');
  }
  let cwd;
  try {
    if (session.worktree && statSync(session.worktree).isDirectory()) cwd = session.worktree;
  } catch {
    // Missing: warned below.
  }
  if (cwd === undefined) warn(`the worktree of ${session.name} is not a folder here; the turn starts in the current folder`);
  return withTurnSlot(process.env, session.sessionId, (slot) => {
    beforeStart?.();
    appendEvent(ctx, { event: 'state', name: session.name, ref: session.ref ?? undefined, sessionId: session.sessionId, state: 'working' });
    return slot.start({ argv, cwd });
  });
}

/** What `write` and `reply` do with an OpenCode session: one turn. Without `--wait` the command ends and the turn goes on. */
async function handToOpencode(ctx, session, text, { wait, json, verb }) {
  const adapter = await turnAdapter(ctx, 'opencode');
  requireTurnAdapter(adapter, 'opencode');
  if (session.sessionId === null) throw new Refusal('target-not-found', `${session.name} has no recorded session id: run "status" once the harness lists it`);
  const turn = await startTurn(ctx, adapter, session, turnPrompt(text, session.name));
  if (json) printJson({ name: session.name, delivery: 'turn', pid: turn.pid, log: turn.log });
  else out(display`${verb === 'reply' ? 'Reply' : 'Message'} handed to ${session.name} (pid ${turn.pid}); log: ${turn.log}\n`);
  if (!wait) {
    turn.detach();
    return 0;
  }
  const code = await turn.exited;
  if (code !== 0) err(display`The turn failed (exit ${code}); log: ${turn.log}\n`);
  return code === 0 ? 0 : 1;
}

async function cmdReply(ctx, values) {
  const { name, file, json } = values;
  if (!name || !file) throw new Usage('reply: --name and --file are required');
  const entries = readJournal(ctx);
  const caller = ctx.launcherSessionId;
  if (!caller || !orchestratorOf(entries).lineage.has(caller)) throw new Refusal('not-orchestrator', 'only a session of the lineage of the orchestrator can reply');
  const target = singleTarget(entries, name);
  if (target.harness === 'opencode') return handToOpencode(ctx, target, readMessageFile(file), { wait: false, json, verb: 'reply' });
  if (target.number === null) throw new Refusal('target-unnumbered', `${name} has no number (it was launched before numbers existed): it cannot read the thread`);
  const address = `S${target.number}`;
  const record = buildLine({
    id: newLineId(), ts: new Date().toISOString(), from: 'S0', session_id: caller, harness: 'claude', writer: 'command',
    kind: 'MESSAGE', to: [address], body: readMessageFile(file),
  });
  const paths = threadPaths(process.env);
  appendLine(paths, record, { env: process.env });
  const waiting = target.sessionId !== null && readPresence(paths, address)?.session_id === target.sessionId;
  if (!waiting) err(display`PENDING: ${record.id} is in the thread for ${address} (${name}), which has no armed wait: it reads the answer when it next runs "thread.mjs wait", or tell it so yourself\n`);
  if (json) printJson({ id: record.id, delivery: 'thread', to: address });
  else out(display`${record.id}: reply written to the thread for ${address}${waiting ? ' (wait armed)' : ''}\n`);
  return 0;
}

async function cmdWrite(ctx, values) {
  const { name, file, wait, json } = values;
  if (!name || !file) throw new Usage('write: --name and --file are required');
  const target = singleTarget(readJournal(ctx), name);
  if (target.harness !== 'opencode') throw new Refusal('target-not-opencode', `${name} is not an OpenCode session: a Claude session reads the thread, answer it with "reply"`);
  return handToOpencode(ctx, target, readMessageFile(file), { wait: Boolean(wait), json, verb: 'write' });
}

/** Delivers one thread MESSAGE to one OpenCode recipient: `{ delivered, reason?, pid?, log? }`. Never throws for a refusal. */
async function deliverOne(ctx, paths, message, entries, { address, session }, adapter) {
  if (!session) return { delivered: false, reason: 'target-not-found' };
  const state = deliveryState(paths, message.id, address);
  if (state === 'sent') return { delivered: false, reason: 'already-delivered' };
  if (state === 'attempted') return { delivered: false, reason: 'delivery-uncertain' };
  if (!adapter) return { delivered: false, reason: 'harness-not-supported' };
  const record = (outcome) => appendDelivery(paths, { id: message.id, to: address, session_id: session.sessionId, state: outcome });
  let attempted = false;
  try {
    const prompt = turnPrompt(deliveryText(message, entries), session.name);
    const turn = await startTurn(ctx, adapter, session, prompt, { beforeStart: () => { record('attempted'); attempted = true; } });
    try {
      record('sent');
    } catch (error) {
      warn(`the turn for ${address} started but its confirmation could not be recorded: ${error.message}`);
    }
    turn.detach();
    return { delivered: true, pid: turn.pid, log: turn.log };
  } catch (error) {
    const reason = error instanceof ThreadRefusal ? error.code : error instanceof Refusal ? error.refusal : null;
    if (reason === null) throw error;
    if (!attempted) return { delivered: false, reason };
    try {
      record('failed');
    } catch (failure) {
      warn(`the delivery to ${address} failed and could not be recorded: ${failure.message}`);
    }
    return { delivered: false, reason: 'envoi-opencode' };
  }
}

async function cmdDeliver(ctx, values) {
  const { id, json } = values;
  if (!id) throw new Usage('deliver: --id <f-id> is required');
  if (!THREAD_ID_RE.test(id)) throw new Usage('deliver: --id must look like f-<16 hex>');
  const paths = threadPaths(process.env);
  const { records, warnings } = readThread(paths);
  for (const line of warnings) err(display`${line}\n`);
  const message = records.find((record) => record.id === id);
  if (!message) throw new Refusal('message-not-found', `no thread line has the id ${id}`);
  if (message.kind !== 'MESSAGE') throw new Refusal('not-a-message', `${id} is a ${message.kind} line, not a MESSAGE`);
  const entries = readJournal(ctx);
  // Only OpenCode recipients are delivered here: S0 and the Claude sessions read the thread themselves.
  const recipients = deliveryRecipients(message, entries);
  if (recipients.length === 0) throw new Refusal('target-not-opencode', `${id} has no OpenCode recipient`);
  const adapter = await turnAdapter(ctx, 'opencode');
  const results = [];
  for (const recipient of recipients) results.push({ address: recipient.address, ...await deliverOne(ctx, paths, message, entries, recipient, adapter) });
  const failed = results.filter((result) => !result.delivered && result.reason !== 'already-delivered');
  if (json) printJson({ id: message.id, results });
  else {
    for (const result of results) {
      if (result.delivered) out(display`${result.address}: delivered (pid ${result.pid}); log: ${result.log}\n`);
      else if (result.reason === 'already-delivered') out(display`${result.address}: already delivered\n`);
      else err(display`${result.address}: not delivered (${result.reason})\n`);
    }
  }
  return failed.length > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// questions: what the sessions ask their human (read only)

function readTextOrEmpty(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function cmdQuestions(ctx, values) {
  const { all, json } = values;
  const folder = join(stateRoot(process.env), 'questions');
  const list = questionList({
    askedLines: parseLines(readTextOrEmpty(join(folder, 'asked.jsonl'))),
    answeredLines: parseLines(readTextOrEmpty(join(folder, 'answered.jsonl'))),
    entries: readJournal(ctx),
    all: all === true,
  });
  if (json) printJson(list);
  else if (list.length === 0) out(all ? '(no question)\n' : '(no pending question)\n');
  else out(`${Array.from(list, (item) => display`${item.name}  ${item.header}  ${item.ts}${item.answered ? '  answered' : ''}`).join('\n')}\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// fix: a red pipeline goes back to the worktree that `close --work-pushed` left in place

/** The last event of a change in the stream of the forge watcher (`<state>/forge-watch/events.jsonl`); `null` when there is none. */
function readLastChangeEvent(ctx, project, change) {
  let text;
  try {
    text = readFileSync(join(stateRoot({ ...process.env, HOME: ctx.home }), 'forge-watch', 'events.jsonl'), 'utf8');
  } catch {
    return null;
  }
  return lastChangeEvent(readJsonl(text, readEventLine).values, project, change);
}

async function cmdFix(ctx, values) {
  const { change: changeArg, repo: repoArg, 'dry-run': dryRun, json } = values;
  if (changeArg === undefined) throw new Usage('fix: --change <n> is required');
  if (!/^[1-9]\d*$/.test(changeArg) || !validateChange(Number(changeArg))) throw new Usage('fix: --change needs a positive integer');
  const change = Number(changeArg);
  const adapter = requireAdapter(values);

  const common = git(ctx, ['-C', resolve(repoArg ?? process.cwd()), 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const commonDir = common.out.trim();
  if (common.code !== 0 || !isAbsolute(commonDir) || basename(commonDir) !== '.git') throw new Refusal('repository-unreadable', 'the repository cannot be read');
  const repo = realOrRaw(dirname(commonDir));
  const origin = git(ctx, ['-C', repo, 'config', '--get', 'remote.origin.url']);
  const forge = origin.code === 0 ? forgeFromRemote(origin.out.trim()) : null;
  if (!forge || (forge.forge !== 'glab' && forge.forge !== 'gh')) throw new Refusal('forge-unreadable', 'the remote of the repository is not a forge that the tool can ask');
  const host = forge.forge === 'glab' ? forge.host : ['github', 'com'].join('.');
  const project = forge.forge === 'glab' ? forge.path : `${forge.owner}/${forge.repo}`;
  const read = execute(ctx, (forge.forge === 'glab' ? gitlabChangeArgv : githubChangeArgv)({ host, project, change }));
  const response = readHttpResponse(read.out);
  const facts = classifyHttp({ code: read.code, response }).kind === 'ok' ? changeFacts(forge.forge, response.body) : null;

  const { snap, entries } = photograph(ctx, adapter, { record: false });
  const kept = facts && facts.branch !== '' ? keptWorktree(entries, facts.branch) : null;
  let worktree = null;
  let occupied = false;
  if (kept) {
    const listed = repoWorktrees(ctx, repo)?.some((item) => item.path === realOrRaw(kept.worktree)) ?? false;
    const exists = listed && isAbsolute(kept.worktree) && statSync(kept.worktree, { throwIfNoEntry: false })?.isDirectory() === true;
    worktree = { exists };
    if (exists) {
      const inside = (...args) => git(ctx, ['-C', kept.worktree, '--no-optional-locks', ...args]);
      const branch = inside('branch', '--show-current');
      const head = inside('rev-parse', '--verify', 'HEAD');
      const status = inside('status', '--porcelain');
      Object.assign(worktree, {
        branch: branch.code === 0 ? branch.out.trim() : null,
        head: head.code === 0 ? head.out.trim() : null,
        clean: status.code === 0 ? status.out.trim() === '' : null,
      });
      const where = realOrRaw(kept.worktree);
      occupied = snap.sessions.some((session) => session['state'] !== 'closed' && !session['unmanaged']
        && [session['worktree'], ...entries.filter((line) => line['event'] === 'assigned' && line['sessionId'] === session['sessionId']).map((line) => line['worktree'])]
          .some((path) => typeof path === 'string' && realOrRaw(path) === where));
    }
  }
  const event = readLastChangeEvent(ctx, project, change);
  const reasons = judgeFix({ change: facts, session: kept, worktree, occupied, event });
  if (reasons.length > 0) {
    if (json) printJson({ ok: false, reasons });
    else {
      err('Fix refused:\n');
      for (const reason of reasons) err(display`  - ${reason}: ${fixAdvice(reason)}\n`);
    }
    return 1;
  }

  let trace = null;
  const jobId = jobIdOf(event?.url);
  if (jobId && forge.forge === 'glab') {
    const traced = execute(ctx, ['glab', 'api', '--hostname', host, `projects/${encodeURIComponent(project)}/jobs/${jobId}/trace`], { timeoutMs: 60_000 });
    if (traced.code === 0) trace = traceTail(traced.out, { homeDir: ctx.home });
    else warn('the trace of the red job could not be read: the brief points to the job link');
  }
  const { name, slug } = fixName({ change, sha: facts.sha });
  const brief = fixBrief({
    project, change, sha: facts.sha, branch: facts.branch, target: facts.target, worktree: kept.worktree, url: facts.url, job: event?.job, jobUrl: event?.url, trace,
  });
  if (dryRun) {
    if (json) printJson({ ok: true, dryRun: true, name, worktree: kept.worktree, brief });
    else out(display`Dry run: nothing written, nothing launched. Would start the session "${name}" (tier standard) in ${kept.worktree}.\n${brief}\n`);
    return 0;
  }
  const plan = snap.sessions.find((session) => session['sessionId'] === kept.sessionId)?.['plan'];
  if (!plan) throw new Refusal('plan-unknown', 'the plan of the stopped session is unknown: start a session by hand');
  const folder = join(stateRoot({ ...process.env, HOME: ctx.home }), 'corrections');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // The folder is a real folder of this tool, closed to others; the brief is a NEW file under a name that cannot be guessed, created
  // with O_EXCL (a link or a file that was put there is never written through).
  if (!lstatSync(folder).isDirectory()) throw new Refusal('state-unsafe', `${folder} is not a folder`);
  chmodSync(folder, 0o700);
  const file = join(folder, `${slug}-${randomBytes(6).toString('hex')}.md`);
  writeFileSync(file, brief, { mode: 0o600, flag: 'wx' });
  return cmdLaunch(ctx, { name, plan, worktree: kept.worktree, tier: 'standard', 'prompt-file': file, confirm: true, json, harness: values.harness });
}

// ---------------------------------------------------------------------------------------------
// close-after-merge

function cmdCloseAfterMerge(ctx, values) {
  const change = Number(values.change);
  if (!/^\d+$/.test(values.change ?? '') || !validateChange(change)) throw new Usage('--change needs a positive integer');
  const adapter = requireAdapter(values);
  const refuse = (reason, detail = reason) => { throw new Refusal(reason, detail); };
  if (ctx.overrideActive && !ctx.testMode) refuse('test-override', 'test overrides require MAGCC_SESSIONS_TEST=1');

  const common = git(ctx, ['-C', resolve(values.repo ?? process.cwd()), 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const commonDir = common.out.trim();
  if (common.code !== 0 || !isAbsolute(commonDir) || basename(commonDir) !== '.git') refuse('repository-unreadable');
  const repo = realOrRaw(dirname(commonDir));
  const { config, error } = readRepositoryConfig(repo);
  if (error) refuse('config-refused', error);
  const origin = git(ctx, ['-C', repo, 'config', '--get', 'remote.origin.url']);
  const forge = origin.code === 0 ? forgeFromRemote(origin.out.trim()) : null;
  if (!forge || forge.forge === 'local') refuse('forge-unreadable');

  let base = config.baseBranch;
  if (base === undefined) {
    const remoteHead = git(ctx, ['-C', repo, 'ls-remote', '--symref', 'origin', 'HEAD']);
    base = remoteHead.code === 0 ? /^ref: refs\/heads\/([^\t]+)\tHEAD$/m.exec(remoteHead.out)?.[1] : undefined;
  }
  if (!base || git(ctx, ['-C', repo, 'check-ref-format', `refs/heads/${base}`]).code !== 0) refuse('base-branch-unreadable');
  const argv = forge.forge === 'glab'
    ? gitlabChangeArgv({ host: forge.host, project: forge.path, change })
    : githubChangeArgv({ host: ['github', 'com'].join('.'), project: `${forge.owner}/${forge.repo}`, change });
  const result = execute(ctx, argv);
  const response = readHttpResponse(result.out);
  if (classifyHttp({ code: result.code, response }).kind !== 'ok') refuse('change-unreadable');
  const approved = afterMergeChange(forge.forge, response.body, base);
  if (approved.reason) refuse(approved.reason);
  const { branch } = approved;
  if (git(ctx, ['-C', repo, 'check-ref-format', `refs/heads/${branch}`]).code !== 0) refuse('change-unreadable');

  let journal;
  try {
    journal = parseJournal(readFileSync(journalPath(ctx.dir), 'utf8'));
  } catch (failure) {
    if (failure.code !== 'ENOENT') refuse('registry-unreadable');
    journal = { entries: [], warnings: [] };
  }
  if (journal.warnings.length > 0) refuse('registry-unreadable');
  const { entries } = journal;
  const worktrees = repoWorktrees(ctx, repo);
  if (!worktrees?.length) refuse('repository-unreadable');
  const launched = entries.filter((entry) => entry.event === 'launched' && entry.repo && entry.worktree
    && realOrRaw(entry.repo) === repo && (entry.branch === branch || (!entry.branch
      && worktrees.some((item) => item.path === realOrRaw(entry.worktree) && item.branch === branch))));
  if (launched.length === 0) {
    out(`nothing closed: no session on ${branch}\n`);
    return 0;
  }

  const live = readLive(ctx, adapter);
  if (!live.readable) refuse('facts-unreadable');
  const { sessions, orchestrator } = snapshot(entries, [], live.sessions);
  const targets = sessions.filter((session) => launched.some((entry) => entry.sessionId
    ? entry.sessionId === session.sessionId
    : entry.ref ? entry.ref === session.ref : entry.name === session.name && entry.ts === session.launchedAt));
  const paths = new Set(launched.map((entry) => realOrRaw(entry.worktree)));
  const open = targets.filter((session) => session.state !== 'closed');
  if (targets.length === 0 || paths.size !== 1 || open.length > 1) refuse('session-ambiguous');
  const [wt] = paths;
  const caller = adapter.callerSessionId(process.env);
  for (const session of targets) {
    if ((caller && session.sessionId === caller)
      || (orchestrator && (session.name === orchestrator.name
        || (session.sessionId && session.sessionId === orchestrator.sessionId)
        || (session.pid && session.pid === orchestrator.pid)))) refuse('self');
    if (session.pid) {
      const holds = hasProcessAncestor(session.pid, ctx.selfPid, (pid) => parentPid(readProcStat(ctx, pid)));
      if (holds === true) refuse('self');
      if (holds === null) refuse('facts-unreadable');
    }
  }
  const [primary] = worktrees;
  if (wt === primary.path || !worktrees.some((item) => item.path === wt && item.branch === branch)) refuse('not-linked-worktree');
  if (sessions.some((session) => !targets.includes(session) && session.state !== 'closed'
    && session.worktree && realOrRaw(session.worktree) === wt)) refuse('worktree-shared');

  const readTip = () => {
    const current = git(ctx, ['-C', wt, 'branch', '--show-current']);
    const head = git(ctx, ['-C', wt, 'rev-parse', 'HEAD']);
    if (current.code !== 0 || current.out.trim() !== branch || head.code !== 0 || !HEAD_SHA.test(head.out.trim())) refuse('worktree-changed');
    return head.out.trim();
  };
  const checkClean = () => {
    const status = git(ctx, ['-C', wt, 'status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=all', '--ignore-submodules=none']);
    if (status.code !== 0) refuse('facts-unreadable');
    const dirty = afterMergeDirtyPath(status.out);
    if (dirty !== null) refuse('worktree-dirty', `worktree-dirty: ${dirty}`);
  };

  if (execute(ctx, ['git', '-C', repo, 'fetch', 'origin'], { timeoutMs: 120_000 }).code !== 0) refuse('fetch-failed');
  const headSha = readTip();
  checkClean();
  const ancestor = git(ctx, ['-C', repo, 'merge-base', '--is-ancestor', headSha, `refs/remotes/origin/${base}`]);
  if (ancestor.code !== 0) refuse(ancestor.code === 1 ? 'not-integrated' : 'facts-unreadable');
  const target = open[0] ?? targets[0];
  const shared = worktreeShared(live.sessions.filter((session) => !targets.some((item) => item.sessionId === session.sessionId)), target, wt);
  const branchQuery = collectCommands({ repo, forge, base, branches: [{ name: branch }] }).find(({ key }) => key.startsWith('change:'));
  const branchResult = execute(ctx, [...branchQuery.argv.slice(0, -1), '-i', branchQuery.argv.at(-1)]);
  const branchResponse = readHttpResponse(branchResult.out);
  const branchChanges = judgeChanges(forge.forge, branchResponse?.status === 200 ? branchResponse.body : null, { branch, base });
  const guard = cleanGuard({
    state: target.state, linked: true, shared, clean: true, protectedBranch: [...PROTECTED_BRANCHES, base].includes(branch),
    change: { ...branchChanges, merged: approved.change.merged }, headSha, ancestorOfBase: true, otherWork: false,
  });
  if (!guard.ok) refuse(guard.reasons[0], guard.reasons.join(', '));

  if (open.length > 0) {
    if (OCCUPYING_STATES.includes(target.state)) {
      if (!target.pid || !target.ref) refuse('facts-unreadable');
      const stopped = execute(ctx, adapter.stopArgv(target.ref), { harness: true });
      if (stopped.code !== 0 || !waitForStop(ctx, adapter, target.sessionId)) refuse('stop-failed');
    }
    appendEvent(ctx, { event: 'closed', name: target.name, ref: target.ref ?? undefined, sessionId: target.sessionId ?? undefined, state: 'closed' });
  }
  if (readTip() !== headSha) refuse('worktree-changed');
  checkClean();
  const removed = execute(ctx, ['git', '-C', repo, 'worktree', 'remove', wt], { timeoutMs: 120_000 });
  if (removed.code !== 0) refuse('partial-cleanup', `worktree removal failed: ${wt}`);
  const checkedOut = git(ctx, ['-C', repo, 'branch', '--show-current']);
  const cleanBase = git(ctx, ['-C', repo, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
  if (checkedOut.code === 0 && checkedOut.out.trim() === base && cleanBase.code === 0 && cleanBase.out === '') {
    const updated = git(ctx, ['-C', repo, 'merge', '--ff-only', '--no-overwrite-ignore', `refs/remotes/origin/${base}`]);
    if (updated.code !== 0) warn('the primary checkout could not be fast-forwarded');
  } else {
    warn('the primary checkout was not updated: it is not clean and on the base branch');
  }
  const deleted = git(ctx, ['-C', repo, 'branch', '-d', '--', branch]);
  const partial = deleted.code !== 0;
  appendEvent(ctx, { event: 'cleaned', name: target.name, ref: target.ref ?? undefined, sessionId: target.sessionId ?? undefined,
    worktree: wt, ...(partial ? {} : { branch }), partial });
  if (partial) refuse('partial-cleanup', `removed worktree ${wt}; local branch ${branch} could not be deleted`);
  out(display`closed ${targets.map(({ name }) => name).join(', ')} !${change} worktree=removed branch=deleted\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// The command line

const COMMON = { dir: { type: 'string' }, harness: { type: 'string' }, config: { type: 'string' } };
const COMMANDS = {
  launch: {
    options: {
      ...COMMON,
      name: { type: 'string' }, plan: { type: 'string' }, worktree: { type: 'string' }, tier: { type: 'string' }, 'prompt-file': { type: 'string' },
      'add-dir': { type: 'string', multiple: true }, 'permission-mode': { type: 'string' }, confirm: { type: 'boolean' }, json: { type: 'boolean' },
      'harness-option': { type: 'string', multiple: true }, proposal: { type: 'string' },
    },
    run: cmdLaunch,
  },
  propose: {
    options: {
      ...COMMON,
      name: { type: 'string' }, plan: { type: 'string' }, worktree: { type: 'string' }, tier: { type: 'string' }, 'prompt-file': { type: 'string' },
      'add-dir': { type: 'string', multiple: true }, 'permission-mode': { type: 'string' }, confirm: { type: 'boolean' }, json: { type: 'boolean' },
      'harness-option': { type: 'string', multiple: true }, proposal: { type: 'string' },
    },
    run: cmdPropose,
  },
  withdraw: { options: { ...COMMON, proposal: { type: 'string' }, json: { type: 'boolean' } }, run: cmdWithdraw },
  orchestrator: { options: { ...COMMON, set: { type: 'boolean' }, name: { type: 'string' }, json: { type: 'boolean' } }, run: cmdOrchestrator },
  verdict: {
    options: { ...COMMON, name: { type: 'string' }, closable: { type: 'boolean' }, remaining: { type: 'boolean' }, pushed: { type: 'boolean' } },
    run: cmdVerdict,
  },
  assign: { options: { ...COMMON, name: { type: 'string' }, worktree: { type: 'string' }, branch: { type: 'string' } }, run: cmdAssign },
  report: { options: { ...COMMON, file: { type: 'string' }, json: { type: 'boolean' }, name: { type: 'string' }, from: { type: 'string' } }, run: cmdReport },
  reply: { options: { ...COMMON, name: { type: 'string' }, file: { type: 'string' }, json: { type: 'boolean' } }, run: cmdReply },
  write: { options: { ...COMMON, name: { type: 'string' }, file: { type: 'string' }, wait: { type: 'boolean' }, json: { type: 'boolean' } }, run: cmdWrite },
  deliver: { options: { ...COMMON, id: { type: 'string' }, json: { type: 'boolean' } }, run: cmdDeliver },
  questions: { options: { ...COMMON, all: { type: 'boolean' }, json: { type: 'boolean' } }, run: cmdQuestions },
  status: { options: { ...COMMON, json: { type: 'boolean' } }, run: cmdStatus },
  open: { options: { ...COMMON, name: { type: 'string' }, launcher: { type: 'string' }, json: { type: 'boolean' } }, run: cmdOpen },
  view: { options: { ...COMMON, name: { type: 'string' }, lines: { type: 'string' } }, run: cmdView },
  resume: { options: { ...COMMON, name: { type: 'string' }, all: { type: 'boolean' }, confirm: { type: 'boolean' }, json: { type: 'boolean' } }, run: cmdResume },
  attach: { options: { ...COMMON }, run: cmdAttach },
  close: {
    options: {
      ...COMMON, 'session-id': { type: 'string' }, check: { type: 'boolean' }, json: { type: 'boolean' }, base: { type: 'string' }, forge: { type: 'string' },
      'work-pushed': { type: 'boolean' }, 'relieved-by': { type: 'string' }, force: { type: 'boolean' }, reason: { type: 'string' },
    },
    positionals: 1,
    run: cmdClose,
  },
  'close-batch': { options: { ...COMMON, confirm: { type: 'boolean' }, json: { type: 'boolean' } }, run: cmdCloseBatch },
  'forced-closures': { options: { ...COMMON, since: { type: 'string' }, json: { type: 'boolean' } }, run: cmdForcedClosures },
  fix: { options: { ...COMMON, change: { type: 'string' }, repo: { type: 'string' }, 'dry-run': { type: 'boolean' }, json: { type: 'boolean' } }, run: cmdFix },
  'close-and-clean': {
    options: {
      ...COMMON, 'session-id': { type: 'string' }, confirm: { type: 'boolean' }, json: { type: 'boolean' }, base: { type: 'string' }, forge: { type: 'string' },
    },
    positionals: 1,
    run: cmdCleanClose,
  },
  list: { options: { ...COMMON, json: { type: 'boolean' } }, run: cmdList },
  'close-after-merge': { options: { ...COMMON, change: { type: 'string' }, repo: { type: 'string' } }, run: cmdCloseAfterMerge },
};

function cmdList(ctx, values) {
  const { json, harness } = values;
  const adapter = harness === 'none' ? null : adapterOf(values);
  const live = readLive(ctx, adapter, { quiet: true });
  const result = listSessions({ dir: ctx.dir, liveSessions: live.readable ? live.sessions : null });
  if (json) printJson(result);
  else if (result.sessions.length === 0) out('(no session)\n');
  else out(`${Array.from(result.sessions, formatLine).join('\n')}\n`);
  return 0;
}

function usageError(message) {
  err(display`${message}\n` + USAGE);
  return 2;
}

/** The exit code of an error thrown by a command (a message on stderr). */
function failure(error) {
  if (error instanceof Usage || (error && typeof error === 'object' && String(error['code']).startsWith('ERR_PARSE_ARGS'))) {
    return usageError(error['message']);
  }
  if (error instanceof Refusal || typeof error?.refusal === 'string') {
    err(display`Refused (${error.refusal}): ${error['message']}\n`);
    return 1;
  }
  if (error instanceof ThreadRefusal) {
    err(display`Refused (${error.code}): ${error['message']}\n`);
    return 1;
  }
  if (error instanceof ConfigRefusal) {
    err(`${error.message}\n`);
    return 1;
  }
  err(display`Failed: ${error?.['message'] ?? error}\n`);
  return 1;
}

/** The command line; returns the exit code. */
export async function run(argv) {
  const [command, ...rest] = argv;
  if (command === undefined) return usageError('missing command');
  if (!Object.hasOwn(COMMANDS, command)) return usageError(`unknown command: ${command}`);
  const spec = COMMANDS[command];
  const environment = readEnvironment();
  const ctx = { ...environment, overrideActive: environment.harnessBin !== null || environment.settings !== null };
  try {
    const parsed = parseArgs({ args: rest, options: spec.options, allowPositionals: true });
    const { positionals, values } = parsed;
    const expected = spec.positionals ?? 0;
    if (positionals.length > expected && expected === 0) throw new Usage(`unexpected argument: ${[command, ...positionals].join(' ')}`);
    const { dir } = values;
    if (dir !== undefined) ctx.dir = dir;
    ctx.config = loadSessionsConfig(ctx, values.config);
    ctx.harnessId = values.harness ?? DEFAULT_HARNESS;
    return await spec['run'](ctx, values, positionals);
  } catch (error) {
    return failure(error);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.on('error', onStdoutError);
  process.exitCode = await run(process.argv.slice(2));
}
