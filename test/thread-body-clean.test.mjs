// Judge of the cleaning of a body at the command line: `thread say` writes the body without its control characters, keeping the
// line breaks (scripts/thread.mjs, scripts/lib/thread-core.mjs).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SID, castJournal, readThreadLines, runThread, scratch, textFile, threadFile } from './fixtures/messaging/kit.mjs';

describe('thread say: control characters of the body', () => {
  it('writes the body cleaned: no control character on disk, the line breaks kept', async (t) => {
    const ctx = scratch(t, 'clean');
    castJournal(ctx);
    const file = textFile(ctx, 'm.txt', 'first \u001b[31mred\u001b[0m line\nsecond\u0007 line\u0000 end');
    const r = runThread(ctx, ['say', 'S2', '--file', file], { env: { CLAUDE_CODE_SESSION_ID: SID.s1 } });
    assert.equal(r.code, 0, r.err);
    const [line, ...others] = readThreadLines(ctx);
    assert.equal(others.length, 0);
    assert.equal(line.body, 'first [31mred[0m line\nsecond line end');
    const raw = readFileSync(threadFile(ctx), 'utf8');
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(raw.replace(/\n$/, '')), false, 'no control character in the file, apart from the final line break');
    assert.equal(raw.includes('\\u001b'), false, 'no escaped control character either');
    assert.equal(raw.split('\n').filter(Boolean).length, 1, 'one JSON line on disk (the break of the body is escaped)');
  });
});
