// provision-io.mjs: the thin disk layer of the provisioning of a worktree (the decisions are in `provision-core.mjs`).
//
// It reads the files of the tool, shows the plan what the worktree holds, and writes what the plan allows. It never
// follows a symbolic link, never overwrites (every file is created exclusively) and never writes outside the worktree
// it is given.

import { appendFileSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { appendExclusions, PROVISION_FOLDERS } from './provision-core.mjs';

const lstatOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
};

/**
 * What the tool provisions: the regular files under `.claude/{commands,agents,hooks}` of `toolRoot` (symbolic links and
 * other entries are left out with a warning) and the text of its `.claude/settings.json`, or `null`.
 * `relatives` are paths under `.claude/`; `contents` maps them to their bytes.
 */
export function readToolSources(toolRoot) {
  const relatives = [];
  const contents = new Map();
  const warnings = [];
  const walk = (folder, prefix) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      const relative = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(full, relative);
      else if (entry.isFile()) {
        relatives.push(relative);
        contents.set(relative, readFileSync(full));
      } else warnings.push(`provisioning leaves out ${relative}: the tool's own entry is not a regular file`);
    }
  };
  for (const folder of PROVISION_FOLDERS) {
    const root = join(toolRoot, '.claude', folder);
    if (lstatOrNull(root)?.isDirectory()) walk(root, folder);
  }
  let settingsText = null;
  try {
    settingsText = readFileSync(join(toolRoot, '.claude', 'settings.json'), 'utf8');
  } catch {
    // No settings file: no hook is wired.
  }
  return { relatives: relatives.sort(), contents, settingsText, warnings };
}

/**
 * What the worktree holds for each of `files` (paths relative to it): `{ [path]: { kind, same?, tracked?, at? } }` (`tracked` is set on an absent file too).
 * `want` maps a path to the bytes we would write; `tracked` is the set of the paths git tracks.
 */
export function inspectTargets(worktree, files, want, tracked) {
  const facts = {};
  for (const path of files) {
    const parts = path.split('/');
    let current = worktree;
    let verdict = null;
    for (let index = 0; index < parts.length && verdict === null; index += 1) {
      current = join(current, parts[index]);
      const at = parts.slice(0, index + 1).join('/');
      const stat = lstatOrNull(current);
      const last = index === parts.length - 1;
      if (stat === null) verdict = { kind: 'absent', tracked: tracked.has(path) };
      else if (stat.isSymbolicLink()) verdict = { kind: 'link', at };
      else if (!last && !stat.isDirectory()) verdict = { kind: 'other', at };
      else if (last) {
        verdict = stat.isFile()
          ? { kind: 'file', same: readFileSync(current).equals(want.get(path) ?? Buffer.alloc(0)), tracked: tracked.has(path) }
          : { kind: 'other', at };
      }
    }
    facts[path] = verdict ?? { kind: 'other', at: path };
  }
  return facts;
}

/** The common exclusion file: `{ file, text }` (`text` is `null` when it does not exist), or `{ file, problem }` when it is not a plain file. */
export function readExclude(commonDir) {
  const info = join(commonDir, 'info');
  const file = join(info, 'exclude');
  const infoStat = lstatOrNull(info);
  if (infoStat !== null && !infoStat.isDirectory()) return { file, text: null, problem: `${info} is not a folder` };
  const stat = lstatOrNull(file);
  if (stat === null) return { file, text: null };
  if (!stat.isFile()) return { file, text: null, problem: `${file} is not a regular file` };
  return { file, text: readFileSync(file, 'utf8') };
}

const compareTarget = (target, bytes) => (lstatOrNull(target)?.isFile() && readFileSync(target).equals(bytes) ? 'same' : 'differs');

/**
 * Creates `target` with `bytes` if and only if nothing is there, and never shows a half-written file: the bytes go to a
 * private file of the same folder first, which is then hard-linked to the target (the link fails with EEXIST when the target
 * exists, and never replaces it). Returns `'written'`, or `'same'` / `'differs'` when another launch created the target first.
 */
function createExclusive(target, bytes) {
  const staging = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(staging, bytes, { flag: 'wx', mode: 0o644 });
    try {
      linkSync(staging, target);
      return 'written';
    } catch (error) {
      if (error?.code === 'EEXIST') return compareTarget(target, bytes);
      // A filesystem without hard links (EPERM, ENOTSUP, EXDEV...): the exclusive write is the fallback.
      try {
        writeFileSync(target, bytes, { flag: 'wx', mode: 0o644 });
        return 'written';
      } catch (writeError) {
        if (writeError?.code !== 'EEXIST') throw writeError;
      }
    }
    return compareTarget(target, bytes);
  } finally {
    try {
      unlinkSync(staging);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Applies a `provisioned` plan: the exclusion lines first (so that nothing written afterwards ever shows), then each file,
 * created exclusively. Launches that provision the same worktree at the same moment are safe: a file that another launch
 * created in between is not an error when it has the bytes we would write (`same`), and is left untouched, with a name in
 * `differing`, when it has other bytes. Returns `{ written, same, differing }` (paths); an error names the path it stopped on.
 */
export function applyPlan({ worktree, plan, want, exclude }) {
  if (plan.exclusions.length > 0) {
    mkdirSync(dirname(exclude.file), { recursive: true });
    // The file as it is now: another launch may have added the same lines since the plan was made (this narrows the window of a
    // duplicate line, it does not close it; a duplicate is harmless to git).
    const stat = lstatOrNull(exclude.file);
    if (stat !== null && !stat.isFile()) throw new Error(`${exclude.file} is not a regular file`);
    const current = stat === null ? null : readFileSync(exclude.file, 'utf8');
    const lines = new Set((current ?? '').split('\n').map((line) => line.trim()));
    const add = plan.exclusions.filter((line) => !lines.has(line));
    if (add.length > 0) {
      const grown = appendExclusions(current, add);
      appendFileSync(exclude.file, grown.slice((current ?? '').length));
    }
  }
  const result = { written: [], same: [], differing: [] };
  for (const path of plan.writes) {
    const target = join(worktree, path);
    try {
      mkdirSync(dirname(target), { recursive: true });
      const outcome = createExclusive(target, want.get(path));
      result[outcome === 'written' ? 'written' : outcome === 'same' ? 'same' : 'differing'].push(path);
    } catch (error) {
      throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return result;
}
