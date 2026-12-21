// turn-io.mjs: starts ONE turn of an OpenCode session, under a slot that lets a single turn run at a time. Thin: the adapter of the
// harness builds the command (`turnArgv({ sessionId, prompt })`, an array of words); this module only starts it and keeps track of it.
//
// OpenCode has no process between two turns, so a message is delivered by starting a turn. While a turn runs, a second one must not
// start (`session-busy`). The slot is a file `<state root>/sessions/turns/<session id>.turn` that holds `{ schema, pid, ts, log }` of
// the process of the running turn; the turn runs while that process is alive. A short exclusive lock (`<session id>.lock`, a leaf
// lock) covers the check and the start, so that two starts at the same moment cannot both pass. The output of a turn goes to a log
// file of the same folder (`0600`). Folders are `0700`, files `0600`, a symbolic link is never followed.
//
// A turn that ended leaves its file behind: the next start sees a dead process (or a zombie) and goes on. A file older than 12 hours
// is not trusted either (a process id may have been reused).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';

import { acquireLock, numberDirectory } from './thread-io.mjs';
import { ThreadRefusal } from './thread-core.mjs';

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_TRUNC, O_NOFOLLOW } = fs.constants;
const SLOT_LOCK_WAIT_MS = 2000;
/** A turn file older than this is not believed (the process id may belong to something else by now). */
const TURN_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/**
 * The variables by which a Claude session says who it is (`resolveThreadSender` and `resolveCaller` read `CLAUDE_CODE_SESSION_ID` before
 * anything else). A turn of an OpenCode session must not carry them: it would sign as the session of its caller (the orchestrator, `S0`)
 * instead of being found by its worktree.
 */
export const SESSION_IDENTITY_VARIABLES = Object.freeze(['CLAUDE_CODE_SESSION_ID']);

/** The environment of the child of a turn: the one of this process without the identity of the caller's Claude session. */
export function turnEnvironment(env = process.env) {
  const clean = { ...env };
  for (const key of SESSION_IDENTITY_VARIABLES) delete clean[key];
  return clean;
}

const safeName = (sessionId) => String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_');

/** Is the process alive? A zombie (it ended, nobody collected it yet) is not. */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (error) { if (error.code !== 'EPERM') return false; }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { return true; }
}

function readTurn(file) {
  let fd;
  try { fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW); } catch { return null; }
  try {
    const turn = JSON.parse(fs.readFileSync(fd, 'utf8'));
    const age = Date.now() - Date.parse(turn?.ts);
    return Number.isInteger(turn?.pid) && Number.isFinite(age) && age >= 0 && age < TURN_MAX_AGE_MS ? turn : null;
  } catch { return null; } finally { fs.closeSync(fd); }
}

function writeTurn(file, record) {
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600);
  try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, `${JSON.stringify(record)}\n`); } finally { fs.closeSync(fd); }
}

/**
 * Runs `action(slot)` while no turn of `sessionId` is running, under the slot lock. `slot.start({ argv, cwd })` starts the turn
 * and returns `{ pid, log, exited, detach }` (`exited` resolves to the exit code of the turn; `detach()` lets this process end
 * without waiting for the turn); it throws `envoi-opencode` when the command
 * cannot be started. Refuses with `session-busy` when a turn runs, or when the lock stays taken. The lock is released as soon as
 * `action` returns, not when the turn ends.
 */
export async function withTurnSlot(env, sessionId, action) {
  const directory = join(numberDirectory(env), 'turns');
  const name = safeName(sessionId);
  const release = acquireLock(join(directory, `${name}.lock`), { code: 'session-busy', waitMs: SLOT_LOCK_WAIT_MS });
  try {
    const slotFile = join(directory, `${name}.turn`);
    const running = readTurn(slotFile);
    if (running && processAlive(running.pid)) throw new ThreadRefusal('session-busy', 'A turn of this session is still running');
    return await action({
      start({ argv, cwd }) {
        const log = join(directory, `${name}-${randomBytes(6).toString('hex')}.log`);
        const fd = fs.openSync(log, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
        let child;
        try {
          child = spawn(argv[0], argv.slice(1), { cwd, detached: true, stdio: ['ignore', fd, fd], env: turnEnvironment(process.env) });
        } finally { fs.closeSync(fd); }
        child.on('error', () => {});
        if (!Number.isInteger(child.pid)) throw new ThreadRefusal('envoi-opencode', `Could not start the turn; log: ${log}`);
        writeTurn(slotFile, { schema: 1, pid: child.pid, ts: new Date().toISOString(), log });
        const exited = new Promise((resolve) => {
          child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
          child.on('error', () => resolve(1));
        });
        return { pid: child.pid, log, exited, detach: () => child.unref() };
      },
    });
  } finally { release(); }
}
