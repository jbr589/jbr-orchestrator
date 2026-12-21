// Tests of the pure part of the forge watcher (scripts/forge-watch.mjs): the core and the two forge adapters.
//
//   scripts/lib/forge-watch-core.mjs   vocabularies, limits, HTTP reading, verdict helpers, state lines, heartbeat
//   scripts/lib/state-dir.mjs          where the state lives (MAGCC_STATE_DIR > XDG_STATE_HOME > ~/.local/state)
//   scripts/lib/forge/glab.mjs         GitLab: argv builders, reading of a merge request, verdicts
//   scripts/lib/forge/gh.mjs           GitHub: argv builders, reading of a pull request and its check-runs, verdicts
//
// None of these modules touches the disk, the network or the clock: the time and the environment are arguments.
// The command line (spawned, with fake `gh` and `glab`) is judged in forge-watch-cli.test.mjs.
//
// Replay: MAGCC_JUDGE_LIB=<folder> points the file at another `scripts/lib` folder (a throw-away reference
// implementation, for instance); without it the modules of this repository are judged.
//
// Contract fixed here (the rules come from the plan of the tool; the texts are the literals below):
//   verdicts  merged | failed | closed | not-found | expired       causes  job-failed | canceled | skipped | manual
//   until     merged (the only condition)                            forges  gh | glab
//   client side, a silent watcher is `watcher-silent` with the cause absent | stale | auth
//   exit codes  0 OK, 1 negative, 2 silent, 3 unknown, 4 usage
//   a closed vocabulary is never cast: a value outside its table drops the line (or the signal) with a
//   `warning: ...` line, and the result stays harmless
//
// Every property of a parsed value is read with brackets, the way the neighbouring tests do.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIB = process.env['MAGCC_JUDGE_LIB']
  ? pathToFileURL(`${resolve(process.env['MAGCC_JUDGE_LIB'])}/`)
  : new URL('../scripts/lib/', import.meta.url);
const core = await import(new URL('forge-watch-core.mjs', LIB));
const stateDir = await import(new URL('state-dir.mjs', LIB));
const glab = await import(new URL('forge/glab.mjs', LIB));
const gh = await import(new URL('forge/gh.mjs', LIB));

const FIXTURES = new URL('./fixtures/forge-watch/', import.meta.url);
const raw = (file) => readFileSync(new URL(file, FIXTURES), 'utf8');
const fixture = (file) => JSON.parse(raw(file));
const copy = (value) => JSON.parse(JSON.stringify(value));

// The name of the pid file, written in pieces: in one piece it would read as a dotted host name.
const PID_FILE = ['serve', 'pid'].join('.');
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const MERGE = 'f0e1d2c3b4a5968778695a4b3c2d1e0f11223344';
const MR_URL = 'https://git.example.com/team/tool/-/merge_requests/7';
const PIPELINE_URL = 'https://git.example.com/team/tool/-/pipelines/4242';
const PR_URL = 'https://github.com/org/repo/pull/5';

/** The text `glab api -i` prints: the status line ends with a bare LF, the headers with CRLF, then the JSON body. */
function http(status, body, headers = {}) {
  const lines = Object.entries({ 'Content-Type': 'application/json', ...headers }).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  return `HTTP/2.0 ${status} X\n${lines}\r\n${typeof body === 'string' ? body : JSON.stringify(body)}`;
}
const parsed = (status, body, headers) => core.readHttpResponse(http(status, body, headers));
const warningsText = (result) => result['warnings'].join('\n');

/** The tokens that would make a command write: none may ever appear in an argv built by an adapter. */
const WRITING = ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', 'merge'];
function assertReadOnly(argv) {
  assert.ok(Array.isArray(argv) && argv.every((item) => typeof item === 'string'), 'an argv is an array of strings');
  for (const item of argv) {
    assert.ok(!WRITING.includes(item), `${JSON.stringify(item)} would write`);
    assert.ok(!/^--(method|field|raw-field|input)=/.test(item), `${JSON.stringify(item)} would write`);
  }
}

// ---------------------------------------------------------------------------------------------
describe('limits and vocabularies', () => {
  it('fixes the numbers of the contract', () => {
    assert.deepEqual({ ...core.LIMITS }, {
      intervalMs: 30_000, backoffMaxMs: 300_000, toleranceMs: 90_000, waitPollMs: 5_000,
      expiryMs: 86_400_000, retryAfterMaxS: 600, maxPages: 10, lineMaxBytes: 4096,
    });
  });
  it('fixes the closed vocabularies and the exit codes', () => {
    assert.deepEqual([...core.UNTIL], ['merged']);
    assert.deepEqual([...core.FORGES], ['gh', 'glab']);
    assert.ok(['merged', 'failed', 'closed', 'not-found', 'expired'].every((value) => core.VERDICTS.includes(value)));
    assert.ok(['job-failed', 'canceled', 'skipped', 'manual'].every((value) => core.CAUSES.includes(value)));
    assert.deepEqual([...core.SILENT_CAUSES], ['absent', 'stale', 'auth']);
    assert.deepEqual([...core.HEARTBEAT_STATES], ['ok', 'backoff', 'auth']);
    assert.deepEqual({ ...core.EXIT }, { OK: 0, NEGATIVE: 1, SILENT: 2, UNKNOWN: 3, USAGE: 4 });
  });
  it('freezes the tables', () => {
    for (const table of [core.UNTIL, core.FORGES, core.VERDICTS, core.CAUSES, core.SILENT_CAUSES, core.LIMITS, core.EXIT]) {
      assert.ok(Object.isFrozen(table));
    }
  });
});

describe('where the state lives', () => {
  it('MAGCC_STATE_DIR wins over XDG_STATE_HOME, which wins over the home folder', () => {
    assert.equal(stateDir.stateRoot({ MAGCC_STATE_DIR: '/srv/state', XDG_STATE_HOME: '/x', HOME: '/h' }), '/srv/state');
    assert.equal(stateDir.stateRoot({ XDG_STATE_HOME: '/x', HOME: '/h' }), '/x/jbr-orchestrator');
    assert.equal(stateDir.stateRoot({ HOME: '/h' }), '/h/.local/state/jbr-orchestrator');
  });
  it('ignores an empty MAGCC_STATE_DIR and an XDG_STATE_HOME that is empty or not absolute', () => {
    assert.equal(stateDir.stateRoot({ MAGCC_STATE_DIR: '', XDG_STATE_HOME: '/x', HOME: '/h' }), '/x/jbr-orchestrator');
    assert.equal(stateDir.stateRoot({ XDG_STATE_HOME: 'relative/state', HOME: '/h' }), '/h/.local/state/jbr-orchestrator');
    assert.equal(stateDir.stateRoot({ XDG_STATE_HOME: '', HOME: '/h' }), '/h/.local/state/jbr-orchestrator');
  });
  it('throws when no folder can be found', () => {
    assert.throws(() => stateDir.stateRoot({}), Error);
    assert.throws(() => stateDir.stateRoot({ HOME: '' }), Error);
    assert.throws(() => stateDir.stateRoot({ XDG_STATE_HOME: 'relative' }), Error);
  });
  it('lays the files out: appended files under forge-watch and monitor, replaced files next to them', () => {
    assert.deepEqual({ ...stateDir.statePaths({ MAGCC_STATE_DIR: '/srv/state' }) }, {
      root: '/srv/state',
      forgeWatchDir: '/srv/state/forge-watch',
      subscriptions: '/srv/state/forge-watch/subscriptions.jsonl',
      journal: '/srv/state/forge-watch/journal.jsonl',
      heartbeat: '/srv/state/forge-watch/heartbeat.json',
      pidFile: `/srv/state/forge-watch/${PID_FILE}`,
      monitorDir: '/srv/state/monitor',
      cursor: '/srv/state/monitor/cursor.json',
      batches: '/srv/state/monitor/batches.jsonl',
    });
  });
});

