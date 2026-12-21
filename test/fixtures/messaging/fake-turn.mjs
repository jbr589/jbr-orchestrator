// fake-turn.mjs: the program that a fake OpenCode adapter starts as "one turn of a session".
// argv: <sessionId> <prompt>. It appends { sessionId, prompt } to $FAKE_TURN_LOG; when $FAKE_TURN_HOLD names a file that does not
// exist yet, it waits (20 s at most) until that file exists: this is how a judge keeps a turn running. It exits with $FAKE_TURN_EXIT.
// When $FAKE_TURN_ENV_LOG is set it also appends { sessionId, claudeSessionId } there: the CLAUDE_CODE_SESSION_ID that the turn inherited
// (`null` when absent), a record kept apart so that the lines of $FAKE_TURN_LOG keep their two keys.
// Run with no argument (as the default `node --test` search does for every .mjs of this folder) it does nothing.
import { appendFileSync, existsSync } from 'node:fs';

const [sessionId, prompt] = process.argv.slice(2);
if (sessionId !== undefined && process.env.FAKE_TURN_LOG) {
  appendFileSync(process.env.FAKE_TURN_LOG, `${JSON.stringify({ sessionId, prompt })}\n`);
  if (process.env.FAKE_TURN_ENV_LOG) {
    appendFileSync(process.env.FAKE_TURN_ENV_LOG, `${JSON.stringify({ sessionId, claudeSessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null })}\n`);
  }
  const hold = process.env.FAKE_TURN_HOLD;
  const end = Date.now() + 20_000;
  while (hold && !existsSync(hold) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  process.exit(Number(process.env.FAKE_TURN_EXIT ?? 0));
}
