// provision-core.mjs: the pure core of the provisioning of a worktree of a third-party repository.
//
// A third-party repository does not carry the commands, agents and hooks of the tool. `launch --confirm` copies
// them into the linked worktree of the session, wires the hooks in `.claude/settings.local.json` and keeps every
// copied file out of git through the common `info/exclude`. This file decides; it reads and writes nothing (the
// input is data, the output is a plan). `provision-io.mjs` reads the disk and applies the plan.
//
// Rules the plan keeps:
//   - a file that exists is never changed: a same-name file that differs is skipped, with a warning that names it;
//   - a symbolic link on the way to a target, or a target that is not a regular file, is refused by name;
//   - a closed vocabulary (hook events, folders) drops what is outside it with an explicit warning, never a cast.

import { posix } from 'node:path';

/** The folders of `.claude/` that are copied (closed table). */
export const PROVISION_FOLDERS = Object.freeze(['commands', 'agents', 'hooks']);
/** The hook events of the harness (closed table): a wiring for another event is dropped with a warning. */
export const HOOK_EVENTS = Object.freeze([
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd', 'Notification', 'SubagentStop', 'PreCompact',
]);
/** Where the hook wiring goes: the local settings file, which the harness reads next to the tracked one. */
export const SETTINGS_TARGET = '.claude/settings.local.json';
/** The variable that every provisioned hook command resolves its script through. */
export const PROJECT_DIR_VARIABLE = '${CLAUDE_PROJECT_DIR}';

const CONTROL = /[\u0000-\u001f\u007f]/;
const HOOK_SCRIPT = /\$\{CLAUDE_PROJECT_DIR\}\/(\.claude\/hooks\/[A-Za-z0-9._/-]+\.mjs)/;
const EXCLUDE_HEADER = '# Provisioned by the orchestrator launch: local copies, never committed.';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The relative paths found under the three folders of the tool (`commands/x.md`, `hooks/lib/y.mjs`, ...) -> the files to
 * provision, as paths relative to the worktree (`.claude/commands/x.md`), sorted, plus a warning for each path left out.
 */
export function provisionedFiles(relativePaths) {
  const warnings = [];
  const files = new Set();
  for (const raw of Array.isArray(relativePaths) ? relativePaths : []) {
    const path = typeof raw === 'string' ? raw : '';
    const parts = path.split('/');
    const clean = path !== '' && !posix.isAbsolute(path) && posix.normalize(path) === path && !parts.includes('..')
      && !CONTROL.test(path) && !/ $/.test(path) && parts.length >= 2 && PROVISION_FOLDERS.includes(parts[0]);
    if (clean) files.add(`.claude/${path}`);
    else warnings.push(`provisioning leaves out ${JSON.stringify(path)}: not a plain file path under .claude/{${PROVISION_FOLDERS.join(',')}}`);
  }
  return { files: [...files].sort(), warnings };
}

/**
 * The text of the settings file that wires the hooks of the tool, from the text of its own `.claude/settings.json`.
 * `scripts` are the provisioned hook files: a command is kept only when it is a `command` hook that resolves its script
 * through `${CLAUDE_PROJECT_DIR}` to one of them. Everything else is dropped with a warning. `{ text: null }` when nothing is left.
 */
