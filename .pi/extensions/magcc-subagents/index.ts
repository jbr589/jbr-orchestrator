// Generated from @jbr589/magcc (emitter-pi) — do not edit by hand.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Reference provider, hard-coded here on purpose: it is the same provider that resolves
// the `model:` values written in the generated agent definitions (.pi/agents/*.md), so
// that the model an agent declares and the provider this extension launches always agree.
// It is a literal, not an interpolation, so that this file stays a fixed, reproducible
// artefact; if the reference provider ever changes, this value changes with the agent
// definitions, in the same regeneration.
const PROVIDER = "deepseek";

/** Timeout of the `pi -p` child process. EMITTED constant (deterministic, zero-drift parity);
 * overridable AT RUN TIME by MAGCC_SUBAGENT_TIMEOUT_MS — never a read of a
 * machine-local registry: the file stays identical on every machine, and only the
 * environment of the running process can change the value (same pattern as the
 * generated hooks, which read their configuration from the environment). */
const DEFAULT_TIMEOUT_MS = 900000;

/** Resolves the effective timeout. Closed vocabulary: an invalid value (non-finite, <= 0)
 * is dropped in favour of the default, never cast silently — the decision is traced in
 * details.timeoutSource, never via console.log (TUI pollution). */
function resolveTimeoutMs(): { timeoutMs: number; source: string } {
  const raw = process.env.MAGCC_SUBAGENT_TIMEOUT_MS;
  if (raw === undefined || raw === "") return { timeoutMs: DEFAULT_TIMEOUT_MS, source: "default" };
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) {
    return { timeoutMs: parsed, source: "env:MAGCC_SUBAGENT_TIMEOUT_MS" };
  }
  return { timeoutMs: DEFAULT_TIMEOUT_MS, source: `default (MAGCC_SUBAGENT_TIMEOUT_MS invalid: ${raw})` };
}

interface AgentDef {
  name: string;
  tools?: string[];
  model?: string;
  thinking?: string;
  systemPrompt: string;
}

/** Strips the "generated file" header (HTML block comment) placed on the generated agent files. */
function stripGeneratedHeader(body: string): string {
  return body.replace(/^<!--[^\n]*-->\n\n?/, "").trim();
}

/** Parses a FLAT frontmatter (one key/value pair per line, see piAgentFile). */
function parseAgentMd(content: string): AgentDef | null {
  const m = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) return null;
  const [, fm, rawBody] = m;
  const fields: Record<string, string> = {};
  for (const line of fm.split("\n")) {
    const kv = line.match(/^([a-zA-Z][\w-]*):\s?(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        value = JSON.parse(value);
      } catch {
        // badly quoted value: kept as is rather than failing the parse.
      }
    }
    fields[kv[1]] = value;
  }
  const { name, description } = fields;
  if (!name || !description) return null;
  const { tools } = fields;
  return {
    name,
    tools: tools ? tools.split(",").map((t) => t.trim()).filter(Boolean) : undefined,
    model: fields.model || undefined,
    thinking: fields.thinking || undefined,
    systemPrompt: stripGeneratedHeader(rawBody),
  };
}

