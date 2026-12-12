// index.mjs: the registry of the harness adapters of the session tooling.
//
// Only `claude-code` is implemented. Any other id (including the ids of harnesses the tooling may support
// later) has no adapter: `adapterFor` gives `null` and the caller refuses to launch or close.

import * as claudeCode from './claude-code.mjs';

const { id: claudeCodeId, provider: claudeCodeProvider } = claudeCode;

const ADAPTERS = new Map([
  [claudeCodeId, Object.freeze({
    id: claudeCodeId,
    provider: claudeCodeProvider,
    listArgv: claudeCode.listArgv,
    parseSessions: claudeCode.parseSessions,
    launchArgv: claudeCode.launchArgv,
    parseLaunchOutput: claudeCode.parseLaunchOutput,
    stopArgv: claudeCode.stopArgv,
    permissionFiles: claudeCode.permissionFiles,
  })],
]);

/** The adapter of a harness id, or `null`. A Map lookup: nothing is read from inherited properties. */
export function adapterFor(harnessId) {
  return ADAPTERS.get(harnessId) ?? null;
}
