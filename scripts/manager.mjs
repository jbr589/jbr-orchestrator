// manager.mjs: the command line of the fleet manager. It READS the repositories of a configured scope (git, and a forge
// with --forge), the registry of sessions and one configuration file, then prints a report. It writes NOTHING: no file, no
// branch, no worktree, no request that is not a GET. The contract is in `docs/manager.md`.
//
//   node scripts/manager.mjs [--json] [--forge] [--config <path>]
//
// The configuration is, in this order: `--config <path>`, then MAGCC_MANAGER_CONFIG, then
// `<git root of the working folder>/.orchestrator/manager.json`. With none of them, the scope is the current repository
// alone, and a warning says so. A file that is designated but absent, unreadable, not JSON, without `schemaVersion` 1 or
// whose `scope` block is refused ends with exit 1 before anything is collected.
// The registry of sessions is MAGCC_SESSIONS_DIR, else ~/.magcc/sessions.
//
// Output: the report on stdout (JSON with --json, text otherwise), the warnings on stderr as `warning: manager: ...` lines.
// Exit codes: 0 a report was produced (even with findings), 1 the configuration is refused or the working folder is not
// a repository, 2 usage error.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { collect, defaultDeps, findGitRoot } from './lib/manager-collect.mjs';
import { deriveReport, parseConfig, renderText, resolveScope, warningLine } from './lib/manager-core.mjs';

const USAGE = `usage: node scripts/manager.mjs [--json] [--forge] [--config <path>]

  --json           print the report as JSON (schemaVersion 1) instead of text
  --forge          also ask the forge of each repository (GET requests only)
  --config <path>  the configuration file (else MAGCC_MANAGER_CONFIG, else <git root>/.orchestrator/manager.json)
`;

const OPTIONS = { json: { type: 'boolean' }, forge: { type: 'boolean' }, config: { type: 'string' }, help: { type: 'boolean', short: 'h' } };
const DISPLAY_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

let stdoutClosed = false;

function out(text) {
  if (!stdoutClosed) process.stdout.write(text);
}

function err(text) {
  process.stderr.write(text.replace(DISPLAY_CONTROL, (char) => (char === '\n' ? char : '?')));
}

function onStdoutError(failure) {
  const code = failure && typeof failure === 'object' ? failure['code'] : undefined;
  if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END') {
    stdoutClosed = true;
    process.exitCode = 0;
    return;
  }
  throw failure;
}

/** A readable id for the implicit scope: the folder name, lower-cased, with anything else turned into `-`. */
function implicitId(root) {
  const id = basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '');
  return id === '' ? 'repo' : id;
}

/** The folder that relative paths of a configuration file are read against: the parent of `.orchestrator/`, else its own folder. */
const baseOf = (file) => (basename(dirname(file)) === '.orchestrator' ? dirname(dirname(file)) : dirname(file));

/** The command line; returns the exit code. */
export async function run(argv, { env = process.env, cwd = process.cwd(), deps = defaultDeps() } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: false, strict: true }));
  } catch (failure) {
    err(`manager: ${failure?.['message'] ?? 'usage error'}\n${USAGE}`);
    return 2;
  }
  if (values['help']) {
    out(USAGE);
    return 0;
  }

  const home = homedir();
  const warnings = [];
  const refused = (message) => {
    err(`manager: ${message}\n`);
    return 1;
  };

  // The configuration: designated, else the one of the repository, else the repository alone.
  const designated = values['config'] ?? (env['MAGCC_MANAGER_CONFIG'] ? env['MAGCC_MANAGER_CONFIG'] : undefined);
  let file;
  let text;
  let base;
  if (designated !== undefined) {
    file = resolve(cwd, designated);
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return refused('the designated configuration file does not exist or cannot be read');
    }
    base = baseOf(file);
  } else {
    const root = await findGitRoot(cwd, deps);
    if (root === null) return refused('no configuration was given and the working folder is not inside a git repository');
    file = join(root, '.orchestrator', 'manager.json');
    base = root;
    if (existsSync(file)) {
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        return refused('the configuration file of the repository cannot be read');
      }
    } else {
      text = JSON.stringify({ schemaVersion: 1, scope: { include: [{ id: implicitId(root), path: root }] } });
      warnings.push(warningLine('no configuration found, the scope is the current repository only (see docs/manager.md to widen it)'));
    }
  }

  const parsed = parseConfig(text, { base, home });
  if (!parsed.ok) return refused(`the configuration is refused: ${parsed.error}`);
  warnings.push(...parsed.warnings);
  const { config } = parsed;
  const scope = resolveScope(config, { exists: (location) => deps.exists(location) });
  warnings.push(...scope.warnings);

  const sessionsDir = env['MAGCC_SESSIONS_DIR'] ? env['MAGCC_SESSIONS_DIR'] : join(home, '.magcc', 'sessions');
  const now = new Date().getTime();
  const collected = await collect({ scope, forge: values['forge'] === true, home, now, sessionsDir, protectPaths: config.protect.paths }, deps);
  if (!collected.ok) return refused(collected.error);
  warnings.push(...collected.warnings);

  const report = deriveReport(collected.collect, now, {
    disable: config.detectors.disable,
    worktreeStaleDays: config.thresholds.worktreeStaleDays,
    warnings,
  });
  out(values['json'] ? `${JSON.stringify(report, null, 2)}\n` : renderText(report, {}));
  if (report.warnings.length > 0) err(`${report.warnings.join('\n')}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.on('error', onStdoutError);
  process.exitCode = await run(process.argv.slice(2));
}