describe('validators', () => {
  it('validateProject: two segments or more of letters, digits, dot, underscore, dash; no dot segment', () => {
    for (const good of ['org/repo', 'team/tool', 'group/sub/group/proj.x_y-z', 'a/...']) assert.equal(core.validateProject(good), true, good);
    const tooLong = `a/${'x'.repeat(254)}`;
    assert.equal(core.validateProject(`a/${'x'.repeat(253)}`), true);
    assert.equal(core.validateProject(tooLong), false);
    for (const bad of ['tool', '', 'a/', '/a', 'a//b', 'a/../b', '../a', 'a/./b', 'a/..', 'a/b c', 'a/b?x=1', 'a/b%2Fc', null, undefined, 42]) {
      assert.equal(core.validateProject(bad), false, String(bad));
    }
  });
  it('validateChange: an integer of 1 or more', () => {
    assert.equal(core.validateChange(1), true);
    assert.equal(core.validateChange(897), true);
    for (const bad of [0, -1, 1.5, Number.NaN, '5', null, undefined]) assert.equal(core.validateChange(bad), false, String(bad));
  });
  it('isSha: exactly 40 hexadecimal digits', () => {
    assert.equal(core.isSha(HEAD), true);
    for (const bad of [HEAD.slice(1), `${HEAD}0`, `g${HEAD.slice(1)}`, '', null, undefined, 12, {}]) assert.equal(core.isSha(bad), false);
  });
  it('validateHost: a host name starts with a letter or a digit; dots and dashes only inside; 253 characters at most', () => {
    for (const good of ['git.example.com', 'a', '9lives.example.com', 'ghe-1.example.com', 'x'.repeat(253)]) {
      assert.equal(core.validateHost(good), true, good);
    }
    for (const bad of ['.example.com', '-example.com', '.', '-', '', 'x'.repeat(254), 'a b.example.com', 'https://example.com', 'example.com/x', 'a_b.example.com', null, undefined, 5]) {
      assert.equal(core.validateHost(bad), false, String(bad));
    }
  });
  it('isSubscriber: 1 to 64 characters, no control character', () => {
    assert.equal(core.isSubscriber('ORCH-MAIN'), true);
    assert.equal(core.isSubscriber('x'.repeat(64)), true);
    for (const bad of ['', 'x'.repeat(65), 'a\nb', 'a\u0000b', null, 7]) assert.equal(core.isSubscriber(bad), false);
  });
});

describe('reading an HTTP answer', () => {
  it('reads the status, the lower-cased headers and the JSON body of `api -i`', () => {
    const response = core.readHttpResponse(raw('http-glab-merged.txt'));
    assert.equal(response['status'], 200);
    assert.ok(response['headers'] instanceof Map);
    assert.equal(response['headers'].get('content-type'), 'application/json');
    assert.equal(response['headers'].has('Content-Type'), false);
    assert.equal(response['body']['state'], 'merged');
    assert.equal(response['body']['merge_commit_sha'], MERGE);
  });
  it('reads a 404 and its message', () => {
    const response = core.readHttpResponse(raw('http-404.txt'));
    assert.equal(response['status'], 404);
    assert.deepEqual(response['body'], { message: '404 Not found' });
  });
  it('accepts CRLF everywhere', () => {
    const crlf = raw('http-404.txt').replace(/\r?\n/g, '\r\n');
    assert.equal(core.readHttpResponse(crlf)['status'], 404);
    assert.deepEqual(core.readHttpResponse(crlf)['body'], { message: '404 Not found' });
  });
  it('gives null when the first line is not an HTTP status line, and never throws', () => {
    for (const bad of ['', '{"a":1}', 'tool: 404 Not found (HTTP 404)', 'HTTP/2.0 abc OK\n\n{}', 'HTTP/2 20 OK\n\n{}', null, undefined, 42]) {
      assert.equal(core.readHttpResponse(bad), null, String(bad));
    }
  });
  it('reads an empty or unreadable body as null', () => {
    assert.equal(core.readHttpResponse('HTTP/2.0 200 OK\r\nA: b\r\n\r\n')['body'], null);
    assert.equal(core.readHttpResponse('HTTP/2.0 200 OK\r\nA: b\r\n\r\n<html>')['body'], null);
    assert.equal(core.readHttpResponse('HTTP/1.1 200 OK')['body'], null);
  });
});