/** Discovers the project agents under .pi/agents (generated next to this extension — no user/both scope). */
function discoverAgents(cwd: string): AgentDef[] {
  const dir = path.join(cwd, ".pi", "agents");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const agents: AgentDef[] = [];
  for (const entry of entries) {
    const { name } = entry;
    if (!name.endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    let content: string;
    try {
      content = fs.readFileSync(path.join(dir, name), "utf-8");
    } catch {
      continue;
    }
    const parsed = parseAgentMd(content);
    if (parsed) agents.push(parsed);
  }
  return agents;
}

// The task is NEVER pushed into argv: it travels on the child's stdin (see runPi). As a last
// argument, pi would read it as an option (`--tools=write,bash` widens the child's tool list, `-x`
// is rejected) or as a file to attach (an `@...` task), and the `--` separator does not help:
// pi does not recognise it (installed version 0.84.2, `dist/cli/args.js`: the `--` is swallowed
// as an unknown flag and the message is lost). pi applies `trim()` to what it reads on stdin, so
// leading and trailing blanks of the task are dropped; an empty or blank task is refused by the
// caller BEFORE any spawn (pi would reduce it to `undefined`).
function buildArgs(agent: AgentDef): string[] {
  const args = ["-p", "--no-session"];
  if (agent.model) args.push("--provider", PROVIDER, "--model", agent.model);
  if (agent.thinking) args.push("--thinking", agent.thinking);
  const { tools } = agent;
  if (tools && tools.length > 0) args.push("--tools", tools.join(","));
  if (agent.systemPrompt) args.push("--append-system-prompt", agent.systemPrompt);
  return args;
}

/** Sends `signal` to the process GROUP of `pid` (negative pid — precondition: spawn with
 * `detached: true`, see runPi): a `pi -p` child can spawn grandchildren (the agent's bash
 * tool) that do NOT receive a signal sent to the child alone, as measured when hardening
 * this extension. `win32` has no POSIX process group:
 * declared fallback to killing the child alone, left to the caller (returns `false`). A
 * single point where the exception is absorbed (ESRCH on an already-dead group — `process.kill(-pid, …)`
 * THROWS where a kill on the child alone is a silent no-op): never a `console.log` here,
 * an exception in a `setTimeout` callback or `abort` listener would fall into the host pi
 * process rather than into a cleanly rejected promise. */
function killGroup(pid: number, signal: NodeJS.Signals): boolean {
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    // Group already terminated (ESRCH) — harmless, absorbed here.
    return false;
  }
}

/** Kills the TRANSITIVE DESCENDANTS of `rootPid` by sweeping `/proc` (Linux only):
 * `killGroup` is not enough when a grandchild is spawned in a SESSION separate from the
 * group targeted by `process.kill(-pid, …)` — measured end to end:
 * pi's bash tool spawns EACH command with `detached: true` (`<pi package>/dist/core/
 * tools/bash.js:56`), so the grandchild launched by the child agent lives in a group AND a
 * session distinct from that child. `/proc` absent (non-Linux): declared fallback to 0 killed — same
 * doctrine as the win32 fallback of `killGroup` (narrower guarantee, never an error). Anti-
 * race: re-scan + re-kill until stable (no descendant left), capped at 3 passes
 * — a process can spawn another between two sweeps. */
function killDescendants(rootPid: number, signal: NodeJS.Signals): number {
  if (!fs.existsSync("/proc")) return 0;
  let killed = 0;
  for (let pass = 0; pass < 3; pass++) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync("/proc", { withFileTypes: true });
    } catch {
      return killed;
    }
    // Parent→children map rebuilt ON EACH pass (anti-race) from
    // /proc/<pid>/stat: ppid is the 4th field, but comm (2nd field, in parentheses) can
    // itself contain spaces and parentheses — we parse from the LAST ')' rather than
    // naively splitting the line on spaces.
    const childrenOf = new Map<number, number[]>();
    for (const entry of entries) {
      const { name } = entry;
      if (!entry.isDirectory() || !/^[0-9]+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync(path.join("/proc", name, "stat"), "utf-8");
        const afterComm = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
        const ppid = Number(afterComm[1]); // [state, ppid, pgrp, session, ...] after comm
        if (!Number.isFinite(ppid)) continue;
        const list = childrenOf.get(ppid);
        if (list) list.push(Number(name));
        else childrenOf.set(ppid, [Number(name)]);
      } catch {
        // process vanished between readdir and read (normal race) — ignored.
      }
    }
    const descendants: number[] = [];
    const seen = new Set<number>([rootPid]);
    const queue = [rootPid];
    while (queue.length > 0) {
      const pid = queue.shift()!;
      for (const child of childrenOf.get(pid) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        descendants.push(child);
        queue.push(child);
      }
    }
    if (descendants.length === 0) break;
    for (const pid of descendants) {
      try {
        process.kill(pid, signal);
        killed++;
      } catch {
        // already dead (ESRCH) — harmless, absorbed here.
      }
    }
  }
  return killed;
}

