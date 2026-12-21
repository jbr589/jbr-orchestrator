// append-child.mjs: one writer of the multi-process judge of the append lock. argv: <writer number> <count> <startAtMs>.
// It waits (busy) for the common start instant, then appends <count> lines of the thread through `appendLine`, as fast as it can.
// The state folder and the rotation threshold come from $MAGCC_STATE_DIR and $MAGCC_THREAD_TEST_ROTATE_BYTES.
// Run with no argument (as the default `node --test` search does for every .mjs of this folder) it does nothing.
import { fileURLToPath } from 'node:url';

const [tag, count, startAt] = process.argv.slice(2);
if (tag !== undefined) {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const { appendLine, threadPaths } = await import(`${root}scripts/lib/thread-io.mjs`);
  const paths = threadPaths(process.env);
  const record = (n) => ({
    schema: 1, id: `f-${Number(tag).toString(16).padStart(4, '0')}${n.toString(16).padStart(4, '0')}00000000`, ts: new Date().toISOString(), from: 'S1',
    session_id: 'a1a1a1a1-0000-4000-8000-0000000000a1', harness: 'claude', writer: 'model', kind: 'MESSAGE', to: ['S2'],
    mr: null, sha: null, ci: null, child: null, proposal: null, relation: null, body: `${tag}-${n}`,
  });
  while (Date.now() < Number(startAt)) { /* all writers start together */ }
  for (let n = 0; n < Number(count); n += 1) appendLine(paths, record(n), { env: process.env });
}
