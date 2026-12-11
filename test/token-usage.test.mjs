// Tests of scripts/token-usage.mjs: the extraction and window rules (called as functions, on
// hand-written synthetic lines) and the command line (spawned, on hand-written fixtures under
// test/fixtures/transcripts/). Nothing here reads a real session transcript.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeAgents, analyzeExtracted, extractAgent } from '../scripts/token-usage.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/token-usage.mjs', import.meta.url));
const PACKAGE = fileURLToPath(new URL('../package.json', import.meta.url));
const ROOT = fileURLToPath(new URL('./fixtures/transcripts/', import.meta.url));

// ─── Synthetic lines (same shape as a transcript: message id, usage, cache fields) ───────────────

let seq = 0;
const asst = (id, ts, model, u) => ({
  type: 'assistant', timestamp: ts, requestId: `req_${id}`, uuid: `u${seq++}`,
  message: {
    id, model, content: [],
    usage: {
      input_tokens: u.inp ?? 0, cache_creation_input_tokens: u.cw ?? 0, cache_read_input_tokens: u.cr ?? 0,
      output_tokens: u.out ?? 0,
    },
  },
});
const LARGE = 'model-large';
const SMALL = 'model-small';
const main = (lines, sessionId = 's1') => ({ agentId: null, sessionId, isMain: true, meta: null, lines });
const sub = (agentId, meta, lines, sessionId = 's1') => ({ agentId, sessionId, isMain: false, meta, lines });
const run = (agents, extra = {}) => analyzeAgents({ agents, since: '2026-11-05', until: '2026-11-19', ...extra });

