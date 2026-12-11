// Generated from setup/hooks/impl/session-end.mjs — do not edit by hand.
// Hook "session-end": closes the registry entry opened by session-start, with `endedAt` and
// `status: "ended"`. When the entry is missing or unreadable it writes a minimal one rather than
// lose the closing. Never blocks.

import { fileURLToPath } from 'node:url';
import { deriveSessionKey } from './lib/plan-marker.mjs';
import { updateSessionEntry } from './lib/sessions-registry.mjs';

export function evaluate(payload) {
  try {
    const sessionId = deriveSessionKey(payload);
    updateSessionEntry(sessionId, (previous) => {
      const endedAt = new Date().toISOString();
      // A JSON list is not an entry: fall back to the minimal one.
      return previous && typeof previous === 'object' && !Array.isArray(previous)
        ? { ...previous, endedAt, status: 'ended' }
        : { sessionId, endedAt, status: 'ended' };
    });
  } catch {
    // Not blocking, whatever happens.
  }
  return { block: false };
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export async function main() {
  try {
    evaluate(await readStdinJson());
  } catch {
    // A tracking hook never blocks: exit 0 whatever happens.
  }
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
