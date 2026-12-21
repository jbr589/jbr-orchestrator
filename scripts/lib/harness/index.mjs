// index.mjs: the registry of the harness adapters of the session tooling.
//
// The closed registry keeps configuration from loading modules. An adapter may declare the
// runners and launch options it supports.

import * as claudeCode from './claude-code.mjs';
import * as opencode from './opencode.mjs';

const { id: claudeCodeId, provider: claudeCodeProvider } = claudeCode;

const ADAPTERS = new Map([
  [claudeCodeId, Object.freeze({
    id: claudeCodeId,
    provider: claudeCodeProvider,
    harnessOptions: Object.freeze(['chrome']),
    listArgv: claudeCode.listArgv,
    parseSessions: claudeCode.parseSessions,
    launchArgv: claudeCode.launchArgv,
    parseLaunchOutput: claudeCode.parseLaunchOutput,
    stopArgv: claudeCode.stopArgv,
    permissionFiles: claudeCode.permissionFiles,
    callerSessionId: claudeCode.callerSessionId,
    exitSteps: claudeCode.exitSteps,
    readSessionCard: claudeCode.readSessionCard,
    resumeArgv: ({ sessionId }) => {
      if (typeof sessionId !== 'string' || !/^[a-f0-9-]{36}$/i.test(sessionId)) throw new Error('invalid Claude Code session id');
      return ['claude', '--resume', sessionId];
    },
  })],
  [opencode.id, opencode],
]);

/** The adapter of a harness id, or `null`. A Map lookup: nothing is read from inherited properties. */
export function adapterFor(harnessId) {
  return ADAPTERS.get(harnessId) ?? null;
}
