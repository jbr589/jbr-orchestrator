// Tests of the hook "report-detect" (setup/hooks/impl/report-detect.mjs).
//
// The hook is a sensor, never a gate. After a tool call succeeded, it recognises "a message sent to
// another session" by the SHAPE of the payload alone (`tool_input` holds a destination `to` and a
// `message`, both strings; no tool name is read) and, when the sender is a session that the tool
// launched, appends one `report` line to the orchestration journal (`journal.jsonl`, in the registry
// folder). Anything else writes nothing. Whatever happens it exits 0.
//
// Contract fixed here:
//   input    the hook payload as JSON on stdin; `session_id` names the sender
//   output   nothing on stdout; exit 0 always; at most one line appended to <folder>/journal.jsonl
//   line     { schema: 1, ts, event: 'report', name, ref, sessionId, to, summary }
//            name and ref come from the `launched` line with the same sessionId (a session that
//            has no `launched` line is not registered, and the T2a registry entry alone does not make
//            it one: it has no name); summary = first non-empty line of the message, trimmed,
//            scrubbed, at most 200 characters
//   not sent by  the orchestrator (an `orchestrator` line with that sessionId), whatever else the
//            journal says about it
//   shape    a payload whose shape does not fit never makes the hook read the journal (proved with a
//            journal that blocks forever when it is opened)
//   autonomous  the module imports nothing but node: built-ins; the descriptor targets claude-code only
//
// Every test works in its own throw-away folder: the registry of the machine is never touched.
// Secrets, addresses and the home folder are assembled at run time, so that no file of the tests
// holds a literal that looks like one.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../setup/hooks/impl/report-detect.mjs', import.meta.url));
const DESCRIPTOR = fileURLToPath(new URL('../setup/hooks/report-detect.toml', import.meta.url));

const SID_A = 'a1b2c3d4-0000-4000-8000-0000000000a1';
const SID_B = 'b2c3d4e5-0000-4000-8000-0000000000b2';
const SID_O = '0f0f0f0f-0000-4000-8000-0000000000f0';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// Assembled from parts, see the header.
const SECRET_KEY = ['sk', 'a1b2c3d4'.repeat(4)].join('-');
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmaXh0dXJlIn0', 'c2lnbmF0dXJlLWZpeHR1cmU'].join('.');
const MAIL = ['ops', 'example.com'].join('@');
const HOME = `/${['home', 'tester'].join('/')}`;

let dir;
let journal;
let savedDir;