describe('classifying an HTTP answer', () => {
  const classify = (code, response) => core.classifyHttp({ code, response });

  it('ok: a 2xx with a JSON body', () => {
    const result = classify(0, core.readHttpResponse(raw('http-glab-merged.txt')));
    assert.equal(result['kind'], 'ok');
    assert.equal(result['delayMs'], null);
    assert.deepEqual(result['warnings'], []);
  });
  it('backoff: 429, any 5xx, no answer at all, an unreadable answer, a 2xx without a body', () => {
    assert.equal(classify(0, core.readHttpResponse(raw('http-429.txt')))['kind'], 'backoff');
    assert.equal(classify(0, parsed(503, {}))['kind'], 'backoff');
    assert.equal(classify(0, parsed(502, {}))['kind'], 'backoff');
    assert.equal(classify(1, null)['kind'], 'backoff');
    assert.equal(classify(0, null)['kind'], 'backoff');
    assert.equal(classify(0, core.readHttpResponse('HTTP/2.0 200 OK\r\n\r\n<html>'))['kind'], 'backoff');
  });
  it('honours Retry-After on a backoff, in milliseconds', () => {
    assert.equal(classify(0, core.readHttpResponse(raw('http-429.txt')))['delayMs'], 30_000);
    assert.equal(classify(0, parsed(503, {}, { 'Retry-After': '7' }))['delayMs'], 7_000);
  });
  it('caps Retry-After at 600 s and ignores a value that is not a whole number of seconds', () => {
    assert.equal(classify(0, parsed(429, {}, { 'Retry-After': '99999' }))['delayMs'], 600_000);
    assert.equal(classify(0, parsed(429, {}, { 'Retry-After': '600' }))['delayMs'], 600_000);
    assert.equal(classify(0, parsed(429, {}, { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' }))['delayMs'], null);
    assert.equal(classify(0, parsed(429, {}, { 'Retry-After': '1.5' }))['delayMs'], null);
    assert.equal(classify(0, parsed(429, {}))['delayMs'], null);
  });
  it('auth: 401 and 403', () => {
    assert.equal(classify(0, parsed(401, { message: 'no' }))['kind'], 'auth');
    assert.equal(classify(1, parsed(403, { message: 'no' }))['kind'], 'auth');
  });
  it('not-found: a 404, whatever the exit code of the command (gh exits 1 on it, glab exits 0)', () => {
    for (const code of [0, 1]) {
      const result = classify(code, core.readHttpResponse(raw('http-404.txt')));
      assert.equal(result['kind'], 'not-found');
      assert.deepEqual(result['warnings'], []);
    }
  });
  it('error: any other status, with a warning that names it', () => {
    const result = classify(0, parsed(418, { message: 'x' }));
    assert.equal(result['kind'], 'error');
    assert.equal(result['warnings'].length, 1);
    assert.match(result['warnings'][0], /^warning: /);
    assert.match(result['warnings'][0], /418/);
  });
});

describe('the rhythm of the daemon', () => {
  const { roundDelay } = core;
  it('ok: the interval, and the backoff goes back to the interval', () => {
    assert.deepEqual({ ...roundDelay({ outcome: 'ok', backoffMs: 240_000, intervalMs: 30_000, retryAfterMs: null }) }, { delayMs: 30_000, backoffMs: 30_000 });
    assert.deepEqual({ ...roundDelay({ outcome: 'ok', backoffMs: 7_000, intervalMs: 7_000, retryAfterMs: null }) }, { delayMs: 7_000, backoffMs: 7_000 });
  });
  it('backoff: doubles from the interval and stops at 300 s', () => {
    let backoffMs = 30_000;
    const seen = [];
    for (let i = 0; i < 6; i++) {
      const step = roundDelay({ outcome: 'backoff', backoffMs, intervalMs: 30_000, retryAfterMs: null });
      seen.push(step['delayMs']);
      assert.equal(step['backoffMs'], step['delayMs']);
      backoffMs = step['backoffMs'];
    }
    assert.deepEqual(seen, [60_000, 120_000, 240_000, 300_000, 300_000, 300_000]);
  });
  it('backoff with Retry-After: the delay is the one asked for, even above 300 s; the backoff still doubles', () => {
    assert.deepEqual({ ...roundDelay({ outcome: 'backoff', backoffMs: 30_000, intervalMs: 30_000, retryAfterMs: 45_000 }) }, { delayMs: 45_000, backoffMs: 60_000 });
    assert.deepEqual({ ...roundDelay({ outcome: 'backoff', backoffMs: 30_000, intervalMs: 30_000, retryAfterMs: 600_000 }) }, { delayMs: 600_000, backoffMs: 60_000 });
  });
  it('auth: 300 s, and the backoff is left where it was', () => {
    assert.deepEqual({ ...roundDelay({ outcome: 'auth', backoffMs: 60_000, intervalMs: 30_000, retryAfterMs: null }) }, { delayMs: 300_000, backoffMs: 60_000 });
  });
});

describe('expiry', () => {
  it('a subscription expires at 24 h exactly, not before', () => {
    const start = Date.UTC(2026, 11, 12, 18, 0, 0);
    const subscription = { ts: '2026-12-12T18:00:00.000Z' };
    assert.equal(core.expired(subscription, start), false);
    assert.equal(core.expired(subscription, start + 24 * 3600_000 - 1), false);
    assert.equal(core.expired(subscription, start + 24 * 3600_000), true);
    assert.equal(core.expired(subscription, start + 48 * 3600_000), true);
  });
  it('an unreadable start or clock never expires anything', () => {
    assert.equal(core.expired({ ts: 'not a date' }, Date.UTC(2030, 0, 1)), false);
    assert.equal(core.expired({}, Date.UTC(2030, 0, 1)), false);
    assert.equal(core.expired({ ts: '2026-12-12T18:00:00.000Z' }, Number.NaN), false);
  });
});

// ---------------------------------------------------------------------------------------------
// The state files: JSON lines, one object per line, schema 1.

const SUB_TS = '2026-12-13T18:00:00.000Z';
const subscribeLine = (extra = {}) => ({
  v: 1, evt: 'subscribe', ts: SUB_TS, id: 'w-1a2b3c4d', forge: 'glab', host: 'git.example.com', project: 'team/tool',
  change: 7, until: 'merged', subscriber: 'ORCH-MAIN', ...extra,
});
const removeLine = (id = 'w-1a2b3c4d') => ({ v: 1, evt: 'remove', ts: '2026-12-13T18:05:00.000Z', id });
const journalLine = (extra = {}) => ({
  v: 1, ts: '2026-12-13T18:10:00.000Z', id: 'w-1a2b3c4d', forge: 'glab', host: 'git.example.com', project: 'team/tool', change: 7,
  until: 'merged', subscriber: 'ORCH-MAIN', verdict: 'merged', cause: null, sha: MERGE, url: MR_URL, job: null, ...extra,
});
const text = (value) => JSON.stringify(value);

describe('a subscription line', () => {
  it('reads a subscribe and a remove', () => {
    assert.deepEqual(core.readSubscriptionLine(text(subscribeLine())), { value: subscribeLine(), warnings: [] });
    assert.deepEqual(core.readSubscriptionLine(text(removeLine())), { value: removeLine(), warnings: [] });
  });
  it('reads a blank line as nothing, without a warning', () => {
    assert.deepEqual(core.readSubscriptionLine(''), { value: null, warnings: [] });
    assert.deepEqual(core.readSubscriptionLine('   '), { value: null, warnings: [] });
  });
  it('drops a malformed line or a value outside its table with one warning, and never throws', () => {
    const bad = [
      'not json', '[]', 'null', '42', '"x"',
      text(subscribeLine({ v: 2 })),
      text(subscribeLine({ evt: 'unknown' })),
      text(subscribeLine({ until: 'mergeable' })),
      text(subscribeLine({ until: 'closed' })),
      text(subscribeLine({ forge: 'none' })),
      text(subscribeLine({ forge: 'svn' })),
      text(subscribeLine({ host: 'bad host' })),
      text(subscribeLine({ host: '' })),
      text(subscribeLine({ host: 'https://git.example.com' })),
      text(subscribeLine({ id: 'w-XYZ' })),
      text(subscribeLine({ id: 'g-1a2b3c4d' })),
      text(subscribeLine({ project: 'team/../tool' })),
      text(subscribeLine({ project: 'tool' })),
      text(subscribeLine({ change: 0 })),
      text(subscribeLine({ change: '7' })),
      text(subscribeLine({ subscriber: '' })),
      text(subscribeLine({ subscriber: 'x'.repeat(65) })),
      text(subscribeLine({ subscriber: 'a\nb' })),
      text(subscribeLine({ ts: '2026-12-13T18:00:00+02:00' })),
      text(subscribeLine({ ts: 'yesterday' })),
      text(removeLine('free-id')),
    ];
    for (const line of bad) {
      const result = core.readSubscriptionLine(line);
      assert.equal(result['value'], null, line);
      assert.equal(result['warnings'].length, 1, line);
      assert.match(result['warnings'][0], /^warning: /, line);
    }
    for (const notALine of [null, undefined, 42, {}, []]) assert.equal(core.readSubscriptionLine(notALine)['value'], null);
  });
  it('accepts a subscriber of 64 characters', () => {
    assert.equal(core.readSubscriptionLine(text(subscribeLine({ subscriber: 'x'.repeat(64) })))['value']['subscriber'].length, 64);
  });
  it('accepts the host of each forge and of an enterprise instance', () => {
    for (const [forge, host] of [['gh', 'github.com'], ['gh', 'ghe.example.com'], ['glab', 'git.example.com']]) {
      assert.deepEqual(core.readSubscriptionLine(text(subscribeLine({ forge, host })))['warnings'], []);
    }
  });
  it('measures the 4 KiB limit in bytes, not in characters', () => {
    // 2100 two-byte characters: about 2100 characters long, more than 4096 bytes long.
    const over = text(subscribeLine({ extra: '\u00e9'.repeat(2100) }));
    assert.ok(over.length < 4096, 'fewer than 4096 characters');
    assert.ok(Buffer.byteLength(over) > 4096, 'more than 4096 bytes');
    const result = core.readSubscriptionLine(over);
    assert.equal(result['value'], null);
    assert.equal(result['warnings'].length, 1);
    assert.match(result['warnings'][0], /^warning: .*4096 bytes/);
  });
  it('drops a line longer than 4 KiB with a warning', () => {
    const over = text(subscribeLine({ extra: 'x'.repeat(4200) }));
    assert.ok(Buffer.byteLength(over) > 4096);
    const result = core.readSubscriptionLine(over);
    assert.equal(result['value'], null);
    assert.equal(result['warnings'].length, 1);
    assert.match(result['warnings'][0], /^warning: /);
  });
});

describe('a journal line', () => {
  it('reads a verdict with all its fields', () => {
    assert.deepEqual(core.readJournalLine(text(journalLine())), { value: journalLine(), warnings: [] });
  });
  it('reads every verdict and every cause of the vocabularies', () => {
    for (const verdict of core.VERDICTS) assert.equal(core.readJournalLine(text(journalLine({ verdict })))['value']['verdict'], verdict);
    for (const cause of core.CAUSES) {
      assert.equal(core.readJournalLine(text(journalLine({ verdict: 'failed', cause })))['value']['cause'], cause);
    }
    assert.equal(core.readJournalLine(text(journalLine({ verdict: 'expired', sha: null, url: null })))['value']['sha'], null);
  });
  it('drops `watcher-silent` (never written), an unknown verdict or cause and any malformed field, with a warning', () => {
    const extras = [
      { verdict: 'watcher-silent' }, { verdict: 'merge' }, { verdict: 'MERGED' }, { cause: 'red' }, { sha: 'abc' }, { url: '' }, { job: 12 },
      { v: 0 }, { ts: '2026-12-13' }, { id: 'zz' }, { until: 'closed' }, { change: -1 }, { project: '..' }, { forge: 'none' }, { host: 'a b' },
      { subscriber: '' },
    ];
    for (const extra of extras) {
      const result = core.readJournalLine(text(journalLine(extra)));
      assert.equal(result['value'], null, JSON.stringify(extra));
      assert.match(result['warnings'][0], /^warning: /);
    }
    assert.equal(core.readJournalLine('{')['value'], null);
    assert.equal(core.readJournalLine(undefined)['value'], null);
  });
  it('keeps a line of exactly 4096 bytes (without its newline) and drops one of 4097, with a warning', () => {
    const withUrl = (pad) => text(journalLine({ url: `https://git.example.com/${'x'.repeat(pad)}` }));
    const base = Buffer.byteLength(withUrl(0));
    const exact = withUrl(4096 - base);
    assert.equal(Buffer.byteLength(exact), 4096);
    assert.deepEqual(core.readJournalLine(exact)['warnings'], []);
    assert.notEqual(core.readJournalLine(exact)['value'], null);
    const over = withUrl(4097 - base);
    assert.equal(Buffer.byteLength(over), 4097);
    const result = core.readJournalLine(over);
    assert.equal(result['value'], null);
    assert.equal(result['warnings'].length, 1);
    assert.match(result['warnings'][0], /^warning: /);
  });
});

describe('reading a file and listing the active subscriptions', () => {
  const sub = (id, extra = {}) => subscribeLine({ id, ...extra });
  const verdictOf = (id) => ({ id, verdict: 'merged' });
  const ids = (list) => list.map((entry) => entry['id']);

  it('active = subscribed - removed - already judged, in order of subscription', () => {
    const subscriptions = [sub('w-00000001'), sub('w-00000002'), removeLine('w-00000002'), sub('w-00000003'), sub('w-00000004')];
    assert.deepEqual(ids(core.activeSubscriptions(subscriptions, [verdictOf('w-00000003')])), ['w-00000001', 'w-00000004']);
  });
  it('a remove written before its subscribe still removes; a repeated id counts once, the first wins', () => {
    assert.deepEqual(core.activeSubscriptions([removeLine('w-00000001'), sub('w-00000001')], []), []);
    assert.deepEqual(core.activeSubscriptions([sub('w-00000001'), sub('w-00000001', { subscriber: 'OTHER' })], []).map((e) => e['subscriber']), ['ORCH-MAIN']);
  });
  it('re-deriving from the same files gives the same set, and a judged id is never active again', () => {
    const subscriptions = [sub('w-00000001'), sub('w-00000002')];
    const journal = [verdictOf('w-00000001')];
    assert.deepEqual(core.activeSubscriptions(subscriptions, journal), core.activeSubscriptions(subscriptions, journal));
    assert.deepEqual(ids(core.activeSubscriptions(subscriptions, journal)), ['w-00000002']);
    assert.deepEqual(core.activeSubscriptions(subscriptions, [...journal, verdictOf('w-00000002')]), []);
  });
  it('a new subscription for the same change after a verdict is a new id, and it is active', () => {
    const subscriptions = [sub('w-00000001'), sub('w-00000009')];
    assert.deepEqual(ids(core.activeSubscriptions(subscriptions, [{ id: 'w-00000001', verdict: 'failed' }])), ['w-00000009']);
  });
  it('empty or missing inputs give an empty list', () => {
    assert.deepEqual(core.activeSubscriptions([], []), []);
    assert.deepEqual(core.activeSubscriptions(undefined, undefined), []);
  });
  it('readJsonl keeps the good lines and drops each bad line with its own warning', () => {
    const body = [text(sub('w-00000001')), 'garbage', '', `${text(removeLine('w-00000001'))}\r`, text(sub('w-00000002', { until: 'mergeable' })), ''].join('\n');
    const { values, warnings } = core.readJsonl(body, core.readSubscriptionLine);
    assert.deepEqual(values.map((v) => v['evt']), ['subscribe', 'remove']);
    assert.equal(warnings.length, 2);
    assert.deepEqual(core.readJsonl(undefined, core.readJournalLine), { values: [], warnings: [] });
  });
});

describe('the heartbeat', () => {
  const beat = (extra = {}) => ({ v: 1, ts: '2026-12-13T18:00:00.000Z', next: '2026-12-13T18:00:30.000Z', state: 'ok', pid: 4242, ...extra });
  const next = Date.parse('2026-12-13T18:00:30.000Z');

  it('reads a good heartbeat, an absent one, and an unreadable one', () => {
    assert.deepEqual(core.readHeartbeat(text(beat())), { present: true, value: beat(), warnings: [] });
    assert.deepEqual(core.readHeartbeat(null), { present: false, value: null, warnings: [] });
    for (const bad of ['', 'garbage', '[]', text(beat({ v: 2 })), text(beat({ state: 'recul' })), text(beat({ state: 'down' })),
      text(beat({ ts: 'x' })), text(beat({ next: 'x' })), text(beat({ pid: 0 })), text(beat({ pid: '4242' }))]) {
      const result = core.readHeartbeat(bad);
      assert.equal(result['present'], true, bad);
      assert.equal(result['value'], null, bad);
      assert.match(result['warnings'][0], /^warning: /, bad);
    }
  });
  it('accepts each state of the table', () => {
    for (const state of core.HEARTBEAT_STATES) assert.equal(core.readHeartbeat(text(beat({ state })))['value']['state'], state);
  });
  it('silence: none while the next beat is not more than 90 s late, stale after', () => {
    assert.equal(core.silenceCause(beat(), next - 5_000), null);
    assert.equal(core.silenceCause(beat(), next), null);
    assert.equal(core.silenceCause(beat(), next + 90_000), null);
    assert.equal(core.silenceCause(beat(), next + 90_001), 'stale');
    assert.equal(core.silenceCause(beat({ state: 'backoff' }), next + 90_000), null);
  });
  it('silence: absent without a heartbeat, auth when the daemon says so, and auth wins over stale', () => {
    assert.equal(core.silenceCause(null, next), 'absent');
    assert.equal(core.silenceCause(beat({ state: 'auth' }), next - 20_000), 'auth');
    assert.equal(core.silenceCause(beat({ state: 'auth' }), next + 10_000_000), 'auth');
  });
});

describe('the line a client prints', () => {
  it('merged: the 8 first characters of the merge commit', () => {
    assert.equal(core.waitLine(journalLine()), `WATCHER merged team/tool !7 ${MERGE.slice(0, 8)} ${MR_URL}`);
  });
  it('failed: the cause; closed: a dash; an empty url: a dash', () => {
    assert.equal(core.waitLine(journalLine({ verdict: 'failed', cause: 'job-failed', sha: HEAD, url: 'https://git.example.com/team/tool/-/jobs/305' })),
      'WATCHER failed team/tool !7 job-failed https://git.example.com/team/tool/-/jobs/305');
    assert.equal(core.waitLine(journalLine({ verdict: 'closed', sha: null })), `WATCHER closed team/tool !7 - ${MR_URL}`);
    assert.equal(core.waitLine(journalLine({ verdict: 'expired', sha: null, url: null })), 'WATCHER expired team/tool !7 - -');
    assert.equal(core.waitLine(journalLine({ verdict: 'not-found', sha: null, url: null })), 'WATCHER not-found team/tool !7 - -');
  });
  it('a silent watcher: `watcher-silent` and its cause', () => {
    for (const cause of core.SILENT_CAUSES) {
      assert.equal(core.waitLine({ verdict: 'watcher-silent', project: 'team/tool', change: 7, cause, url: null }), `WATCHER watcher-silent team/tool !7 ${cause} -`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('glab: the commands', () => {
  it('asks for the merge request, its jobs and its bridges with the host that is given, one page at a time', () => {
    assert.deepEqual(glab.changeArgv({ host: 'git.example.com', project: 'team/tool', change: 7 }),
      ['glab', 'api', '--hostname', 'git.example.com', '-i', 'projects/team%2Ftool/merge_requests/7']);
    assert.deepEqual(glab.changeArgv({ host: 'forge.example.org', project: 'g/sg/p', change: 3 }),
      ['glab', 'api', '--hostname', 'forge.example.org', '-i', 'projects/g%2Fsg%2Fp/merge_requests/3']);
    assert.deepEqual(glab.jobsArgv({ host: 'git.example.com', project: 'team/tool', pipelineId: 4242 }),
      ['glab', 'api', '--hostname', 'git.example.com', '-i', 'projects/team%2Ftool/pipelines/4242/jobs?per_page=100&page=1']);
    assert.deepEqual(glab.jobsArgv({ host: 'git.example.com', project: 'team/tool', pipelineId: 4242, page: 3 }),
      ['glab', 'api', '--hostname', 'git.example.com', '-i', 'projects/team%2Ftool/pipelines/4242/jobs?per_page=100&page=3']);
    assert.deepEqual(glab.bridgesArgv({ host: 'git.example.com', project: 'team/tool', pipelineId: 4242, page: 2 }),
      ['glab', 'api', '--hostname', 'git.example.com', '-i', 'projects/team%2Ftool/pipelines/4242/bridges?per_page=100&page=2']);
  });
  it('never builds a command that writes', () => {
    assertReadOnly(glab.changeArgv({ host: 'git.example.com', project: 'team/tool', change: 7 }));
    assertReadOnly(glab.jobsArgv({ host: 'git.example.com', project: 'team/tool', pipelineId: 1, page: 1 }));
    assertReadOnly(glab.bridgesArgv({ host: 'git.example.com', project: 'team/tool', pipelineId: 1, page: 1 }));
  });
  it('has no default host and refuses what would forge a path', () => {
    assert.throws(() => glab.changeArgv({ project: 'team/tool', change: 7 }), Error);
    assert.throws(() => glab.changeArgv({ host: '', project: 'team/tool', change: 7 }), Error);
    assert.throws(() => glab.changeArgv({ host: 'git.example.com', project: 'team/../tool', change: 7 }), Error);
    assert.throws(() => glab.changeArgv({ host: 'git.example.com', project: 'tool', change: 7 }), Error);
    assert.throws(() => glab.changeArgv({ host: 'git.example.com', project: 'team/tool', change: 0 }), Error);
    assert.throws(() => glab.changeArgv({ host: 'git.example.com', project: 'team/tool', change: '7' }), Error);
    assert.throws(() => glab.jobsArgv({ host: 'git.example.com', project: 'team/tool', pipelineId: 0 }), Error);
    assert.throws(() => glab.bridgesArgv({ host: 'git.example.com', project: 'team/tool', pipelineId: 5, page: 0 }), Error);
  });
  it('is the glab forge', () => {
    assert.equal(glab.id, 'glab');
  });
  it('reads the next page from X-Next-Page, which is empty on the last page', () => {
    assert.equal(glab.nextPage(parsed(200, [], { 'X-Next-Page': '2' })), 2);
    assert.equal(glab.nextPage(parsed(200, [], { 'X-Next-Page': '' })), null);
    assert.equal(glab.nextPage(parsed(200, [])), null);
    assert.equal(glab.nextPage(parsed(200, [], { 'X-Next-Page': 'x' })), null);
  });
});

describe('glab: the verdict of a merge request', () => {
  const opened = (status) => {
    const mr = fixture('glab-mr-opened-running.json');
    mr['head_pipeline']['status'] = status;
    return mr;
  };
  const judge = (input) => glab.judge({ until: 'merged', ...input });
  const NOT_YET = { terminal: false, warnings: [] };

  it('1: a condition outside the table is not terminal, with a warning', () => {
    for (const until of ['mergeable', 'closed', 'merge', '', undefined]) {
      const result = glab.judge({ until, body: fixture('glab-mr-merged.json') });
      assert.equal(result['terminal'], false);
      assert.match(warningsText(result), /^warning: /);
    }
  });
  it('2: merged with a merge commit gives merged, the commit and the address of the merge request', () => {
    assert.deepEqual(judge({ body: fixture('glab-mr-merged.json') }), {
      terminal: true, verdict: 'merged', cause: null, job: null, sha: MERGE, url: MR_URL, warnings: [],
    });
  });
  it('3: merged without a merge commit, or with a malformed one, is not terminal yet', () => {
    const noSha = fixture('glab-mr-merged.json');
    noSha['merge_commit_sha'] = null;
    assert.deepEqual(judge({ body: noSha }), NOT_YET);
    const shortSha = fixture('glab-mr-merged.json');
    shortSha['merge_commit_sha'] = 'f0e1d2c';
    assert.equal(judge({ body: shortSha })['terminal'], false);
  });
  it('3b: a merge request that says it is merged but is open, still running, with no merge commit, is not terminal', () => {
    const liar = opened('running');
    liar['detailed_merge_status'] = 'mergeable';
    assert.equal(liar['merge_commit_sha'], null);
    assert.deepEqual(judge({ body: liar }), NOT_YET);
  });
  it('4: closed gives closed and the address of the merge request', () => {
    const result = judge({ body: fixture('glab-mr-closed.json') });
    assert.equal(result['terminal'], true);
    assert.equal(result['verdict'], 'closed');
    assert.equal(result['cause'], null);
    assert.equal(result['url'], MR_URL);
  });
  it('5: locked (a merge is under way) is not terminal', () => {
    const locked = fixture('glab-mr-opened-running.json');
    locked['state'] = 'locked';
    assert.deepEqual(judge({ body: locked }), NOT_YET);
  });
  it('6: no pipeline, or a pipeline that is not the one of the head commit, is not terminal', () => {
    const none = opened('running');
    none['head_pipeline'] = null;
    assert.deepEqual(judge({ body: none }), NOT_YET);
    const old = opened('success');
    old['head_pipeline']['sha'] = '2'.repeat(40);
    assert.deepEqual(judge({ body: old }), NOT_YET);
    const oldRed = opened('failed');
    oldRed['head_pipeline']['sha'] = '2'.repeat(40);
    assert.equal(judge({ body: oldRed, jobs: fixture('glab-jobs-failed.json') })['terminal'], false);
    assert.equal(glab.needsDetail(oldRed), false);
  });
  it('7: a pipeline that is still going is not terminal', () => {
    for (const status of ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']) {
      assert.deepEqual(judge({ body: opened(status) }), NOT_YET, status);
    }
  });
  it('8: success is not terminal (the merge is awaited), even with a failed job that may fail', () => {
    assert.deepEqual(judge({ body: opened('success') }), NOT_YET);
    assert.equal(judge({ body: opened('success'), jobs: fixture('glab-jobs-failed.json') })['terminal'], false);
    assert.equal(glab.needsDetail(opened('success')), false);
  });
  it('9: failed names the first red job by id and ignores a job that is allowed to fail', () => {
    const result = judge({ body: opened('failed'), jobs: fixture('glab-jobs-failed.json') });
    assert.deepEqual({ ...result }, {
      terminal: true, verdict: 'failed', cause: 'job-failed', sha: HEAD, job: 'verify',
      url: 'https://git.example.com/team/tool/-/jobs/305', warnings: [],
    });
    // the order of reading does not decide
    assert.equal(judge({ body: opened('failed'), jobs: fixture('glab-jobs-failed.json').reverse() })['job'], 'verify');
    // the lowest id wins
    const two = fixture('glab-jobs-failed.json');
    two[0]['status'] = 'failed'; // lint, id 301 < 305
    assert.equal(judge({ body: opened('failed'), jobs: two })['job'], 'lint');
  });
  it('9b: a failed job that may fail is never the one kept', () => {
    const jobs = fixture('glab-jobs-failed.json').filter((job) => job['allow_failure'] === true || job['status'] !== 'failed');
    const result = judge({ body: opened('failed'), jobs });
    assert.equal(result['verdict'], 'failed');
    assert.equal(result['job'], null);
    assert.equal(result['url'], PIPELINE_URL);
  });
  it('9c: the only red element is a bridge', () => {
    const jobs = fixture('glab-jobs-failed.json').filter((job) => job['status'] === 'success');
    const result = judge({ body: opened('failed'), jobs, bridges: fixture('glab-bridges-failed.json') });
    assert.equal(result['verdict'], 'failed');
    assert.equal(result['job'], 'downstream-gate');
    assert.equal(result['url'], 'https://git.example.com/team/tool/-/pipelines/4300');
  });
  it('9d: jobs and bridges together, the lowest id wins; jobs that were not read give a verdict without a job', () => {
    const early = fixture('glab-bridges-failed.json');
    early[0]['id'] = 100;
    assert.equal(judge({ body: opened('failed'), jobs: fixture('glab-jobs-failed.json'), bridges: early })['job'], 'downstream-gate');
    assert.equal(judge({ body: opened('failed'), jobs: fixture('glab-jobs-failed.json'), bridges: fixture('glab-bridges-failed.json') })['job'], 'verify');
    const unread = judge({ body: opened('failed') });
    assert.equal(unread['verdict'], 'failed');
    assert.equal(unread['job'], null);
    assert.equal(unread['url'], PIPELINE_URL);
  });
  it('10-12: canceled, skipped and manual are failures with their own cause and the address of the pipeline', () => {
    for (const [status, cause] of [['canceled', 'canceled'], ['skipped', 'skipped'], ['manual', 'manual']]) {
      const result = judge({ body: opened(status) });
      assert.equal(result['terminal'], true, status);
      assert.equal(result['verdict'], 'failed', status);
      assert.equal(result['cause'], cause, status);
      assert.equal(result['sha'], HEAD, status);
      assert.equal(result['job'], null, status);
      assert.equal(result['url'], PIPELINE_URL, status);
    }
  });
  it('13: a state or a pipeline status outside the table is dropped with a warning, never cast', () => {
    const draft = fixture('glab-mr-opened-running.json');
    draft['state'] = 'draft';
    const a = judge({ body: draft });
    assert.equal(a['terminal'], false);
    assert.match(warningsText(a), /^warning: .*draft/);
    const b = judge({ body: opened('exploding') });
    assert.equal(b['terminal'], false);
    assert.match(warningsText(b), /^warning: .*exploding/);
    assert.equal(judge({ body: null })['terminal'], false);
    assert.match(warningsText(judge({ body: null })), /^warning: /);
    const noHead = fixture('glab-mr-opened-running.json');
    delete noHead['diff_refs'];
    assert.equal(judge({ body: noHead })['terminal'], false);
    assert.match(warningsText(judge({ body: noHead })), /^warning: /);
  });
  it('the detailed merge status never decides', () => {
    for (const detail of ['not_open', 'mergeable', 'unchecked', 'ci_still_running', 'broken_status', undefined]) {
      const red = opened('failed');
      red['detailed_merge_status'] = detail;
      const result = judge({ body: red, jobs: fixture('glab-jobs-failed.json') });
      assert.equal(result['verdict'], 'failed', String(detail));
      assert.equal(result['job'], 'verify', String(detail));
      const running = opened('running');
      running['detailed_merge_status'] = detail;
      assert.equal(judge({ body: running })['terminal'], false, String(detail));
    }
  });
  it('needsDetail: only a merge request that is open and whose pipeline of the head commit failed', () => {
    assert.equal(glab.needsDetail(opened('failed')), true);
    for (const body of [opened('running'), opened('success'), opened('canceled'), opened('skipped'), opened('manual'),
      fixture('glab-mr-merged.json'), fixture('glab-mr-closed.json'), null, undefined]) {
      assert.equal(glab.needsDetail(body), false);
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('gh: the commands', () => {
  it('asks for the pull request without a host name on github.com, with the host name elsewhere', () => {
    assert.deepEqual(gh.changeArgv({ host: 'github.com', project: 'org/repo', change: 5 }),
      ['gh', 'api', '-i', 'repos/org/repo/pulls/5']);
    assert.deepEqual(gh.changeArgv({ host: 'ghe.example.com', project: 'org/repo', change: 5 }),
      ['gh', 'api', '--hostname', 'ghe.example.com', '-i', 'repos/org/repo/pulls/5']);
  });
  it('asks for the check-runs of the head commit, 100 per page', () => {
    assert.deepEqual(gh.checksArgv({ host: 'github.com', project: 'org/repo', sha: HEAD, page: 2 }),
      ['gh', 'api', '-i', `repos/org/repo/commits/${HEAD}/check-runs?per_page=100&page=2`]);
    assert.deepEqual(gh.checksArgv({ host: 'github.com', project: 'org/repo', sha: HEAD }),
      ['gh', 'api', '-i', `repos/org/repo/commits/${HEAD}/check-runs?per_page=100&page=1`]);
    assert.deepEqual(gh.checksArgv({ host: 'ghe.example.com', project: 'org/repo', sha: HEAD, page: 1 }),
      ['gh', 'api', '--hostname', 'ghe.example.com', '-i', `repos/org/repo/commits/${HEAD}/check-runs?per_page=100&page=1`]);
  });
  it('never builds a command that writes', () => {
    assertReadOnly(gh.changeArgv({ host: 'github.com', project: 'org/repo', change: 5 }));
    assertReadOnly(gh.changeArgv({ host: 'ghe.example.com', project: 'org/repo', change: 5 }));
    assertReadOnly(gh.checksArgv({ host: 'github.com', project: 'org/repo', sha: HEAD, page: 1 }));
  });
  it('refuses what would forge a path: an owner and a repository only, a whole number, a full commit', () => {
    assert.throws(() => gh.changeArgv({ host: 'github.com', project: 'a/b/c', change: 5 }), Error);
    assert.throws(() => gh.changeArgv({ host: 'github.com', project: 'repo', change: 5 }), Error);
    assert.throws(() => gh.changeArgv({ host: 'github.com', project: 'org/..', change: 5 }), Error);
    assert.throws(() => gh.changeArgv({ host: 'github.com', project: 'org/repo', change: 0 }), Error);
    assert.throws(() => gh.checksArgv({ host: 'github.com', project: 'org/repo', sha: 'abc', page: 1 }), Error);
    assert.throws(() => gh.checksArgv({ host: 'github.com', project: 'org/repo', sha: HEAD, page: 0 }), Error);
  });
  it('is the gh forge', () => {
    assert.equal(gh.id, 'gh');
  });
  it('reads the next page from the Link header', () => {
    const base = 'https://api.example.com/repositories/1/commits/x/check-runs?per_page=100';
    const link = `<${base}&page=2>; rel="next", <${base}&page=5>; rel="last"`;
    assert.equal(gh.nextPage(parsed(200, {}, { Link: link })), 2);
    assert.equal(gh.nextPage(parsed(200, {}, { Link: `<${base}&page=1>; rel="prev", <${base}&page=1>; rel="first"` })), null);
    assert.equal(gh.nextPage(parsed(200, {})), null);
  });
});

describe('gh: the verdict of a pull request', () => {
  const NOT_YET = { terminal: false, warnings: [] };
  const checks = () => fixture('gh-check-runs.json')['check_runs'];
  const run = (id, name, status, conclusion) => ({
    id, name, status, conclusion, html_url: `https://github.com/org/repo/runs/${id}`, details_url: `https://github.com/org/repo/runs/${id}`,
  });
  const judge = (input) => gh.judge({ until: 'merged', ...input });

  it('a condition outside the table is not terminal, with a warning', () => {
    for (const until of ['mergeable', '', undefined]) {
      const result = gh.judge({ until, body: fixture('gh-pr-merged.json') });
      assert.equal(result['terminal'], false);
      assert.match(warningsText(result), /^warning: /);
    }
  });
  it('a pull request with a merge time is merged, with the merge commit and the address of the pull request', () => {
    assert.deepEqual({ ...judge({ body: fixture('gh-pr-merged.json') }) }, {
      terminal: true, verdict: 'merged', cause: null, job: null, sha: MERGE, url: PR_URL, warnings: [],
    });
  });
  it('a merge time without a valid merge commit is not terminal yet (the commit is asked for again)', () => {
    for (const sha of [null, undefined, '', 'abc', MERGE.slice(1), `${MERGE}0`]) {
      const body = fixture('gh-pr-merged.json');
      body['merge_commit_sha'] = sha;
      assert.deepEqual(judge({ body }), NOT_YET, String(sha));
    }
    const missing = fixture('gh-pr-merged.json');
    delete missing['merge_commit_sha'];
    assert.deepEqual(judge({ body: missing }), NOT_YET);
  });
  it('a closed pull request without a merge time is closed', () => {
    const result = judge({ body: fixture('gh-pr-closed.json') });
    assert.equal(result['terminal'], true);
    assert.equal(result['verdict'], 'closed');
    assert.equal(result['cause'], null);
    assert.equal(result['url'], PR_URL);
  });
  it('an open pull request needs its check-runs: without them there is no verdict', () => {
    assert.equal(gh.needsDetail(fixture('gh-pr-open.json')), true);
    assert.deepEqual(judge({ body: fixture('gh-pr-open.json') }), NOT_YET);
    assert.deepEqual(judge({ body: fixture('gh-pr-open.json'), checks: null }), NOT_YET);
    assert.deepEqual(judge({ body: fixture('gh-pr-open.json'), checks: [] }), NOT_YET);
  });
  it('needsDetail: false once the pull request is merged or closed, or when it has no head commit', () => {
    for (const body of [fixture('gh-pr-merged.json'), fixture('gh-pr-closed.json'), null, undefined]) assert.equal(gh.needsDetail(body), false);
    const noHead = fixture('gh-pr-open.json');
    noHead['head']['sha'] = 'abc';
    assert.equal(gh.needsDetail(noHead), false);
    assert.equal(judge({ body: noHead, checks: checks() })['terminal'], false);
  });
  it('failed only when every check-run of the head commit is completed: the first failure is named', () => {
    const result = judge({ body: fixture('gh-pr-open.json'), checks: checks() });
    assert.deepEqual({ ...result }, {
      terminal: true, verdict: 'failed', cause: 'job-failed', sha: HEAD, job: 'tests',
      url: 'https://github.com/org/repo/runs/12', warnings: [],
    });
  });
  it('the failure that is named is the one of the lowest id, whatever the order of the list', () => {
    const late = run(52, 'late', 'completed', 'failure');
    const early = run(51, 'early', 'completed', 'cancelled');
    const fine = run(50, 'fine', 'completed', 'success');
    for (const list of [[late, early, fine], [fine, late, early], [early, fine, late]]) {
      const result = judge({ body: fixture('gh-pr-open.json'), checks: list });
      assert.equal(result['verdict'], 'failed');
      assert.equal(result['job'], 'early');
      assert.equal(result['cause'], 'canceled');
      assert.equal(result['url'], 'https://github.com/org/repo/runs/51');
    }
  });
  it('a failed check-run with no usable id comes after the ones that have an id', () => {
    const anonymous = { name: 'anon', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/org/repo/runs/anon' };
    const result = judge({ body: fixture('gh-pr-open.json'), checks: [anonymous, run(60, 'numbered', 'completed', 'timed_out')] });
    assert.equal(result['job'], 'numbered');
  });
  it('a check-run that is not completed gives no verdict, even when another one has failed', () => {
    for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
      const list = [...checks(), run(14, 'deploy', status, null)];
      assert.deepEqual(judge({ body: fixture('gh-pr-open.json'), checks: list }), NOT_YET, status);
    }
  });
  it('a conclusion of timed_out is a failure like failure', () => {
    const result = judge({ body: fixture('gh-pr-open.json'), checks: [run(21, 'slow', 'completed', 'timed_out')] });
    assert.equal(result['verdict'], 'failed');
    assert.equal(result['cause'], 'job-failed');
    assert.equal(result['job'], 'slow');
  });
  it('cancelled is canceled, action_required is manual', () => {
    const canceled = judge({ body: fixture('gh-pr-open.json'), checks: [run(22, 'build', 'completed', 'success'), run(23, 'tests', 'completed', 'cancelled')] });
    assert.equal(canceled['verdict'], 'failed');
    assert.equal(canceled['cause'], 'canceled');
    assert.equal(canceled['sha'], HEAD);
    const manual = judge({ body: fixture('gh-pr-open.json'), checks: [run(24, 'approve', 'completed', 'action_required')] });
    assert.equal(manual['verdict'], 'failed');
    assert.equal(manual['cause'], 'manual');
  });
  it('success, neutral and skipped never fail: no verdict, the merge is awaited', () => {
    const list = [run(31, 'a', 'completed', 'success'), run(32, 'b', 'completed', 'neutral'), run(33, 'c', 'completed', 'skipped')];
    assert.deepEqual(judge({ body: fixture('gh-pr-open.json'), checks: list }), NOT_YET);
    assert.deepEqual(judge({ body: fixture('gh-pr-open.json'), checks: [run(34, 'only', 'completed', 'skipped')] }), NOT_YET);
  });
  it('a conclusion outside the table is dropped with a warning, and never makes a failure', () => {
    const result = judge({ body: fixture('gh-pr-open.json'), checks: [run(41, 'a', 'completed', 'success'), run(42, 'b', 'completed', 'exploding')] });
    assert.equal(result['terminal'], false);
    assert.match(warningsText(result), /^warning: .*exploding/);
  });
  it('a state outside the table, or a body that is not an object, is not terminal, with a warning', () => {
    const odd = fixture('gh-pr-open.json');
    odd['state'] = 'draft';
    const result = judge({ body: odd, checks: checks() });
    assert.equal(result['terminal'], false);
    assert.match(warningsText(result), /^warning: .*draft/);
    assert.equal(judge({ body: null })['terminal'], false);
    assert.match(warningsText(judge({ body: null })), /^warning: /);
  });
});

// ---------------------------------------------------------------------------------------------
describe('purity', () => {
  const FILES = ['forge-watch-core.mjs', 'state-dir.mjs', 'forge/glab.mjs', 'forge/gh.mjs'];
  const source = (file) => readFileSync(fileURLToPath(new URL(file, LIB)), 'utf8');

  it('no module reads the disk, spawns a process, talks to the network or reads the clock', () => {
    for (const file of FILES) {
      const body = source(file);
      const imports = [...body.matchAll(/^\s*import\s[^;]*?from\s+'([^']+)'/gm)].map((found) => found[1]);
      for (const from of imports) {
        assert.ok(from.startsWith('.') || from === 'node:path', `${file} imports ${from}`);
      }
      assert.doesNotMatch(body, /new Date\(\s*\)|setTimeout|setInterval|process\.|performance\.|\bfetch\(/, file);
      assert.doesNotMatch(body, /\bDate\b\s*\.\s*now/, file);
    }
  });
  it('the adapters build arguments and read answers; they never run anything', () => {
    for (const file of ['forge/glab.mjs', 'forge/gh.mjs']) {
      assert.doesNotMatch(source(file), /child_process|execFile|spawn|(?<![.\w])exec\(/, file);
    }
  });
});
