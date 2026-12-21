// adapters.mjs: fake harness adapters for the judges of reply, write and deliver. A judge passes the path of
// `adapter-with-turn.mjs` or `adapter-without-turn.mjs` in MAGCC_SESSIONS_TEST_ADAPTERS (with MAGCC_SESSIONS_TEST=1).
// Both default-export `{ opencode: adapter }`; the adapter has the members of a real one, and only the first has `turnArgv`.
// `turnArgv({ sessionId, prompt })` is the contract that the judges pin: the prompt arrives whole, as one string.
import { fileURLToPath } from 'node:url';

const FAKE_TURN = fileURLToPath(new URL('./fake-turn.mjs', import.meta.url));

const base = {
  id: 'opencode',
  provider: 'opencode',
  listArgv: () => [process.execPath, '-e', 'process.stdout.write("[]")'],
  parseSessions: () => ({ sessions: [], warnings: [] }),
  launchArgv: () => { throw new Error('the fake adapter does not launch'); },
  parseLaunchOutput: () => null,
  stopArgv: () => { throw new Error('the fake adapter does not stop'); },
  permissionFiles: () => [],
};

export const withTurn = Object.freeze({
  ...base,
  turnArgv({ sessionId, prompt }) {
    if (typeof sessionId !== 'string' || typeof prompt !== 'string' || prompt === '') throw new Error('turnArgv: { sessionId, prompt } expected');
    return [process.execPath, FAKE_TURN, sessionId, prompt];
  },
});
export const withoutTurn = Object.freeze({ ...base });
export const brokenTurn = Object.freeze({ ...base, turnArgv: ({ sessionId, prompt }) => ['/nonexistent/turn-program', sessionId, prompt] });