/** Spawn of `pi -p` with an explicit timeout (/proc descent of the descendants THEN kill of the
 * GROUP — `killDescendants` then `killGroup`, MEASURED ORDER: reversing it would lose the
 * grandchildren in a separate session to the kernel reparenting triggered by the group's SIGKILL,
 * see the ORDER comment in the timeout callback below; rejection quoting the elapsed duration, fallback to
 * the child alone if killGroup fails) and AbortSignal wiring (cancellation triggered by pi, same
 * pair in the same order): the two cover different cases (frozen process vs clean cancellation:
 * a frozen process listens to nothing, a clean cancellation is requested by pi itself). `detached: true` (outside win32) is the precondition
 * of the group kill: without it, pgid(child) == pgid(host pi process), and `killGroup` would
 * kill the host. The /proc descent, for its part, does not depend on `detached` — it covers the
 * case where a grandchild is in a DIFFERENT group/session from the child, structurally out of
 * reach of `killGroup` (see `killDescendants`). */
function runPi(
  args: string[],
  task: string,
  cwd: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn("pi", args, {
      cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    // The task goes to stdin, written then closed (pi reads stdin to EOF). A pi that exits
    // without reading it raises EPIPE on the stdin socket: absorbed here (an unhandled 'error'
    // event would crash the host pi process) — the result follows pi's exit code, as for
    // every other failure of the child.
    proc.stdin.on("error", () => {});
    proc.stdin.end(task);
    let stdout = "";
    let stderr = "";
    let settled = false;
    let onAbort: (() => void) | undefined;
    const cleanupAbort = () => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      // ORDER: killDescendants BEFORE killGroup — measured end to end:
      // a group SIGKILL that kills the "pi" process CAUSES the IMMEDIATE reparenting (kernel
      // side, as soon as the parent exits — not only after a wait()) of the grandchildren
      // spawned in a separate session, which then lose their ppid→rootPid link before /proc
      // is even swept: in the reverse order (killGroup THEN killDescendants), the tracer
      // grandchild stayed invisible to the sweep (0 descendants found, survivor
      // confirmed by an end-to-end test with a grandchild in a separate session). Sweeping /proc FIRST,
      // while the parent link is still intact, is therefore required for the
      // "no survivor" guarantee — not a matter of taste.
      const { pid } = proc;
      killDescendants(pid!, "SIGKILL");
      if (!killGroup(pid!, "SIGKILL")) proc.kill("SIGKILL");
      reject(
        new Error(
          `subagent: timeout after ${Math.round(timeoutMs / 1000)}s (${timeoutMs}ms) — "pi" process killed (cwd=${cwd}).`,
        ),
      );
    }, timeoutMs);
    proc.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      resolve({ stdout, stderr, exitCode: code ?? 0 });
    });
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      reject(err instanceof Error ? err : new Error(String(err)));
    });
    if (signal) {
      onAbort = () => {
        if (settled) return;
        // ORDER: killDescendants BEFORE killGroup — see runPi above (same reparenting
        // race).
        const { pid } = proc;
        killDescendants(pid!, "SIGTERM");
        if (!killGroup(pid!, "SIGTERM")) proc.kill("SIGTERM");
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

const SubagentParams = Type.Object({
  agent: Type.String({ description: "Name of the agent to delegate to (file .pi/agents/<id>.md)" }),
  task: Type.String({ description: "Task to hand to the agent, isolated context (--no-session)" }),
});

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Delegates a task to a subagent defined under .pi/agents/*.md, in an isolated context " +
      "(child pi process, --no-session). One agent per call.",
    parameters: SubagentParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext): Promise<AgentToolResult<unknown>> {
      const agents = discoverAgents(ctx.cwd);
      const agent = agents.find(({ name }) => name === params.agent);
      if (!agent) {
        const available = agents.map(({ name }) => name).join(", ") || "none";
        throw new Error(`subagent: unknown agent "${params.agent}". Available: ${available}.`);
      }
      if (params.task.trim() === "") {
        throw new Error(`subagent: empty task for agent "${params.agent}" — pass a non-blank task.`);
      }
      const { timeoutMs, source } = resolveTimeoutMs();
      const { stdout, stderr, exitCode } = await runPi(buildArgs(agent), params.task, ctx.cwd, signal, timeoutMs);
      if (exitCode !== 0) {
        throw new Error(
          `subagent: agent "${params.agent}" exited with code ${exitCode}. ${stderr.trim() || stdout.trim() || "(no output)"}`,
        );
      }
      return {
        content: [{ type: "text", text: stdout.trim() || "(no output)" }],
        details: { agent: params.agent, exitCode, timeoutMs, timeoutSource: source },
      };
    },
  });
}
