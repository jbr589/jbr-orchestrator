import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { FORGE_CONFIG_SCHEMA, REPOSITORY_CONFIG_SCHEMA, parseConfig } from './config-core.mjs';

function decodeConfig(bytes, file, schema) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { error: `config-refused: ${file}: $: wrong-type` };
  }
  const result = parseConfig(text, schema);
  return result.ok ? { config: result.config } : {
    error: `config-refused: ${file}: ${result.error.path}: ${result.error.reason}`,
  };
}

/** Repository scope has one fixed location; a missing file is neutral. */
export function readRepositoryConfig(repo) {
  const file = join(repo, '.orchestrator', 'repository.json');
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { config: {} };
    return { error: `config-refused: ${file}: $: missing-file` };
  }
  return decodeConfig(bytes, file, REPOSITORY_CONFIG_SCHEMA);
}

/** G5: an absent default is neutral; an explicit location is mandatory. */
export async function readForgeConfig(flag, env, home) {
  const explicit = flag ?? env.MAGCC_FORGE_CONFIG;
  const root = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME : home ? join(home, '.config') : null;
  if (explicit === undefined && root === null) return { config: {} };
  const file = explicit ?? join(root, 'jbr-orchestrator', 'forge.json');
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT' && explicit === undefined) return { config: {} };
    return { error: `config-refused: ${file}: $: missing-file` };
  }
  return decodeConfig(bytes, file, FORGE_CONFIG_SCHEMA);
}