export function hookWiring(settingsText, scripts) {
  const warnings = [];
  let settings;
  try {
    settings = JSON.parse(settingsText);
  } catch {
    return { text: null, warnings: ['the settings file of the tool is not readable JSON: no hook is wired'] };
  }
  const known = new Set(scripts);
  const hooks = {};
  const source = isObject(settings) && isObject(settings['hooks']) ? settings['hooks'] : {};
  for (const [event, groups] of Object.entries(source)) {
    if (!HOOK_EVENTS.includes(event)) {
      warnings.push(`hook event ${JSON.stringify(event)} is not one of ${HOOK_EVENTS.join('|')}: dropped`);
      continue;
    }
    const kept = [];
    for (const group of Array.isArray(groups) ? groups : []) {
      const entries = [];
      for (const hook of isObject(group) && Array.isArray(group['hooks']) ? group['hooks'] : []) {
        const command = isObject(hook) && hook['type'] === 'command' && typeof hook['command'] === 'string' ? hook['command'] : null;
        const script = command === null ? null : HOOK_SCRIPT.exec(command)?.[1] ?? null;
        if (script === null || !known.has(script)) {
          warnings.push(`a ${event} hook is dropped: its command does not run a provisioned script through ${PROJECT_DIR_VARIABLE}`);
          continue;
        }
        const { onFailure } = hook;
        if (onFailure !== undefined && onFailure !== 'block') warnings.push(`a ${event} hook: onFailure ${JSON.stringify(onFailure)} is not "block": dropped`);
        entries.push({ type: 'command', command, ...(onFailure === 'block' ? { onFailure } : {}) });
      }
      if (entries.length === 0) continue;
      const matcher = isObject(group) && typeof group['matcher'] === 'string' ? { matcher: group['matcher'] } : {};
      kept.push({ ...matcher, hooks: entries });
    }
    if (kept.length > 0) hooks[event] = kept;
  }
  if (Object.keys(hooks).length === 0) return { text: null, warnings: [...warnings, 'no hook of the tool can be wired'] };
  return { text: `${JSON.stringify({ hooks }, null, 2)}\n`, warnings };
}

/** The line of `info/exclude` that hides exactly one file of the worktree. */
export function excludePattern(path) {
  return `/${path.replace(/[\\*?[\]]/g, '\\$&')}`;
}

const excludeLines = (text) => new Set((text ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== ''));

/** The text of `info/exclude` after the lines of `add` are appended (each one once); the input text when `add` is empty. */
export function appendExclusions(text, add) {
  if (add.length === 0) return text ?? '';
  const base = text ?? '';
  const head = base === '' || base.endsWith('\n') ? base : `${base}\n`;
  const header = excludeLines(base).has(EXCLUDE_HEADER) ? '' : `${EXCLUDE_HEADER}\n`;
  return `${head}${header}${add.join('\n')}\n`;
}

/**
 * The plan of one worktree. `files` are the paths to provision (settings file included). `facts[path]` is what the disk
 * shows for each one: `{ kind: 'absent' | 'file' | 'other' | 'link', same?, tracked?, at? }` (`same`: a file with the
 * bytes we would write; `tracked`: git tracks it, whether the file is there or not (a tracked file that is missing from
 * the worktree is deleted, sparse or skip-worktree: it is never written back); `at`: the path that is a link or not a folder on the way, when it is
 * not the file itself). `excludeText` is the common exclusion file as it is, or `null`.
 *
 * `status`: `refused` (`refusals[]` name a path: nothing is written), `unchanged`, `provisioned`. `conflicts[]` are the
 * files that exist and differ, or that git tracks and the worktree lacks (`trackedAbsent[]`, a subset): they are skipped,
 * and the rest is provisioned.
 */