function cli(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('extraction and de-duplication', () => {
  it('a message written on several lines is ONE call; usage taken from the first line', () => {
    const e = extractAgent(main([
      asst('m1', '2026-11-10T10:00:00Z', LARGE, { inp: 2, cw: 100, cr: 900, out: 5 }),
      asst('m1', '2026-11-10T10:00:01Z', LARGE, { inp: 9, cw: 9, cr: 9, out: 9 }),
      asst('m1', '2026-11-10T10:00:02Z', LARGE, { inp: 9, cw: 9, cr: 9, out: 9 }),
    ]));
    assert.equal(e.calls.length, 1);
    assert.deepEqual([e.calls[0].inp, e.calls[0].cw, e.calls[0].cr], [2, 100, 900]);
    const { metrics } = analyzeExtracted({ extracted: [e], since: '2026-11-05' });
    assert.equal(metrics.coverage.calls, 1);
  });

  it('falls back on the request id when the message has no id', () => {
    const a = asst('x', '2026-11-10T10:00:00Z', LARGE, { inp: 1 });
    delete a.message.id;
    const b = { ...a, timestamp: '2026-11-10T10:00:01Z' };
    assert.equal(extractAgent(main([a, b])).calls.length, 1);
  });

  it('synthetic messages are ignored, a compaction summary is not a call, a line without timestamp is counted apart', () => {
    const noStamp = asst('n', '2026-11-10T10:00:03Z', LARGE, { inp: 1 });
    delete noStamp.timestamp;
    const e = extractAgent(main([
      asst('s', '2026-11-10T10:00:00Z', '<synthetic>', { inp: 1 }),
      { type: 'user', isCompactSummary: true, timestamp: '2026-11-10T10:00:01Z', message: { content: 'summary' } },
      { type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-10T10:00:02Z', compactMetadata: { preTokens: 428513 } },
      noStamp,
      asst('m', '2026-11-10T10:01:00Z', LARGE, { inp: 1, cr: 10 }),
    ]));
    assert.equal(e.synthetic, 1);
    assert.equal(e.compactSummaries, 1);
    assert.equal(e.noTimestamp, 1);
    assert.equal(e.calls.length, 1);
  });

  it('nested sub-agents: a message present in two files is counted once', () => {
    const shared = asst('dup', '2026-11-10T10:00:00Z', SMALL, { inp: 1, cr: 500_000 });
    const copy = { ...shared, timestamp: '2026-11-10T10:00:05Z' };
    const { metrics } = run([
      main([]),
      sub('a1', { agentType: 'engineer', toolUseId: 'tu1', spawnDepth: 1 }, [shared]),
      sub('a2', { agentType: 'engineer', toolUseId: 'tu2', spawnDepth: 2, parentAgentId: 'a1' }, [copy]),
    ]);
    assert.equal(metrics.coverage.calls, 1);
    assert.equal(metrics.coverage.duplicateMessagesDropped, 1);
    assert.equal(metrics.t1.subAgentCalls, 1);
    assert.equal(metrics.coverage.nestedSubAgents, 0); // the nested one kept no call
  });

  it('the earliest copy wins, whatever the order of the agents', () => {
    const early = asst('dup', '2026-11-10T10:00:00Z', SMALL, { inp: 1, cr: 500_000 });
    const late = { ...early, timestamp: '2026-11-10T10:00:05Z' };
    const { metrics } = run([
      main([]),
      sub('a1', { agentType: 'engineer', toolUseId: 'tu1' }, [late]),
      sub('a2', { agentType: 'scout', toolUseId: 'tu2', spawnDepth: 2, parentAgentId: 'a1' }, [early]),
    ]);
    assert.equal(metrics.coverage.subAgentsWithCalls, 1);
    assert.equal(metrics.coverage.nestedSubAgents, 1); // a2 owns the call
  });

  it('nested sub-agents are counted once each', () => {
    const { metrics } = run([
      main([]),
      sub('a1', { agentType: 'planner', toolUseId: 'tu1', spawnDepth: 1 }, [asst('p1', '2026-11-10T10:00:00Z', LARGE, { inp: 1 })]),
      sub('a2', { agentType: 'scout', toolUseId: 'tu2', spawnDepth: 2, parentAgentId: 'a1' }, [asst('s1', '2026-11-10T10:00:00Z', LARGE, { inp: 1 })]),
    ]);
    assert.equal(metrics.coverage.subAgentsWithCalls, 2);
    assert.equal(metrics.coverage.nestedSubAgents, 1);
  });

  it('a sub-agent without sidecar is counted as such', () => {
    const { metrics } = run([main([]), sub('a1', null, [asst('p1', '2026-11-10T10:00:00Z', LARGE, { inp: 1 })])]);
    assert.equal(metrics.coverage.subAgentsWithoutMeta, 1);
  });

  it('descriptions and prompt text never come out', () => {
    const { metrics } = run([
      main([asst('m', '2026-11-10T10:00:00Z', LARGE, { inp: 1 })]),
      sub('a1', { agentType: 'engineer', toolUseId: 'tu1', description: 'SECRET-DESC' }, [asst('s', '2026-11-10T10:05:00Z', SMALL, { inp: 1 })]),
    ]);
    assert.ok(!JSON.stringify(metrics).includes('SECRET'));
  });
});

describe('T1 - context bands of the sub-agents', () => {
  it('share >= 400k, denominator = sub-agent calls; the orchestrator is outside the criterion', () => {
    const calls = [
      asst('c1', '2026-11-10T10:00:00Z', SMALL, { inp: 1, cr: 50_000 }), // lt100k
      asst('c2', '2026-11-10T10:00:10Z', SMALL, { inp: 1, cw: 10_000, cr: 150_000 }), // lt200k
      asst('c3', '2026-11-10T10:00:20Z', SMALL, { inp: 1, cr: 300_000 }), // lt400k
      asst('c4', '2026-11-10T10:00:30Z', SMALL, { inp: 1, cr: 399_998 }), // 399 999: lt400k
      asst('c5', '2026-11-10T10:00:40Z', SMALL, { inp: 0, cr: 400_000 }), // ge400k (boundary included)
      asst('c6', '2026-11-10T10:00:50Z', SMALL, { inp: 0, cw: 100_000, cr: 450_000 }), // ge400k
    ];
    const { metrics } = run([
      main([asst('mm', '2026-11-10T10:00:00Z', LARGE, { inp: 1, cr: 900_000 })]),
      sub('a1', { agentType: 'engineer', toolUseId: 'tu1', spawnDepth: 1 }, calls),
    ]);
    const { t1 } = metrics;
    assert.equal(t1.subAgentCalls, 6);
    assert.equal(t1.callsGe400k, 2);
    assert.ok(Math.abs(t1.shareGe400k - 2 / 6) < 1e-4);
    assert.equal(t1.bands.lt100k.n, 1);
    assert.equal(t1.bands.lt200k.n, 1);
    assert.equal(t1.bands.lt400k.n, 2);
    assert.equal(t1.bands.ge400k.n, 2);
  });

  it('the t1 block has exactly the keys of the full tool, and nothing about cost', () => {
    const { metrics } = run([main([]), sub('a1', null, [asst('c', '2026-11-10T10:00:00Z', SMALL, { inp: 1 })])]);
    assert.deepEqual(Object.keys(metrics), ['params', 'coverage', 't1']);
    assert.deepEqual(Object.keys(metrics.t1), ['subAgentCalls', 'callsGe400k', 'shareGe400k', 'bands']);
    assert.deepEqual(Object.keys(metrics.t1.bands), ['lt100k', 'lt200k', 'lt400k', 'ge400k']);
    for (const b of Object.values(metrics.t1.bands)) assert.deepEqual(Object.keys(b), ['n', 'share']);
    assert.ok(!/cost|price/i.test(JSON.stringify(metrics)));
  });

  it('shares are rounded to 4 decimals: thirds give 0.3333 and 0.6667', () => {
    // 1 call below 100k and 2 calls of 400k or more: 1/3 and 2/3.
    const lines = [
      asst('a', '2026-11-10T10:00:00Z', SMALL, { inp: 1, cr: 50_000 }),
      asst('b', '2026-11-10T10:00:10Z', SMALL, { inp: 1, cr: 450_000 }),
      asst('c', '2026-11-10T10:00:20Z', SMALL, { inp: 1, cr: 500_000 }),
    ];
    const { t1 } = run([main([]), sub('a1', { agentType: 'engineer' }, lines)]).metrics;
    assert.equal(t1.subAgentCalls, 3);
    assert.equal(t1.callsGe400k, 2);
    assert.equal(t1.shareGe400k, 0.6667);
    assert.deepEqual(Object.values(t1.bands).map((b) => b.share), [0.3333, 0, 0, 0.6667]);
  });

  it('shares that fall exactly on a half of the 4th decimal round up', () => {
    // 32 calls: 1/32 = 0.03125, 5/32 = 0.15625 and 21/32 = 0.65625 are exact in binary, so each
    // sits exactly on a half: rounding gives 0.0313, 0.1563 and 0.6563 (truncating would give ...2, ...2, ...2).
    const ctxOf = { lt100k: 50_000, lt200k: 150_000, lt400k: 300_000, ge400k: 450_000 };
    const counts = { lt100k: 21, lt200k: 5, lt400k: 5, ge400k: 1 };
    const lines = [];
    for (const [band, n] of Object.entries(counts)) {
      for (let i = 0; i < n; i++) lines.push(asst(`${band}-${i}`, '2026-11-10T10:00:00Z', SMALL, { inp: 1, cr: ctxOf[band] - 1 }));
    }
    const { t1 } = run([main([]), sub('a1', { agentType: 'engineer' }, lines)]).metrics;
    assert.equal(t1.subAgentCalls, 32);
    assert.equal(t1.callsGe400k, 1);
    assert.equal(t1.shareGe400k, 0.0313);
    assert.deepEqual(Object.values(t1.bands).map((b) => b.share), [0.6563, 0.1563, 0.1563, 0.0313]);
  });

  it('no sub-agent call: shares are 0, never NaN', () => {
    const { metrics } = run([main([asst('m', '2026-11-10T10:00:00Z', LARGE, { inp: 1, cr: 900_000 })])]);
    assert.equal(metrics.t1.subAgentCalls, 0);
    assert.equal(metrics.t1.shareGe400k, 0);
    assert.equal(metrics.t1.bands.ge400k.share, 0);
  });
});

describe('window (UTC, half-open)', () => {
  it('since included, until EXCLUDED, judged on the day of each message', () => {
    const { metrics } = run([
      main([]),
      sub('a1', { agentType: 'engineer' }, [
        asst('a', '2026-11-04T23:59:59Z', SMALL, { cr: 450_000 }),
        asst('b', '2026-11-05T00:00:00Z', SMALL, { cr: 450_000 }),
        asst('c', '2026-11-18T23:59:59Z', SMALL, { cr: 10 }),
        asst('d', '2026-11-19T00:00:00Z', SMALL, { cr: 450_000 }),
      ]),
    ]);
    assert.equal(metrics.coverage.calls, 2);
    assert.equal(metrics.t1.subAgentCalls, 2);
    assert.equal(metrics.t1.callsGe400k, 1);
    assert.deepEqual(metrics.params, { since: '2026-11-05', until: '2026-11-19', window: '[2026-11-05, 2026-11-19)', dates: 'UTC' });
  });

  it('without until the window has no upper bound', () => {
    const { metrics } = analyzeAgents({
      agents: [main([asst('z', '2030-01-01T00:00:00Z', LARGE, { inp: 1 })])], since: '2026-11-05',
    });
    assert.equal(metrics.coverage.calls, 1);
    assert.equal(metrics.params.until, null);
  });
});

describe('determinism and zero dependency', () => {
  it('two analyses of the same inputs give identical output, whatever the order of the agents', () => {
    const agents = [
      main([asst('m', '2026-11-10T10:00:00Z', LARGE, { inp: 1, cr: 5 })], 'sB'),
      sub('a1', { agentType: 'engineer', toolUseId: 't1' }, [asst('s', '2026-11-10T10:00:00Z', SMALL, { inp: 1, cr: 500_000 })], 'sA'),
    ];
    assert.equal(JSON.stringify(run(agents)), JSON.stringify(run([...agents].reverse())));
  });

  it('the script imports only node: modules and the package declares no dependency', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    const imports = src.split('\n').filter((l) => /^\s*import\b|require\(/.test(l));
    assert.ok(imports.length > 0);
    for (const l of imports) assert.match(l, /from 'node:[a-z]+'/, l);
    const pkg = JSON.parse(readFileSync(PACKAGE, 'utf8'));
    assert.equal(pkg.dependencies, undefined);
  });
});

describe('command line', () => {
  const base = ['--root', ROOT, '--project', 'proj-a', '--since', '2026-11-05', '--until', '2026-11-19'];

  it('reads the fixture project: main session, sub-agents with and without sidecar, strays ignored', () => {
    const r = cli(...base, '--json');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    const m = JSON.parse(r.out);
    assert.deepEqual(Object.keys(m), ['params', 'coverage', 't1']);
    assert.deepEqual(m.t1, {
      subAgentCalls: 6,
      callsGe400k: 1,
      shareGe400k: 0.1667,
      bands: {
        lt100k: { n: 2, share: 0.3333 },
        lt200k: { n: 2, share: 0.3333 },
        lt400k: { n: 1, share: 0.1667 },
        ge400k: { n: 1, share: 0.1667 },
      },
    });
    assert.deepEqual(m.coverage, {
      calls: 7,
      sessions: 2,
      mainAgentsWithCalls: 1,
      subAgentsWithCalls: 3,
      nestedSubAgents: 1,
      subAgentsWithoutMeta: 1,
      subAgentsWithPickedEffortModel: 0,
      duplicateMessagesDropped: 1,
      syntheticIgnored: 1,
      compactSummariesSeen: 1,
      callsWithoutTimestamp: 1,
    });
  });

  it('params carry no path: the root and the project folder never come out', () => {
    const r = cli(...base, '--json');
    const { params } = JSON.parse(r.out);
    assert.deepEqual(params, { since: '2026-11-05', until: '2026-11-19', window: '[2026-11-05, 2026-11-19)', dates: 'UTC' });
    assert.ok(!r.out.includes(ROOT));
    assert.ok(!r.out.includes('proj-a'));
    assert.ok(!r.out.includes('SECRET'));
  });

  it('a wider window changes the counts: until is excluded, absent means no bound', () => {
    const open = JSON.parse(cli('--root', ROOT, '--project', 'proj-a', '--since', '2026-11-05', '--json').out);
    assert.equal(open.t1.subAgentCalls, 7); // + the call of 2026-11-19
    assert.equal(open.t1.callsGe400k, 2);
    const narrow = JSON.parse(cli('--root', ROOT, '--project', 'proj-a', '--since', '2026-11-12', '--until', '2026-11-13', '--json').out);
    assert.equal(narrow.t1.subAgentCalls, 1);
    assert.equal(narrow.coverage.sessions, 1);
  });

  it('default output is a short text summary', () => {
    const r = cli(...base);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Sub-agent calls: 6; with a context of 400k or more: 1 \(16\.67 %\)/);
  });

  it('a file last written before --since is skipped without being read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'token-usage-'));
    try {
      mkdirSync(join(dir, 'p', 's', 'subagents'), { recursive: true });
      const file = join(dir, 'p', 's', 'subagents', 'agent-z.jsonl');
      writeFileSync(file, `${JSON.stringify(asst('old', '2026-11-10T10:00:00Z', SMALL, { cr: 450_000 }))}\n`);
      const args = ['--root', dir, '--project', 'p', '--since', '2026-11-05', '--json'];
      assert.equal(JSON.parse(cli(...args).out).t1.subAgentCalls, 1);
      const old = new Date('2026-10-01T00:00:00Z');
      utimesSync(file, old, old);
      assert.equal(JSON.parse(cli(...args).out).t1.subAgentCalls, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('command line: the file window and the project folder', () => {
  const SINCE_MS = Date.parse('2026-11-05T00:00:00Z');

  function withTranscript(project, fn) {
    const dir = mkdtempSync(join(tmpdir(), 'token-usage-'));
    try {
      mkdirSync(join(dir, project), { recursive: true });
      const file = join(dir, project, 's1.jsonl');
      writeFileSync(file, `${JSON.stringify(asst('m', '2026-11-10T10:00:00Z', LARGE, { cr: 450_000 }))}\n`);
      fn(dir, file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('reads a file last written exactly at midnight UTC of --since, skips one written a millisecond before', () => {
    withTranscript('p', (dir, file) => {
      const args = ['--root', dir, '--project', 'p', '--since', '2026-11-05', '--json'];
      const callsOf = () => JSON.parse(cli(...args).out).coverage.calls;
      utimesSync(file, new Date(SINCE_MS), new Date(SINCE_MS));
      assert.equal(callsOf(), 1, 'mtime == since: read');
      utimesSync(file, new Date(SINCE_MS - 1), new Date(SINCE_MS - 1));
      assert.equal(callsOf(), 0, 'mtime < since: skipped');
      utimesSync(file, new Date(SINCE_MS + 1), new Date(SINCE_MS + 1));
      assert.equal(callsOf(), 1, 'mtime > since: read');
    });
  });

  it('accepts a project folder that starts with a dash, as --project <dir> and as --project=<dir>', () => {
    // The harness names project folders after the path of the project, e.g. "-home-user-dev-demo".
    withTranscript('-home-user-dev-demo', (dir) => {
      const rest = ['--root', dir, '--since', '2026-11-05', '--json'];
      const spaced = cli('--project', '-home-user-dev-demo', ...rest);
      const joined = cli('--project=-home-user-dev-demo', ...rest);
      assert.equal(joined.code, 0, joined.err);
      assert.equal(spaced.code, 0, spaced.err);
      assert.equal(spaced.err, '');
      assert.equal(spaced.out, joined.out);
      const m = JSON.parse(spaced.out);
      assert.equal(m.t1.subAgentCalls, 0, 'the transcript is a main session: no sub-agent call');
      assert.equal(m.coverage.calls, 1);
      assert.equal(m.coverage.mainAgentsWithCalls, 1);
    });
  });
});

describe('usage errors exit 2 with a message on stderr and nothing on stdout', () => {
  const cases = {
    'no --project': ['--root', ROOT, '--since', '2026-11-05'],
    'no arguments': [],
    'no --since': ['--root', ROOT, '--project', 'proj-a'],
    'bad --since': ['--root', ROOT, '--project', 'proj-a', '--since', 'yesterday'],
    'bad --until': ['--root', ROOT, '--project', 'proj-a', '--since', '2026-11-05', '--until', '2026-13'],
    'unknown option': ['--root', ROOT, '--project', 'proj-a', '--since', '2026-11-05', '--fix'],
    'positional argument': ['--root', ROOT, '--project', 'proj-a', '--since', '2026-11-05', 'extra'],
    'project folder missing': ['--root', ROOT, '--project', 'no-such-project', '--since', '2026-11-05'],
  };
  for (const [label, args] of Object.entries(cases)) {
    it(label, () => {
      const r = cli(...args);
      assert.equal(r.code, 2, `stderr: ${r.err}`);
      assert.equal(r.out, '');
      assert.match(r.err, /usage: node scripts\/token-usage\.mjs/);
    });
  }

  it('--project followed by another flag is not given that flag as its value', () => {
    const r = cli('--project', '--json', '--since', '2026-01-01', '--root', ROOT);
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
    // The flag must not be taken as the folder name: no "not found" for a folder called --json.
    assert.doesNotMatch(r.err, /project folder not found/);
    assert.match(r.err, /^token-usage: .*--project/);
    assert.match(r.err, /usage: node scripts\/token-usage\.mjs --project <dir>/);
  });

  it('--project has no default: the message says it is required', () => {
    assert.match(cli('--since', '2026-11-05').err, /--project <dir> is required/);
  });
});
