// Generated from setup/hooks/impl/session-start.mjs — do not edit by hand.
// Hook "session-start": records the opening of the session in the registry
// (`<sessionId>.json` in the folder given by lib/sessions-registry.mjs). Never blocks: any I/O
// error is swallowed.
//
// The harness can fire SessionStart again with the same session id (resume), so a reopened entry
// keeps its `artifacts`; pid, cwd, startedAt and status are renewed and `endedAt` is dropped.

import { fileURLToPath } from 'node:url';
import { deriveSessionKey } from './lib/plan-marker.mjs';
import { updateSessionEntry } from './lib/sessions-registry.mjs';

export function evaluate(payload) {
  try {
    const sessionId = deriveSessionKey(payload);
    updateSessionEntry(sessionId, (prev) => {
      const fresh = {
        sessionId,
        // The parent of the hook process: the harness that launched it.
        pid: process['ppid'],
        cwd: (payload && payload.cwd) ?? process.cwd(),
        startedAt: new Date().toISOString(),
        status: 'open',
      };
      if (prev?.artifacts) fresh.artifacts = prev.artifacts;
      if (prev?.artifactsIncomplete === true) fresh.artifactsIncomplete = true;
      return fresh;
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