export function planProvision({ files, facts, excludeText }) {
  const refusals = [];
  const conflicts = [];
  const trackedAbsent = [];
  const writes = [];
  const present = [];
  for (const path of files) {
    const fact = isObject(facts?.[path]) ? facts[path] : null;
    if (fact === null) {
      refusals.push({ path, reason: 'its state on the disk is unknown' });
    } else if (fact['kind'] === 'link') {
      const at = typeof fact['at'] === 'string' ? fact['at'] : path;
      refusals.push({ path: at, reason: 'it is a symbolic link' });
    } else if (fact['kind'] === 'other') {
      const at = typeof fact['at'] === 'string' ? fact['at'] : path;
      refusals.push({ path: at, reason: 'it is not a regular file or folder as expected' });
    } else if (fact['kind'] === 'absent' && fact['tracked'] === true) {
      conflicts.push(path);
      trackedAbsent.push(path);
    } else if (fact['kind'] === 'absent') {
      writes.push(path);
    } else if (fact['kind'] === 'file' && fact['same'] === true) {
      present.push({ path, tracked: fact['tracked'] === true });
    } else if (fact['kind'] === 'file') {
      conflicts.push(path);
    } else {
      refusals.push({ path, reason: 'its state on the disk is unknown' });
    }
  }
  if (refusals.length > 0) return { status: 'refused', refusals, conflicts: [], trackedAbsent: [], writes: [], present: [], exclusions: [] };
  const known = excludeLines(excludeText);
  const hidden = [...writes, ...present.filter((item) => !item.tracked).map((item) => item.path)];
  const exclusions = [...new Set(hidden.map(excludePattern))].filter((line) => !known.has(line));
  const status = writes.length === 0 && exclusions.length === 0 ? 'unchanged' : 'provisioned';
  return { status, refusals: [], conflicts, trackedAbsent, writes, present: present.map((item) => item.path), exclusions };
}

/** The folders of a list of `.claude/...` paths, for a short listing: `[{ folder, names[] }]`. */
function byFolder(paths) {
  const groups = new Map();
  for (const path of paths) {
    const [, folder, ...rest] = path.split('/');
    const key = path === SETTINGS_TARGET ? '.claude' : `.claude/${folder}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(path === SETTINGS_TARGET ? 'settings.local.json' : rest.join('/'));
  }
  return [...groups].map(([folder, names]) => ({ folder, names }));
}

/**
 * The lines the command prints about a plan (the caller sends them to the error stream). `confirmed` tells the
 * written plan from the dry run. A warning line starts with `warning:`. Nothing for an unchanged worktree.
 */
export function provisionLines(plan, { confirmed, excludeFile }) {
  if (plan.status === 'refused') return [];
  const lines = plan.conflicts.map((path) => {
    const missing = plan.trackedAbsent.includes(path);
    if (path === SETTINGS_TARGET) {
      return `warning: ${path} ${missing ? 'is tracked by git but missing from the worktree: it is not written back' : 'already exists: it is not overwritten'}, so the hooks of the tool are not wired in this worktree`;
    }
    return missing
      ? `warning: ${path} is tracked by git but missing from the worktree: it is not written back`
      : `warning: ${path} already exists and is not the tool's file: it is not overwritten`;
  });
  if (plan.status === 'unchanged') return lines;
  const verb = confirmed ? 'provisioned' : 'would provision';
  lines.push(...byFolder(plan.writes).map(({ folder, names }) => `${verb}: ${folder}/ (${names.join(', ')})`));
  if (plan.exclusions.length > 0) {
    lines.push(`${confirmed ? 'excluded' : 'would exclude'}: ${plan.exclusions.length} line(s) in ${excludeFile}`);
  }
  return lines;
}

/**
 * The base branch of `close` and `close-and-clean`: the flag first (an empty flag is still the flag: the command refuses it as a usage error, it never falls back), then `baseBranch` of the repository file, then `main`.
 * `{ base, source }` (`source` is `flag`, `repository` or `default`).
 */
export function chooseBase({ flag, configured }) {
  if (typeof flag === 'string') return { base: flag, source: 'flag' };
  if (typeof configured === 'string' && configured !== '') return { base: configured, source: 'repository' };
  return { base: 'main', source: 'default' };
}

/** The sentence of the refusal when `origin/<base>` does not exist: it names the base and where it came from. */
export function baseMissingMessage({ base, source }) {
  const from = source === 'flag' ? 'given with --base'
    : source === 'repository' ? 'read from baseBranch of .orchestrator/repository.json'
      : 'the default, because neither --base nor .orchestrator/repository.json names one';
  return `the base branch "${base}" (${from}) has no origin/${base} in the repository: pass --base <branch> or set baseBranch in .orchestrator/repository.json`;
}
