// Generated from setup/hooks/session-start.toml — do not edit by hand.

import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const HERE = dirname(fileURLToPath(import.meta.url))
const GUARD = join(HERE, "..", "..", "magcc-hooks", "session-start.mjs")

/** path/file_path/filePath -- "path" is the REAL pi field (write/edit/read/grep/find),
 * "file_path"/"filePath" are the historical Claude Code conventions of the existing
 * .mjs bodies (setup/hooks/impl/*.mjs) -- best effort as long as no hook is pi-only. */
function pathOf(input) {
  return input && (input.path ?? input.file_path ?? input.filePath)
}

function runGuard(payload) {
  return new Promise((resolve) => {
    const child = spawn("node", [GUARD], { stdio: ["pipe", "pipe", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (d) => { stderr += String(d) })
    child.on("error", (e) => resolve({ code: 1, stderr: String(e) }))
    child.on("close", (code) => resolve({ code: code ?? 0, stderr }))
    child.stdin.write(JSON.stringify(payload))
    child.stdin.end()
  })
}

export default function (pi) {
  pi.on("session_start", async (event, ctx) => {
    const payload = {
      session_id: ctx?.sessionManager?.getSessionId?.(),
      cwd: ctx?.cwd, reason: event?.reason,
      harness: "pi",
    }
    const r = await runGuard(payload)
    if (r.code === 2) throw new Error(r.stderr.trim() || "blocked by guard")
  })
}
