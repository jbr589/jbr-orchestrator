import { isAbsolute } from 'node:path';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const absolute = (value) => isAbsolute(value) && !/[$%\0]/.test(value);
const userPath = (value) => absolute(value) || /^~\/[^$%\0]+$/.test(value);

function inspect(value, rule, path) {
  const fail = (reason) => ({ path, reason });
  if (rule.type === 'object') {
    if (!isObject(value)) return fail('wrong-type');
    return inspectFields(value, rule.fields, path, rule.keyVocabulary);
  }
  if (rule.type === 'array' || rule.type === 'argv') {
    if (!Array.isArray(value)) return fail('wrong-type');
    if (rule.type === 'argv') {
      if (value.some((item) => typeof item !== 'string')) return fail('wrong-type');
      if (!absolute(value[0] ?? '')) return { path: `${path}[0]`, reason: 'unsafe-command' };
      for (const [index, item] of value.entries()) {
        if (item.includes('\0') || (/[{}]/.test(item) && !rule.placeholders?.includes(item))) {
          return { path: `${path}[${index}]`, reason: 'unsafe-command' };
        }
      }
    } else {
      for (const [index, item] of value.entries()) {
        const error = inspect(item, rule.items, `${path}[${index}]`);
        if (error) return error;
      }
    }
    return null;
  }
  const type = ['path', 'command'].includes(rule.type) ? 'string' : rule.type === 'integer' ? 'number' : rule.type;
  if (typeof value !== type) return fail('wrong-type');
  if (rule.type === 'path' && !userPath(value)) return fail('not-absolute');
  if (rule.type === 'command' && !absolute(value)) return fail('unsafe-command');
  if (type === 'number' && (!Number.isFinite(value) || (rule.type === 'integer' && !Number.isSafeInteger(value))
    || value < (rule.min ?? -Infinity) || value > (rule.max ?? Infinity))) return fail('out-of-range');
  if ((rule.values && !rule.values.includes(value)) || (rule.valid && !rule.valid(value))) return fail('outside-vocabulary');
  return null;
}

function inspectFields(object, fields, prefix = '', keyVocabulary = false) {
  for (const [key, value] of Object.entries(object)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!prefix && key === 'schemaVersion') continue;
    if (!Object.hasOwn(fields, key)) return { path, reason: keyVocabulary ? 'outside-vocabulary' : 'unknown-key' };
    const error = inspect(value, fields[key], path);
    if (error) return error;
  }
  return null;
}

/** G8: validate JSON against a closed table of field rules without reading files or supplying defaults.
 * Command rules check syntax only; the caller checks the executable with lstat before use.
 */
export function parseConfig(text, schema) {
  let config;
  try {
    config = typeof text === 'string' ? JSON.parse(text) : null;
  } catch {
    config = null;
  }
  if (!isObject(config)) return { ok: false, error: { path: '$', reason: 'wrong-type' } };
  if (config.schemaVersion !== 1) return { ok: false, error: { path: 'schemaVersion', reason: 'schema-version' } };
  const error = inspectFields(config, schema);
  return error ? { ok: false, error } : { ok: true, config };
}

/** Check the lstat metadata supplied by the caller for a user-owned executable (never a symlink). */
export function isSafeExecutable(stat, uid) {
  return stat?.isFile() === true && stat.uid === uid && (stat.mode & 0o111) !== 0 && (stat.mode & 0o022) === 0;
}

const hostName = (host) => host.length <= 253 && host.split('.').every(
  (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
);

function branchName(name) {
  if (!name || name === '@' || name.startsWith('-') || name.endsWith('.') || name.includes('..') || name.includes('@{')) return false;
  if (/[\x00-\x20\x7f~^:?*[\]\\]/.test(name)) return false;
  return name.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export const FORGE_CONFIG_SCHEMA = {
  arming: { type: 'object', fields: { hosts: { type: 'array', items: { type: 'string', valid: hostName } } } },
};

export const REPOSITORY_CONFIG_SCHEMA = {
  baseBranch: { type: 'string', valid: branchName },
};

const object = (fields) => ({ type: 'object', fields });
const text = (valid) => ({ type: 'string', valid });
const list = (items) => ({ type: 'array', items });
const path = { type: 'path' };
const nonEmpty = text((value) => value.trim() !== '' && !value.includes('\0'));
const envNames = list(text((value) => /^[A-Z_][A-Z0-9_]*$/.test(value)));
const tmuxName = text((value) => /^[A-Za-z0-9._-]{1,64}$/.test(value));
const harnessFields = { bin: { type: 'command' }, deniedTools: list(nonEmpty) };

export const sessionsSchema = {
  modelPolicyOverlay: path,
  settingsRoot: path,
  worktreeRoot: text((value) => !/[~$%\\\u0000-\u001f\u007f]/.test(value)
    && value.split('/').every((part) => !['', '.', '..', '.claude'].includes(part))),
  runner: { type: 'string', values: ['background', 'tmux'] },
  harnesses: {
    ...object({
      'claude-code': object(harnessFields),
      opencode: object({ ...harnessFields, titles: list(nonEmpty) }),
    }),
    keyVocabulary: true,
  },
  tmux: object({
    server: tmuxName,
    session: tmuxName,
    envAllow: envNames,
    envStrip: envNames,
    style: object({ stateOption: text((value) => /^@[A-Za-z0-9_-]+$/.test(value)) }),
  }),
  terminal: object({ open: { type: 'argv', placeholders: ['{title}', '{attach}'] } }),
  promptSuffixFile: path,
};
