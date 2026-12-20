// A detached Node process owns the client and appends exactly one exit event.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);

export function runSupervisedTurn({ argv, sessionId, cwd, journal, sentAt, env, stdio = 'ignore' }) {
  const args = [script, journal, sessionId, sentAt, ...argv];
  return spawn(process.execPath, args, { cwd, env, detached: true, stdio });
}

function appendExit(journal, fields) {
  const line = Buffer.from(`${JSON.stringify({ ts: new Date().toISOString(), event: 'run.exited', ...fields })}\n`);
  if (line.length >= 4096) throw new Error('exit event exceeds the append limit');
  mkdirSync(dirname(journal), { recursive: true, mode: 0o700 });
  const fd = openSync(journal, 'a', 0o600);
  try {
    if (writeSync(fd, line) !== line.length) throw new Error('short append');
  } finally {
    closeSync(fd);
  }
}

async function supervise([journal, sessionId, sentAt, file, ...args]) {
  const client = spawn(file, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  const forward = (signal) => client.kill(signal);
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  const result = await new Promise((resolve) => {
    client.once('error', () => resolve({ exitCode: 127, signal: null }));
    client.once('exit', (code, signal) => resolve({ exitCode: code ?? (128 + (constants.signals[signal] ?? 0)), signal }));
  });
  try {
    appendExit(journal, { sessionId, cwd: process.cwd(), sentAt, ...result });
  } catch {
    console.error('WARN: could not record the OpenCode client exit');
  }
  return result.exitCode;
}

if (process.argv[1] === script) process.exitCode = await supervise(process.argv.slice(2));
