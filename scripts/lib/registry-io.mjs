// registry-io.mjs: reads the session registry from the disk, for the commands that only look at it (`thread.mjs`).
//
// The registry is the folder of `sessions.mjs`: `MAGCC_SESSIONS_DIR`, else `~/.magcc/sessions`. It holds the append-only journal
// (`journal.jsonl`) and the `<sessionId>.json` entries of the hooks. This module only READS: nothing is created or written.

import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { journalPath, parseJournal } from './sessions-core.mjs';

/** The folder of the registry, from the environment. */
export function registryDirectory(env = process.env) {
  return env.MAGCC_SESSIONS_DIR || join(env.HOME || homedir(), '.magcc', 'sessions');
}

/** The journal lines and the hook entries of a registry folder: `{ entries, hookEntries, warnings }`. A missing folder is an empty registry. */
export function readRegistry(directory) {
  let text = '';
  try { text = readFileSync(journalPath(directory), 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const { entries, warnings } = parseJournal(text);
  let files = [];
  try { files = readdirSync(directory).filter((file) => file.endsWith('.json')); } catch { /* No folder: no hook entry. */ }
  const hookEntries = [];
  for (const file of files) {
    try {
      const entry = JSON.parse(readFileSync(join(directory, file), 'utf8'));
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) hookEntries.push(entry);
    } catch { /* An unreadable entry is ignored. */ }
  }
  return { entries, hookEntries, warnings };
}