beforeEach(() => {
  savedDir = process.env.MAGCC_SESSIONS_DIR;
  dir = mkdtempSync(join(tmpdir(), 'magcc-report-'));
  journal = join(dir, 'journal.jsonl');
  process.env.MAGCC_SESSIONS_DIR = dir;
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.MAGCC_SESSIONS_DIR;
  else process.env.MAGCC_SESSIONS_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

const launched = (extra = {}) => ({
  schema: 1, ts: '2026-12-10T19:17:00.000Z', event: 'launched', name: 'PLAN-A', ref: 'a1b2c3d4', sessionId: SID_A,
  plan: '/repo-wt/a/plan.agent.md', repo: '/repo', worktree: '/repo-wt/a', state: 'working', ...extra,
});
const orchestratorLine = (extra = {}) => ({
  schema: 1, ts: '2026-12-10T19:00:00.000Z', event: 'orchestrator', name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_O, pid: 41002, ...extra,
});
const stateLine = (extra = {}) => ({ schema: 1, ts: '2026-12-10T19:30:00.000Z', event: 'state', name: 'ORCH-MAIN', sessionId: SID_O, state: 'working', ...extra });

const writeJournal = (lines) => writeFileSync(journal, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
const journalText = () => (existsSync(journal) ? readFileSync(journal, 'utf8') : null);
const journalLines = () => (journalText() ?? '').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));

/** A payload shaped like the end of a tool call that sent a message. */
const sendPayload = (over = {}, input = {}) => ({
  session_id: SID_A, hook_event_name: 'PostToolUse', tool_input: { to: 'ORCH-MAIN', message: 'Plan done: all steps checked', ...input }, ...over,
});

/** Run the hook as the harness does: JSON on stdin, a child of this process. */
function runHook(stdin, env = {}) {
  const text = typeof stdin === 'string' ? stdin : JSON.stringify(stdin);
  const r = spawnSync(process.execPath, [HOOK], {
    input: text, encoding: 'utf8', timeout: 20000, env: { ...process.env, MAGCC_SESSIONS_DIR: dir, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, error: r.error };
}

/** The hook must exit 0 and print nothing, whatever it did. */
function expectQuiet(r, label = '') {
  assert.equal(r.error, undefined, `${label}: ${r.error?.message}`);
  assert.equal(r.code, 0, `${label}: exit code (stderr: ${r.err})`);
  assert.equal(r.out, '', `${label}: nothing on stdout`);
}

// ---------------------------------------------------------------------------------------------
describe('report-detect: the descriptor and the module', () => {
  it('has a descriptor that targets claude-code and nothing else, on the post-tool event', () => {
    const text = readFileSync(DESCRIPTOR, 'utf8');
    assert.match(text, /^id\s*=\s*"report-detect"\s*$/m);
    assert.match(text, /^event\s*=\s*"post-tool"\s*$/m);
    assert.match(text, /^impl\s*=\s*"impl\/report-detect\.mjs"\s*$/m);
    assert.match(text, /^targets\s*=\s*\["claude-code"\]\s*$/m);
    assert.match(text, /^contract\s*=\s*"block-on-exit-2"\s*$/m);
  });

  it('is autonomous: it imports node: built-ins only, never another file, and uses no require', () => {
    const source = readFileSync(HOOK, 'utf8');
    const specifiers = [...source.matchAll(/(?:^|\n)\s*import\b[^'"\n]*?['"]([^'"]+)['"]/g)].map((m) => m[1]);
    const dynamic = [...source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    assert.ok(specifiers.length > 0, 'it does import something to write the journal');
    for (const specifier of [...specifiers, ...dynamic]) assert.match(specifier, /^node:/, specifier);
    assert.equal(/\brequire\s*\(/.test(source), false);
  });

  it('exports evaluate, which gives { block: false } and never throws, whatever it is given', async () => {
    const { evaluate } = await import(new URL('../setup/hooks/impl/report-detect.mjs', import.meta.url));
    assert.equal(typeof evaluate, 'function');
    writeJournal([launched()]);
    for (const payload of [undefined, null, 'text', 42, [], {}, sendPayload(), sendPayload({ session_id: undefined }), { tool_input: { get to() { throw new Error('boom'); }, message: 'x' } }]) {
      assert.deepEqual(evaluate(payload), { block: false });
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('report-detect: a message sent by a session that the tool launched', () => {
  it('appends one report line with the name and ref of the launch, the destination and the summary', () => {
    writeJournal([orchestratorLine(), launched()]);
    const before = journalText();
    const r = runHook(sendPayload());
    expectQuiet(r);
    const text = journalText();
    assert.ok(text.startsWith(before), 'the lines already there are untouched');
    assert.ok(text.endsWith('\n'));
    const added = text.slice(before.length).split('\n').filter(Boolean);
    assert.equal(added.length, 1);
    const line = JSON.parse(added[0]);
    assert.match(line['ts'], ISO);
    assert.ok(Math.abs(Date.parse(line['ts']) - Date.now()) < 60_000, 'stamped with the clock of the moment');
    assert.deepEqual({ ...line, ts: undefined }, {
      schema: 1, ts: undefined, event: 'report', name: 'PLAN-A', ref: 'a1b2c3d4', sessionId: SID_A, to: 'ORCH-MAIN', summary: 'Plan done: all steps checked',
    });
  });

  it('writes to journal.jsonl and nowhere else, and creates nothing else in the folder', () => {
    writeJournal([launched()]);
    writeFileSync(join(dir, `${SID_A}.json`), JSON.stringify({ sessionId: SID_A, status: 'open' }));
    runHook(sendPayload());
    assert.deepEqual(readdirSync(dir).sort(), [`${SID_A}.json`, 'journal.jsonl']);
    assert.equal(readFileSync(join(dir, `${SID_A}.json`), 'utf8'), JSON.stringify({ sessionId: SID_A, status: 'open' }));
  });

  it('adds one line per message, in order', () => {
    writeJournal([launched()]);
    runHook(sendPayload({}, { message: 'first' }));
    runHook(sendPayload({}, { message: 'second' }));
    const reports = journalLines().filter((l) => l['event'] === 'report');
    assert.deepEqual(reports.map((l) => l['summary']), ['first', 'second']);
  });

  it('matches the sender by session id, never by name: the same name with another id is not the sender', () => {
    writeJournal([launched({ sessionId: SID_B, ref: 'b2c3d4e5' })]);
    runHook(sendPayload());
    assert.equal(journalLines().some((l) => l['event'] === 'report'), false);
    runHook(sendPayload({ session_id: SID_B }));
    const [report] = journalLines().filter((l) => l['event'] === 'report');
    assert.equal(report['sessionId'], SID_B);
    assert.equal(report['name'], 'PLAN-A');
  });

  it('does not depend on a tool name: the shape of the payload is what counts', () => {
    writeJournal([launched()]);
    runHook(sendPayload({ tool_name: 'AnyTool' }, { message: 'one' }));
    runHook(sendPayload({ tool_name: undefined }, { message: 'two' }));
    const { tool_name: _unused, ...withoutName } = sendPayload({}, { message: 'three' });
    runHook(withoutName);
    assert.deepEqual(journalLines().filter((l) => l['event'] === 'report').map((l) => l['summary']), ['one', 'two', 'three']);
  });

  it('reads the launch even when other lines of the journal are damaged', () => {
    writeJournal(['not json', '{"trunc', '[1,2]', launched(), '', '42']);
    runHook(sendPayload());
    const lines = readFileSync(journal, 'utf8').split('\n');
    assert.equal(lines.filter((l) => l.includes('"event":"report"')).length, 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('report-detect: the summary', () => {
  const summaryOf = (message) => {
    writeJournal([launched()]);
    runHook(sendPayload({}, { message }));
    return journalLines().find((l) => l['event'] === 'report')?.['summary'];
  };

  it('is the first non-empty line of the message, trimmed', () => {
    assert.equal(summaryOf('\n\n   short line  \nsecond line\nthird'), 'short line');
    assert.equal(summaryOf('single'), 'single');
    assert.equal(summaryOf('windows line\r\nsecond'), 'windows line');
  });

  it('is cut at 200 characters, and nothing of the following lines is kept', () => {
    const summary = summaryOf(`first ${'x'.repeat(500)}\nsecond line`);
    assert.ok(summary.length <= 200, String(summary.length));
    assert.ok(summary.startsWith('first xxxx'));
    assert.ok(summary.length > 100, 'it keeps a long summary, it is not reduced to a stub');
    assert.equal(journalText().includes('second line'), false);
  });

  it('holds no control character: one report is one line of the journal', () => {
    const summary = summaryOf('tab\there \u0001 and \u001b[31m escape');
    assert.equal(/[\u0000-\u001f\u007f]/.test(summary), false);
    assert.equal(journalText().split('\n').filter(Boolean).length, 2);
  });

  it('hides a secret key, a token of the JWT form, an e-mail address and the home folder, and keeps the rest', () => {
    const message = `Plan done: key ${SECRET_KEY} token ${JWT} mail ${MAIL} file ${HOME}/project/notes.txt ok`;
    writeJournal([launched()]);
    const r = runHook(sendPayload({}, { message }), { HOME, USERPROFILE: HOME });
    expectQuiet(r);
    const text = journalText();
    for (const secret of [SECRET_KEY, JWT, MAIL, `${HOME}/`, 'a1b2c3d4a1b2c3d4', 'c2lnbmF0dXJl']) {
      assert.equal(text.includes(secret), false, `not in the journal: ${secret.slice(0, 12)}...`);
    }
    const { summary } = journalLines().find((l) => l['event'] === 'report');
    assert.ok(summary.startsWith('Plan done: key '), summary);
    assert.ok(summary.includes('project/notes.txt'), summary);
    assert.ok(summary.endsWith(' ok'), summary);
  });

  it('never lets a secret that sits on a later line reach the journal', () => {
    summaryOf(`headline\nthe key is ${SECRET_KEY}\n${JWT}`);
    const text = journalText();
    assert.equal(text.includes(SECRET_KEY), false);
    assert.equal(text.includes(JWT), false);
  });

  it('keeps the destination as it was written', () => {
    writeJournal([launched()]);
    runHook(sendPayload({}, { to: 'ORCH-MAIN' }));
    assert.equal(journalLines().find((l) => l['event'] === 'report')['to'], 'ORCH-MAIN');
  });

  it('SY-13: scrubs additional forms of credentials and caps the destination', () => {
    const cases = [
      [`npm_${'a'.repeat(36)}`, '[secret]'],
      [`AIza${'b'.repeat(35)}`, '[secret]'],
      [`sk_live_${'c'.repeat(24)}`, '[secret]'],
      ['Authorization: Basic Zml4dHVyZQ==', 'Authorization: Basic [secret]'],
      ['password="example with spaces"', 'password=[secret]'],
      ['https://fixture:example@example.invalid/path', 'https://[secret]@example.invalid/path'],
      ['C:\\Users\\fixture\\project', '~\\project'],
    ];
    for (const [message, expected] of cases) assert.equal(summaryOf(message), expected, message);
    runHook(sendPayload({}, { to: 'x'.repeat(250) }));
    assert.equal(journalLines().at(-1).to, 'x'.repeat(200));
  });
});

// ---------------------------------------------------------------------------------------------
describe('report-detect: what writes nothing', () => {
  const unchanged = (setup, payload, label) => {
    setup();
    const before = journalText();
    const entries = readdirSync(dir).sort();
    expectQuiet(runHook(payload), label);
    assert.equal(journalText(), before, `${label}: the journal is unchanged`);
    assert.deepEqual(readdirSync(dir).sort(), entries, `${label}: nothing created`);
  };

  it('writes nothing for a sender that was not launched by the tool, and does not create a journal', () => {
    unchanged(() => {}, sendPayload(), 'no journal at all');
    assert.equal(existsSync(journal), false);
    unchanged(() => writeJournal([launched({ sessionId: SID_B })]), sendPayload(), 'another session is registered');
  });

  it('writes nothing for the orchestrator, even one that the journal also shows as launched and with state lines', () => {
    // Without the orchestrator rule this sender would count as registered: it has a launched line of its own.
    const ownLaunch = launched({ name: 'ORCH-MAIN', ref: '0f0f0f0f', sessionId: SID_O });
    unchanged(() => writeJournal([ownLaunch, orchestratorLine(), stateLine(), launched()]), sendPayload({ session_id: SID_O }), 'orchestrator');
    const control = runHook(sendPayload());
    expectQuiet(control);
    assert.equal(journalLines().filter((l) => l['event'] === 'report').length, 1, 'a launched session does report in the same journal');
  });

  it('writes nothing when the only trace of the sender is a T2a registry entry: it has no name', () => {
    unchanged(() => {
      writeJournal([orchestratorLine()]);
      writeFileSync(join(dir, `${SID_A}.json`), JSON.stringify({ sessionId: SID_A, status: 'open', cwd: '/repo-wt/a' }));
    }, sendPayload(), 'registry entry alone');
  });

  it('writes nothing without a usable session id in the payload', () => {
    writeJournal([launched()]);
    for (const session_id of [undefined, null, '', 42, {}, []]) {
      unchanged(() => {}, sendPayload({ session_id }), JSON.stringify(session_id) ?? 'undefined');
    }
  });

  it('writes nothing when the shape of the payload is not "a destination and a message, both strings"', () => {
    writeJournal([launched()]);
    const shapes = {
      'no tool_input': { session_id: SID_A },
      'tool_input is a string': sendPayload({ tool_input: 'to ORCH-MAIN' }),
      'tool_input is a list': sendPayload({ tool_input: ['ORCH-MAIN', 'hello'] }),
      'tool_input is null': sendPayload({ tool_input: null }),
      'no destination': sendPayload({ tool_input: { message: 'hello' } }),
      'no message': sendPayload({ tool_input: { to: 'ORCH-MAIN' } }),
      'destination is a number': sendPayload({ tool_input: { to: 7, message: 'hello' } }),
      'destination is a list': sendPayload({ tool_input: { to: ['ORCH-MAIN'], message: 'hello' } }),
      'message is a number': sendPayload({ tool_input: { to: 'ORCH-MAIN', message: 7 } }),
      'message is an object': sendPayload({ tool_input: { to: 'ORCH-MAIN', message: { text: 'hello' } } }),
      'a write call': sendPayload({ tool_input: { file_path: '/repo-wt/a/notes.txt', content: 'hello' } }),
      'a shell call': sendPayload({ tool_input: { command: 'git status' } }),
      'the other way round': sendPayload({ tool_input: { destination: 'ORCH-MAIN', text: 'hello' } }),
    };
    for (const [label, payload] of Object.entries(shapes)) unchanged(() => {}, payload, label);
  });

  it('writes nothing for a destination or a message that is empty', () => {
    writeJournal([launched()]);
    unchanged(() => {}, sendPayload({}, { message: '' }), 'empty message');
    unchanged(() => {}, sendPayload({}, { message: '  \n\t ' }), 'blank message');
    unchanged(() => {}, sendPayload({}, { to: '' }), 'empty destination');
  });
});

// ---------------------------------------------------------------------------------------------
describe('report-detect: it never blocks and never reads for nothing', () => {
  it('exits 0 with nothing printed on stdin that is empty, not JSON, null, a list or a bare value', () => {
    writeJournal([launched()]);
    for (const stdin of ['', '   ', 'not json{{{', 'null', '[]', '42', '"text"', '{"session_id": ']) expectQuiet(runHook(stdin), JSON.stringify(stdin));
    assert.equal(journalLines().length, 1, 'and nothing was added');
  });

  it('exits 0 when the journal cannot be written: the folder is a file', () => {
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    expectQuiet(runHook(sendPayload(), { MAGCC_SESSIONS_DIR: join(blocker, 'sessions') }));
  });

  it('exits 0 when the journal cannot be read: it is a folder', () => {
    mkdirSync(journal);
    expectQuiet(runHook(sendPayload()));
    assert.deepEqual(readdirSync(journal), []);
  });

  it('exits 0 on a journal full of bytes that are not text', () => {
    writeFileSync(journal, Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x0a]), Buffer.from(JSON.stringify(launched()) + '\n')]));
    expectQuiet(runHook(sendPayload()));
  });

  it('falls back to <home>/.magcc/sessions when no folder is given, and finds the launch there', () => {
    const home = join(dir, 'home');
    const folder = join(home, '.magcc', 'sessions');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'journal.jsonl'), `${JSON.stringify(launched())}\n`);
    const r = runHook(sendPayload(), { MAGCC_SESSIONS_DIR: '', HOME: home, USERPROFILE: home });
    expectQuiet(r);
    const lines = readFileSync(join(folder, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1])['event'], 'report');
  });

  it('does not read the journal when the shape of the payload does not fit (a journal that blocks when opened is never opened)', (t) => {
    const made = spawnSync('mkfifo', [journal]);
    if (made.error || made.status !== 0) return t.skip('mkfifo is not available here');
    const shapes = [
      sendPayload({ tool_input: { command: 'git status' } }),
      sendPayload({ tool_input: { to: 'ORCH-MAIN' } }),
      sendPayload({ tool_input: { message: 'hello' } }),
      sendPayload({ tool_input: { to: 7, message: 'hello' } }),
      { session_id: SID_A },
      '{}',
    ];
    for (const payload of shapes) {
      const r = runHook(payload);
      assert.equal(r.error, undefined, `the hook finished in time for ${JSON.stringify(payload)}`);
      assert.equal(r.code, 0);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Judges added against the surviving mutants of a third-party review. Every secret is assembled at run
// time from parts, and every expected text is a literal written from the contract.

describe('report-detect: the sender must be named', () => {
  it('writes nothing without a session id even when a launched line has none either (nothing equals nothing)', () => {
    const noId = { schema: 1, ts: '2026-12-10T19:17:00.000Z', event: 'launched', name: 'PLAN-A', ref: 'a1b2c3d4' };
    writeJournal([noId]);
    const before = journalText();
    for (const session_id of [undefined, null, '', '   ']) {
      expectQuiet(runHook(sendPayload({ session_id })), JSON.stringify(session_id) ?? 'undefined');
      assert.equal(journalText(), before, JSON.stringify(session_id) ?? 'undefined');
    }
    writeJournal([{ ...noId, sessionId: '' }]);
    const blank = journalText();
    expectQuiet(runHook(sendPayload({ session_id: '' })));
    assert.equal(journalText(), blank, 'an empty id matches an empty id of the journal: still nothing');
  });
});

// ---------------------------------------------------------------------------------------------
describe('report-detect: the summary is exactly 200 characters at most', () => {
  const summaryOf = (message) => {
    writeJournal([launched()]);
    runHook(sendPayload({}, { message }));
    return journalLines().find((l) => l['event'] === 'report')['summary'];
  };

  it('keeps 200 characters of a long line, no more, no less', () => {
    assert.equal(summaryOf('y'.repeat(150)), 'y'.repeat(150));
    assert.equal(summaryOf('y'.repeat(199)), 'y'.repeat(199));
    assert.equal(summaryOf('y'.repeat(200)), 'y'.repeat(200));
    assert.equal(summaryOf('y'.repeat(201)), 'y'.repeat(200));
    assert.equal(summaryOf('y'.repeat(900)), 'y'.repeat(200));
  });

  it('hides a secret that sits across the 200th character before cutting: no fragment of it reaches the journal', () => {
    const key = ['sk', 'proj', 'q'.repeat(40)].join('-');
    const summary = summaryOf(`${'w'.repeat(194)} ${key} and the rest`);
    assert.equal(summary.includes('sk-'), false, summary);
    assert.equal(summary.includes('proj'), false, summary);
    assert.equal(summary.includes('qqqq'), false, summary);
    assert.equal(summary, `${'w'.repeat(194)} [secr`);
    assert.equal(journalText().includes('sk-proj'), false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('report-detect: every kind of secret is hidden, in the summary and in the destination', () => {
  const filler = (char, n) => char.repeat(n);
  const alnum = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const SECRETS = {
    'a GitHub token (ghp)': ['gh', 'p_', alnum].join(''),
    'a GitHub token (gho)': ['gh', 'o_', alnum].join(''),
    'a GitHub token (ghu)': ['gh', 'u_', alnum].join(''),
    'a GitHub token (ghs)': ['gh', 's_', alnum].join(''),
    'a GitHub token (ghr)': ['gh', 'r_', alnum].join(''),
    'a fine-grained GitHub token': ['github', 'pat', alnum, filler('z', 20)].join('_'),
    'a GitLab token': ['gl', 'pat-', alnum].join(''),
    'a GitLab token with dashes and underscores': ['gl', 'pat-', 'ab_cd-'.repeat(5), 'abcdef'].join(''),
    'a cloud access key id': ['AK', 'IA', 'A1B2C3D4E5F6G7H8'].join(''),
    'a chat token (xoxb)': ['xo', 'xb-', '1234567890-abcdefghij'].join(''),
    'a chat token (xoxp)': ['xo', 'xp-', '1234567890-abcdefghij'].join(''),
    'a chat token (xoxa)': ['xo', 'xa-', '1234567890-abcdefghij'].join(''),
    'a project API key (proj)': ['sk', 'proj', alnum].join('-'),
    'an API key (ant) with dashes and underscores': ['sk', 'ant', `${'ab_cd-'.repeat(5)}abcdef`].join('-'),
    'an API key (admin)': ['sk', 'admin', alnum].join('-'),
    'an API key (svcacct)': ['sk', 'svcacct', alnum].join('-'),
    'an API key (or-v1)': ['sk', 'or', 'v1', alnum].join('-'),
    'a plain API key': ['sk', alnum].join('-'),
    'a token of the JWT form': ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmaXh0dXJlIn0', 'c2lnbmF0dXJlLWZpeHR1cmU'].join('.'),
    'a private key block': ['-----BEGIN RSA PRIVATE KEY', '-----', 'MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu', '-----END RSA PRIVATE KEY', '-----'].join(''),
  };

  const reportFor = (input) => {
    writeJournal([launched()]);
    runHook(sendPayload({}, input));
    return journalLines().find((l) => l['event'] === 'report');
  };

  for (const [label, secret] of Object.entries(SECRETS)) {
    it(`replaces ${label} by [secret], and keeps the words around it`, () => {
      const report = reportFor({ message: `before ${secret} after`, to: `bot-${secret}` });
      assert.equal(report['summary'], 'before [secret] after');
      assert.equal(report['to'], 'bot-[secret]');
      assert.equal(journalText().includes(secret.slice(4, 30)), false);
    });
  }

  it('hides the value of a Bearer header and keeps the word Bearer', () => {
    const token = ['abcd', 'efgh', 'ijkl', 'mnop', 'qrst'].join('');
    const report = reportFor({ message: `curl with Bearer ${token} done`, to: `Bearer ${token}` });
    assert.equal(report['summary'], 'curl with Bearer [secret] done');
    assert.equal(report['to'], 'Bearer [secret]');
    assert.equal(reportFor({ message: 'Bearer short15chars_ ok' })['summary'], 'Bearer short15chars_ ok', 'under 16 characters it is no token');
  });

  it('leaves a token that is too short to be one', () => {
    const shortGh = ['gh', 'p_', alnum.slice(0, 19)].join('');
    const shortSk = ['sk', 'proj', alnum.slice(0, 19)].join('-');
    assert.equal(reportFor({ message: `${shortGh} ${shortSk}` })['summary'], `${shortGh} ${shortSk}`);
  });

  it('replaces the home folder of a user by ~, on Linux and on macOS, and an e-mail address by [email]', () => {
    const mail = ['dev', 'example.com'].join('@');
    assert.equal(reportFor({ message: 'see /' + 'home/alice/work/notes ok' })['summary'], 'see ~/work/notes ok');
    assert.equal(reportFor({ message: 'see /Users/alice/work/notes ok' })['summary'], 'see ~/work/notes ok');
    assert.equal(reportFor({ message: `mail ${mail} now`, to: `${mail}` })['summary'], 'mail [email] now');
    assert.equal(reportFor({ message: 'x', to: `/Users/alice/${mail}` })['to'], '~/[email]');
  });

  it('cleans the destination too: a control character becomes a space and the ends are trimmed', () => {
    const report = reportFor({ message: 'hello', to: ' ORCH\u0007-MAIN\t' });
    assert.equal(report['to'], 'ORCH -MAIN');
    assert.equal(journalText().split('\n').filter(Boolean).length, 2, 'one report is one line');
  });
});
