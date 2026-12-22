// Tests of the cost of a task: scripts/task-cost.mjs, its pure core scripts/lib/task-cost-core.mjs and its table of prices.
//
//   node scripts/task-cost.mjs <session-id> [--json] [--prices <file>]
//
// The task is ONE session of the harness: its main transcript and its sub-agents (read by the transcript reader, see
// transcript.test.mjs). The cost is the price of the tokens at the public API price: a figure to compare, not a bill.
//
// The table of prices is a JSON file (the tool has no dependency, so no reader of another format):
//   scripts/task-cost-prices.json
//   { "as_of": "YYYY-MM-DD",
//     "cache_write_multiplier": { "ttl_5m": <n > 0>, "ttl_1h": <n > 0> },
//     "models": { "<model id>": { "input": <$ per million>, "output": <$>, "cache_read": <$> }, "<prefix>*": { ... } } }
//   a key that ends with `*` is a prefix (a dated id of a model); the exact id wins, then the LONGEST prefix.
//   `--prices <file>` replaces the table of the tool for one run.
//
// Cost of one call, in dollars (prices are per million tokens):
//   input * price.input + cacheWrite5m * price.input * ttl_5m + cacheWrite1h * price.input * ttl_1h
//   + cacheRead * price.cache_read + output * price.output          (cacheWrite5m = cacheWrite - cacheWrite1h)
//
// Core (no disk, no clock, no environment), exports judged here:
//   parsePrices(text)                              { prices, warnings }      throws an Error whose message starts with `prices: `
//   resolvePrice(prices, model)                    { id, input?, output?, cacheRead? } | null
//   taskCost({ id, calls, firstMs, lastMs }, prices)   { report, warnings }
//   renderReport(report)                           the text of the report, without a final line break
//   `calls` are the calls of the transcript reader (see transcript.test.mjs); `report` is the object of `--json`.
//
// Texts fixed here
//   warnings   warning: no price for model <id>: the cost is a lower bound
//              warning: model <id> has no <input|output|cache_read> price: the cost is a lower bound
//                  (only when a call of that model has tokens of that kind; the cost of the rest is still counted)
//              warning: prices: model <id>: unknown field "<field>" ignored
//              warning: prices: model <id>: <field> must be a number >= 0, ignored
//              warning: prices: model <id>: not an object, ignored
//              one line per model (and per field), never repeated; a closed vocabulary is never cast
//   report     Task cost for <id>
//                duration: 5 s                 seconds with at most 3 decimals, `-` never
//                calls:    2
//                models:   <ids sorted, ", ">  or `-` when there is no call
//                tokens:   input <n>, output <n>, cache read <n>, cache written <n>     plain integers, no grouping
//                cost:     $<4 decimals> (API-equivalent price, prices as of <as_of>)
//                          or ($<..> (lower bound[: no price for <model, ...>], API-equivalent price, prices as of <as_of>)
//              each line after the first is two spaces, the label padded to 10 characters, the value
//   --json     two-space indented JSON and a final line break:
//              { id, startedAt, endedAt, durationMs, calls,
//                tokens: { input, output, cacheRead, cacheWrite },
//                models: { "<id>": { calls, input, output, cacheRead, cacheWrite, costUsd: number | null } },   ids sorted
//                costUsd, lowerBound, pricesAsOf }
//              a model without any price has costUsd null: it is left out of the total and `lowerBound` is true
//   stderr     usage error (exit 2, nothing on stdout):
//                usage: node scripts/task-cost.mjs <session-id> [--json] [--prices <file>]
//              no readable transcript (exit 1, nothing on stdout):  task-cost: no readable transcript for session <id>
//              table unreadable (exit 1, nothing on stdout):         task-cost: prices: <reason>
//              the `warning: ...` lines of the table, of the reader and of the cost, before anything else is decided
//   exit       0 done, 1 not found or unreadable, 2 usage error
//
// The transcripts are found from the HOME of the process: <home>/.claude/projects/<folder>/<session id>.jsonl
//
// Replay: MAGCC_JUDGE_LIB=<folder> points the core at another `scripts/lib` folder, MAGCC_JUDGE_TASK_COST=<file> the command,
// MAGCC_JUDGE_PRICES_FILE=<file> the table of the tool (a throw-away reference, for instance).

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIB = process.env['MAGCC_JUDGE_LIB']
  ? pathToFileURL(`${resolve(process.env['MAGCC_JUDGE_LIB'])}/`)
  : new URL('../scripts/lib/', import.meta.url);
const core = await import(new URL('task-cost-core.mjs', LIB));
const SCRIPT = process.env['MAGCC_JUDGE_TASK_COST'] ?? fileURLToPath(new URL('../scripts/task-cost.mjs', import.meta.url));
const PRICES_FILE = process.env['MAGCC_JUDGE_PRICES_FILE'] ?? fileURLToPath(new URL('../scripts/task-cost-prices.json', import.meta.url));
const POLICY_FILE = fileURLToPath(new URL('../setup/model-policy.toml', import.meta.url));

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const iso = (seconds) => new Date(T0 + seconds * 1000).toISOString();
const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-9, `${label ?? 'cost'}: ${actual} is not ${expected}`);

/** The table of the tests: round numbers, and multipliers that are not the public ones, so that a mix-up shows. */
const TABLE = {
  as_of: '2026-12-01',
  cache_write_multiplier: { ttl_5m: 1.5, ttl_1h: 3 },
  models: {
    'model-big': { input: 3, output: 15, cache_read: 0.3 },
    'model-small': { input: 1, output: 5, cache_read: 0.1 },
    'model-dated-*': { input: 2, output: 10, cache_read: 0.2 },
    'model-dated-v2-*': { input: 4, output: 20, cache_read: 0.4 },
    'model-dated-special': { input: 7, output: 70, cache_read: 0.7 },
  },
};
const TABLE_TEXT = JSON.stringify(TABLE);
const call = (key, model, { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cacheWrite1h = 0, ts = iso(1) } = {}) => ({
  key, ts, model, input, output, cacheRead, cacheWrite, cacheWrite1h,
});
const prices = () => core.parsePrices(TABLE_TEXT).prices;
const task = (calls, { firstMs = T0, lastMs = T0 + 5000, id = 'sess-1' } = {}) => ({ id, calls, firstMs, lastMs });

// ---------------------------------------------------------------------------------------------
describe('parsePrices', () => {
  it('reads a table and gives no warning for a table that is right', () => {
    const { prices: table, warnings } = core.parsePrices(TABLE_TEXT);
    assert.deepEqual(warnings, []);
    assert.deepEqual(core.resolvePrice(table, 'model-big'), { id: 'model-big', input: 3, output: 15, cacheRead: 0.3 });
  });
  it('throws `prices: ...` for a text that is not JSON, not an object, or without as_of', () => {
    for (const text of ['not json', '[]', '"x"', 'null', JSON.stringify({ ...TABLE, as_of: undefined }), JSON.stringify({ ...TABLE, as_of: 12 })]) {
      assert.throws(() => core.parsePrices(text), /^Error: prices: /, text);
    }
  });
  it('throws for a multiplier that is missing, is not a number or is not above 0', () => {
    for (const multiplier of [undefined, {}, { ttl_5m: 1.25 }, { ttl_1h: 2 }, { ttl_5m: 0, ttl_1h: 2 }, { ttl_5m: 1.25, ttl_1h: -1 }, { ttl_5m: '1.25', ttl_1h: 2 }]) {
      assert.throws(() => core.parsePrices(JSON.stringify({ ...TABLE, cache_write_multiplier: multiplier })), /^Error: prices: /, JSON.stringify(multiplier));
    }
  });
  it('drops a field outside the table with a warning, and keeps the rest of the entry', () => {
    const text = JSON.stringify({ ...TABLE, models: { 'model-x': { input: 3, output: 15, cache_read: 0.3, speed: 9 } } });
    const { prices: table, warnings } = core.parsePrices(text);
    assert.deepEqual(warnings, ['warning: prices: model model-x: unknown field "speed" ignored']);
    assert.deepEqual(core.resolvePrice(table, 'model-x'), { id: 'model-x', input: 3, output: 15, cacheRead: 0.3 });
  });
  it('drops a price that is not a number >= 0 with a warning, and an entry that is not an object', () => {
    const text = JSON.stringify({ ...TABLE, models: { 'model-x': { input: '3', output: -1, cache_read: 0.3 }, 'model-y': 'cheap', 'model-z': { input: 1, output: 2, cache_read: 3 } } });
    const { prices: table, warnings } = core.parsePrices(text);
    assert.deepEqual(warnings, [
      'warning: prices: model model-x: input must be a number >= 0, ignored',
      'warning: prices: model model-x: output must be a number >= 0, ignored',
      'warning: prices: model model-y: not an object, ignored',
    ]);
    assert.deepEqual(core.resolvePrice(table, 'model-x'), { id: 'model-x', cacheRead: 0.3 });
    assert.equal(core.resolvePrice(table, 'model-y'), null);
  });
});

describe('parsePrices: the table as a whole', () => {
  it('warns of a field of the table that is outside its vocabulary, and still reads the rest; `note` is not one', () => {
    const { prices: table, warnings } = core.parsePrices(JSON.stringify({ ...TABLE, note: 'a text', speed: 1, 'odd\nkey': 2 }));
    assert.deepEqual(warnings, ['warning: prices: unknown field "speed" ignored', 'warning: prices: unknown field "odd?key" ignored']);
    assert.equal(core.resolvePrice(table, 'model-big')['input'], 3);
  });
  it('drops a price that is not finite: a number too large to be one is read as infinite by JSON', () => {
    const text = JSON.stringify({ ...TABLE, models: { 'model-x': { input: 'INF', output: 15, cache_read: 0.3 } } }).replace('"INF"', '1e999');
    assert.equal(JSON.parse(text)['models']['model-x']['input'], Infinity, 'the fixture is what it says');
    const { prices: table, warnings } = core.parsePrices(text);
    assert.deepEqual(warnings, ['warning: prices: model model-x: input must be a number >= 0, ignored']);
    assert.deepEqual(core.resolvePrice(table, 'model-x'), { id: 'model-x', output: 15, cacheRead: 0.3 });
  });
});

describe('resolvePrice', () => {
  it('takes the exact id before a prefix, and the longest prefix before a shorter one', () => {
    assert.equal(core.resolvePrice(prices(), 'model-dated-special')['id'], 'model-dated-special');
    assert.equal(core.resolvePrice(prices(), 'model-dated-20251001')['id'], 'model-dated-*');
    assert.equal(core.resolvePrice(prices(), 'model-dated-v2-20251001')['id'], 'model-dated-v2-*');
    assert.equal(core.resolvePrice(prices(), 'model-dated-v2-20251001')['input'], 4);
  });
  it('is null for a model that is not in the table, an absent model and a name taken from Object.prototype', () => {
    for (const model of ['model-other', 'model', null, undefined, '', 'constructor', 'toString', '__proto__']) {
      assert.equal(core.resolvePrice(prices(), model), null, String(model));
    }
  });
  it('does not take a key that is a star alone for a prefix of every model', () => {
    const text = JSON.stringify({ ...TABLE, models: { ...TABLE.models, '*': { input: 9, output: 9, cache_read: 9 } } });
    const { prices: table } = core.parsePrices(text);
    assert.equal(core.resolvePrice(table, 'model-other'), null);
    assert.equal(core.resolvePrice(table, '*')['input'], 9, 'the exact id is still the exact id');
    assert.equal(core.resolvePrice(table, 'model-dated-1')['id'], 'model-dated-*', 'the other prefixes are still prefixes');
  });
  it('does not take a key that does not end with a star for a prefix', () => {
    assert.equal(core.resolvePrice(prices(), 'model-big-20251001'), null);
    assert.equal(core.resolvePrice(prices(), 'model-bi'), null);
  });
});

// ---------------------------------------------------------------------------------------------
describe('taskCost: the arithmetic', () => {
  const BIG = { input: 100_000, output: 20_000, cacheRead: 200_000, cacheWrite: 50_000, cacheWrite1h: 10_000 };
  const SMALL = { input: 1_000_000, output: 100_000, cacheRead: 500_000, cacheWrite: 200_000, cacheWrite1h: 0 };

  it('prices every kind of token at its own price: input, 5-minute write, 1-hour write, cache read, output', () => {
    // 100000*3 + 40000*3*1.5 + 10000*3*3 + 200000*0.3 + 20000*15 = 300000 + 180000 + 90000 + 60000 + 300000 = 930000 -> $0.93
    const { report, warnings } = core.taskCost(task([call('a', 'model-big', BIG)]), prices());
    assert.deepEqual(warnings, []);
    near(report['costUsd'], 0.93);
    near(report['models']['model-big']['costUsd'], 0.93);
    assert.equal(report['lowerBound'], false);
  });
  it('sums the calls of one model and of several models, and counts them', () => {
    const { report } = core.taskCost(task([call('a', 'model-big', BIG), call('b', 'model-big', { input: 1_000_000 }), call('c', 'model-small', SMALL)]), prices());
    // small: 1000000*1 + 200000*1*1.5 + 500000*0.1 + 100000*5 = 1000000 + 300000 + 50000 + 500000 = 1850000 -> $1.85
    near(report['models']['model-small']['costUsd'], 1.85);
    near(report['models']['model-big']['costUsd'], 0.93 + 3);
    near(report['costUsd'], 0.93 + 3 + 1.85);
    assert.equal(report['calls'], 3);
    assert.equal(report['models']['model-big']['calls'], 2);
    assert.equal(report['models']['model-small']['calls'], 1);
    assert.deepEqual(report['tokens'], { input: 2_100_000, output: 120_000, cacheRead: 700_000, cacheWrite: 250_000 });
    assert.deepEqual(report['models']['model-big'], {
      calls: 2, input: 1_100_000, output: 20_000, cacheRead: 200_000, cacheWrite: 50_000, costUsd: report['models']['model-big']['costUsd'],
    });
  });
  it('resolves a dated model id through its prefix', () => {
    const { report, warnings } = core.taskCost(task([call('a', 'model-dated-20251001', { input: 1_000_000 })]), prices());
    assert.deepEqual(warnings, []);
    near(report['costUsd'], 2);
    assert.deepEqual(Object.keys(report['models']), ['model-dated-20251001']);
  });
  it('gives the time, the duration and the date of the table', () => {
    const { report } = core.taskCost(task([call('a', 'model-big', { input: 1 })], { firstMs: T0 + 2000, lastMs: T0 + 8500, id: 'abc-1' }), prices());
    assert.equal(report['id'], 'abc-1');
    assert.equal(report['startedAt'], iso(2));
    assert.equal(report['endedAt'], iso(8.5));
    assert.equal(report['durationMs'], 6500);
    assert.equal(report['pricesAsOf'], '2026-12-01');
  });
  it('lists the models sorted by id, whatever the order of the calls', () => {
    const { report } = core.taskCost(task([call('a', 'model-small', { input: 1 }), call('b', 'model-big', { input: 1 })]), prices());
    assert.deepEqual(Object.keys(report['models']), ['model-big', 'model-small']);
  });
  it('is a task of no call: zero everything, no model, and a cost that is not a lower bound', () => {
    const { report, warnings } = core.taskCost(task([], { firstMs: T0, lastMs: T0 }), prices());
    assert.deepEqual(warnings, []);
    assert.deepEqual(report['tokens'], { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(report['models'], {});
    assert.equal(report['calls'], 0);
    assert.equal(report['costUsd'], 0);
    assert.equal(report['lowerBound'], false);
    assert.equal(report['durationMs'], 0);
  });
});

describe('taskCost: a model without a price makes the cost a lower bound', () => {
  it('counts the cost of the known models, marks the total a lower bound and warns once per model', () => {
    const { report, warnings } = core.taskCost(task([
      call('a', 'model-big', { input: 1_000_000 }),
      call('b', 'model-mystery', { input: 5_000_000, output: 1_000 }),
      call('c', 'model-mystery', { input: 1 }),
    ]), prices());
    assert.deepEqual(warnings, ['warning: no price for model model-mystery: the cost is a lower bound']);
    near(report['costUsd'], 3);
    assert.equal(report['lowerBound'], true);
    assert.equal(report['models']['model-mystery']['costUsd'], null);
    assert.equal(report['models']['model-mystery']['calls'], 2);
    assert.equal(report['models']['model-big']['costUsd'] > 0, true);
    assert.equal(report['tokens']['input'], 6_000_001, 'the tokens of an unpriced model are counted');
  });
  it('gives a lower bound of 0 when no model is priced, and warns for each model', () => {
    const { report, warnings } = core.taskCost(task([call('a', 'model-x', { input: 10 }), call('b', 'model-y', { input: 10 })]), prices());
    assert.deepEqual(warnings, [
      'warning: no price for model model-x: the cost is a lower bound',
      'warning: no price for model model-y: the cost is a lower bound',
    ]);
    assert.equal(report['costUsd'], 0);
    assert.equal(report['lowerBound'], true);
  });
  it('marks a lower bound when a priced model lacks the price of a kind of token that its calls used', () => {
    const text = JSON.stringify({ ...TABLE, models: { 'model-half': { input: 2, output: 10 } } });
    const half = core.parsePrices(text).prices;
    const used = core.taskCost(task([call('a', 'model-half', { input: 1_000_000, cacheRead: 4_000_000 })]), half);
    assert.deepEqual(used.warnings, ['warning: model model-half has no cache_read price: the cost is a lower bound']);
    near(used.report['costUsd'], 2, 'the rest of the cost is still counted');
    assert.equal(used.report['lowerBound'], true);
    const unused = core.taskCost(task([call('a', 'model-half', { input: 1_000_000 })]), half);
    assert.deepEqual(unused.warnings, []);
    assert.equal(unused.report['lowerBound'], false);
  });
});

describe('taskCost: a lower bound for each kind of token that has no price', () => {
  const only = (entry) => core.parsePrices(JSON.stringify({ ...TABLE, models: { 'model-half': entry } })).prices;
  it('says the input price is missing for the tokens written to the cache, which are priced from it, even with no plain input token', () => {
    const half = only({ output: 10, cache_read: 0.1 });
    const written = core.taskCost(task([call('a', 'model-half', { cacheWrite: 1_000_000 })]), half);
    assert.deepEqual(written.warnings, ['warning: model model-half has no input price: the cost is a lower bound']);
    assert.equal(written['report']['lowerBound'], true);
    const plain = core.taskCost(task([call('a', 'model-half', { input: 5 })]), half);
    assert.deepEqual(plain.warnings, ['warning: model model-half has no input price: the cost is a lower bound']);
    const none = core.taskCost(task([call('a', 'model-half', { output: 1_000_000 })]), half);
    assert.deepEqual(none.warnings, []);
    assert.equal(none['report']['lowerBound'], false);
  });
  it('says the output price is missing when the calls wrote output tokens, and counts the rest', () => {
    const half = only({ input: 2, cache_read: 0.1 });
    const used = core.taskCost(task([call('a', 'model-half', { input: 1_000_000, output: 3_000_000 })]), half);
    assert.deepEqual(used.warnings, ['warning: model model-half has no output price: the cost is a lower bound']);
    near(used['report']['costUsd'], 2, 'the rest of the cost is still counted');
    assert.equal(used['report']['lowerBound'], true);
    const unused = core.taskCost(task([call('a', 'model-half', { input: 1_000_000 })]), half);
    assert.deepEqual(unused.warnings, []);
    assert.equal(unused['report']['lowerBound'], false);
  });
});

describe('renderReport', () => {
  const build = (calls) => core.taskCost(task(calls, { firstMs: T0, lastMs: T0 + 5000, id: 'sess-1' }), prices()).report;
  it('prints the report in six fixed lines', () => {
    const report = build([
      call('a', 'model-big', { input: 100_000, output: 20_000, cacheRead: 200_000, cacheWrite: 50_000, cacheWrite1h: 10_000 }),
      call('b', 'model-small', { input: 1_000_000, output: 100_000, cacheRead: 500_000, cacheWrite: 200_000 }),
    ]);
    assert.equal(core.renderReport(report), [
      'Task cost for sess-1',
      '  duration: 5 s',
      '  calls:    2',
      '  models:   model-big, model-small',
      '  tokens:   input 1100000, output 120000, cache read 700000, cache written 250000',
      '  cost:     $2.7800 (API-equivalent price, prices as of 2026-12-01)',
    ].join('\n'));
  });
  it('shows a control character of a model id or of the task id as a question mark: a report cannot move the cursor of a terminal', () => {
    const report = build([call('a', 'model-big', { input: 1 }), call('b', 'model-\u001b[31mevil\nmodel', { input: 1 })]);
    const lines = core.renderReport(Object.assign({}, report, { id: 'sess-\u001b[2J-1\n' })).split('\n');
    assert.equal(lines.length, 6, 'no line was added');
    assert.equal(lines[0], 'Task cost for sess-?[2J-1?');
    assert.equal(lines[3], '  models:   model-?[31mevil?model, model-big');
  });
  it('says it when the cost is a lower bound', () => {
    const report = build([call('a', 'model-big', { input: 1_000_000 }), call('b', 'model-mystery', { input: 1 })]);
    assert.equal(core.renderReport(report).split('\n')[5], '  cost:     $3.0000 (lower bound: no price for model-mystery, API-equivalent price, prices as of 2026-12-01)');
  });
  it('keeps the plain lower bound when every model has a price but one of them lacks a kind of token', () => {
    const half = core.parsePrices(JSON.stringify({ ...TABLE, models: { 'model-half': { input: 2, output: 10 } } })).prices;
    const { report } = core.taskCost(task([call('a', 'model-half', { input: 1_000_000, cacheRead: 1 })]), half);
    assert.equal(core.renderReport(report).split('\n')[5], '  cost:     $2.0000 (lower bound, API-equivalent price, prices as of 2026-12-01)');
  });
  it('shows a dash for a task without a call, and the seconds with at most three decimals', () => {
    const none = core.renderReport(core.taskCost(task([], { firstMs: T0, lastMs: T0 + 1234 }), prices()).report).split('\n');
    assert.equal(none[1], '  duration: 1.234 s');
    assert.equal(none[3], '  models:   -');
    assert.equal(none[5], '  cost:     $0.0000 (API-equivalent price, prices as of 2026-12-01)');
    const half = core.renderReport(core.taskCost(task([], { firstMs: T0, lastMs: T0 + 2500 }), prices()).report).split('\n');
    assert.equal(half[1], '  duration: 2.5 s');
  });
});

// ---------------------------------------------------------------------------------------------
// The command line, spawned. Nothing real is read: the home folder is a throw-away folder.

let tmp;
let home;
let caseCount = 0;
before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'magcc-task-cost-')));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

function newHome() {
  caseCount += 1;
  home = join(tmp, `home-${caseCount}`);
  mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
  return home;
}
const toText = (lines) => lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
function put(relative, lines, folder = '-work-a') {
  const file = join(home, '.claude', 'projects', folder, relative);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, toText(lines));
  return file;
}
function assistant(id, seconds, model, tokens = {}, extra = {}) {
  const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, oneHour = 0 } = tokens;
  return {
    type: 'assistant', timestamp: iso(seconds), requestId: `req_${id}`, uuid: `uuid-${id}`, ...extra,
    message: {
      id, model, content: [],
      usage: {
        input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
        cache_creation: { ephemeral_5m_input_tokens: cacheWrite - oneHour, ephemeral_1h_input_tokens: oneHour },
      },
    },
  };
}
const user = (seconds) => ({ type: 'user', timestamp: iso(seconds), uuid: `uuid-user-${seconds}`, message: { role: 'user', content: 'a question' } });

function run(args, { env = {} } = {}) {
  const full = { ...process.env };
  for (const key of Object.keys(full)) if ((key.startsWith('MAGCC_') && !key.startsWith('MAGCC_JUDGE_')) || key.startsWith('XDG_')) delete full[key];
  Object.assign(full, { HOME: home, USERPROFILE: home, ...env });
  for (const [key, value] of Object.entries(full)) if (value === undefined) delete full[key];
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: full, cwd: tmp, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr, error: r.error };
}
const SID = '0f0f0f0f-0000-4000-8000-0000000000c3';
const tablePath = () => {
  const file = join(tmp, `prices-${caseCount}.json`);
  writeFileSync(file, TABLE_TEXT);
  return file;
};
const warningLines = (text) => text.split('\n').filter((line) => line.startsWith('warning: '));

/** A session with a main transcript and a sub-agent: the costs of the arithmetic block above ($0.93 and $1.85). */
function twoModelSession() {
  newHome();
  put(`${SID}.jsonl`, [
    user(0),
    assistant('m1', 3, 'model-big', { input: 100_000, output: 20_000, cacheRead: 200_000, cacheWrite: 50_000, oneHour: 10_000 }),
  ]);
  put(`${SID}/subagents/agent-a1.jsonl`, [
    assistant('s1', 5, 'model-small', { input: 1_000_000, output: 100_000, cacheRead: 500_000, cacheWrite: 200_000 }, { isSidechain: true }),
    assistant('m1', 4, 'model-big', { input: 5 }, { isSidechain: true }),
  ]);
}

describe('the command line: the report', () => {
  it('prints the text of the report for the main transcript and its sub-agents (a message found twice is counted once)', () => {
    twoModelSession();
    const r = run([SID, '--prices', tablePath()]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.out, [
      `Task cost for ${SID}`,
      '  duration: 5 s',
      '  calls:    2',
      '  models:   model-big, model-small',
      '  tokens:   input 1100000, output 120000, cache read 700000, cache written 250000',
      '  cost:     $2.7800 (API-equivalent price, prices as of 2026-12-01)',
      '',
    ].join('\n'));
  });
  it('prints the report as JSON with --json: two-space indent, one final line break', () => {
    twoModelSession();
    const r = run([SID, '--json', '--prices', tablePath()]);
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.endsWith('}\n'));
    assert.ok(r.out.startsWith('{\n  "id": '), 'two-space indent');
    const report = JSON.parse(r.out);
    near(report['models']['model-big']['costUsd'], 0.93);
    near(report['models']['model-small']['costUsd'], 1.85);
    near(report['costUsd'], 2.78);
    assert.deepEqual({ ...report, costUsd: 0, models: Object.fromEntries(Object.entries(report['models']).map(([id, m]) => [id, { ...m, costUsd: 0 }])) }, {
      id: SID, startedAt: iso(0), endedAt: iso(5), durationMs: 5000, calls: 2,
      tokens: { input: 1_100_000, output: 120_000, cacheRead: 700_000, cacheWrite: 250_000 },
      models: {
        'model-big': { calls: 1, input: 100_000, output: 20_000, cacheRead: 200_000, cacheWrite: 50_000, costUsd: 0 },
        'model-small': { calls: 1, input: 1_000_000, output: 100_000, cacheRead: 500_000, cacheWrite: 200_000, costUsd: 0 },
      },
      costUsd: 0, lowerBound: false, pricesAsOf: '2026-12-01',
    });
  });
  it('prices a model that is not in the table as a lower bound, with a warning on stderr and the report on stdout', () => {
    newHome();
    put(`${SID}.jsonl`, [user(0), assistant('m1', 2, 'model-big', { input: 1_000_000 }), assistant('m2', 4, 'model-mystery', { input: 9_000_000 })]);
    const r = run([SID, '--json', '--prices', tablePath()]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(warningLines(r.err), ['warning: no price for model model-mystery: the cost is a lower bound']);
    const report = JSON.parse(r.out);
    assert.equal(report['lowerBound'], true);
    near(report['costUsd'], 3);
    assert.equal(report['models']['model-mystery']['costUsd'], null);
    const text = run([SID, '--prices', tablePath()]);
    assert.match(text.out, /^ {2}cost: {5}\$3\.0000 \(lower bound: no price for model-mystery, API-equivalent price, prices as of 2026-12-01\)$/m);
  });
  it('uses the table of the tool when --prices is not given', () => {
    newHome();
    const anthropicStandard = /^\s*standard\s*=\s*"([^"]+)"/m.exec(readFileSync(POLICY_FILE, 'utf8').split(/^\[/m).find((block) => block.startsWith('tiers.anthropic]')) ?? '')?.[1];
    assert.ok(anthropicStandard, 'the policy file names a standard model');
    put(`${SID}.jsonl`, [user(0), assistant('m1', 2, anthropicStandard, { input: 1_000_000, output: 1_000_000 })]);
    const r = run([SID, '--json']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    const report = JSON.parse(r.out);
    assert.equal(report['pricesAsOf'], JSON.parse(readFileSync(PRICES_FILE, 'utf8'))['as_of']);
    assert.equal(report['lowerBound'], false);
    assert.ok(report['costUsd'] > 0);
  });
  it('is not a lower bound for a model whose dated id is covered by a prefix of the table', () => {
    newHome();
    put(`${SID}.jsonl`, [user(0), assistant('m1', 2, 'model-dated-20251001', { input: 1_000_000 })]);
    const r = run([SID, '--json', '--prices', tablePath()]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    near(JSON.parse(r.out)['costUsd'], 2);
  });
  it('writes nothing under the home folder', () => {
    twoModelSession();
    const before = readFileSync(join(home, '.claude', 'projects', '-work-a', `${SID}.jsonl`), 'utf8');
    run([SID, '--prices', tablePath()]);
    assert.equal(readFileSync(join(home, '.claude', 'projects', '-work-a', `${SID}.jsonl`), 'utf8'), before);
  });
});

describe('the command line: what fails', () => {
  const USAGE = /^usage: node scripts\/task-cost\.mjs <session-id> \[--json\] \[--prices <file>\]$/m;

  it('is a usage error (exit 2, nothing on stdout) without an id, with two ids, with an id that is not [\\w-]+, with an unknown option', () => {
    newHome();
    const cases = [[], [SID, 'second'], ['../x'], ['a/b'], ['a b'], [SID, '--bogus'], [SID, '--prices']];
    for (const args of cases) {
      const r = run(args);
      assert.equal(r.code, 2, JSON.stringify(args));
      assert.equal(r.out, '', JSON.stringify(args));
      assert.match(r.err, USAGE, JSON.stringify(args));
    }
  });
  it('exits 1 with a fixed message for a session that has no transcript, whatever the output option', () => {
    newHome();
    for (const args of [[SID], [SID, '--json']]) {
      const r = run([...args, '--prices', tablePath()]);
      assert.equal(r.code, 1);
      assert.equal(r.out, '');
      assert.equal(r.err, `task-cost: no readable transcript for session ${SID}\n`);
    }
  });
  it('exits 1 for a transcript that holds no timestamped message', () => {
    newHome();
    put(`${SID}.jsonl`, [{ type: 'user', message: { content: 'no time' } }]);
    const r = run([SID, '--prices', tablePath()]);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err, `task-cost: no readable transcript for session ${SID}\n`);
  });
  it('exits 1, with a warning, for a session id that sits in two folders', () => {
    newHome();
    put(`${SID}.jsonl`, [user(0), assistant('m1', 1, 'model-big', { input: 1 })], '-work-a');
    put(`${SID}.jsonl`, [user(0), assistant('m1', 1, 'model-big', { input: 1 })], '-work-b');
    const r = run([SID, '--prices', tablePath()]);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(warningLines(r.err).length, 1);
    assert.ok(r.err.endsWith(`task-cost: no readable transcript for session ${SID}\n`));
  });
  it('exits 1 with `task-cost: prices: ...` for a table that is missing, is not JSON or has no date', () => {
    twoModelSession();
    const bad = join(tmp, `bad-prices-${caseCount}.json`);
    const cases = [join(tmp, 'there-is-no-such-file.json')];
    writeFileSync(bad, 'not json');
    cases.push(bad);
    const noDate = join(tmp, `no-date-${caseCount}.json`);
    writeFileSync(noDate, JSON.stringify({ ...TABLE, as_of: undefined }));
    cases.push(noDate);
    for (const file of cases) {
      const r = run([SID, '--prices', file]);
      assert.equal(r.code, 1, file);
      assert.equal(r.out, '', file);
      assert.match(r.err, /^task-cost: prices: /m, file);
    }
  });
  it('drops a field of the table that is outside the vocabulary with a warning, and still prices the task', () => {
    twoModelSession();
    const file = join(tmp, `speed-prices-${caseCount}.json`);
    writeFileSync(file, JSON.stringify({ ...TABLE, models: { ...TABLE.models, 'model-big': { ...TABLE.models['model-big'], speed: 9 } } }));
    const r = run([SID, '--json', '--prices', file]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(warningLines(r.err), ['warning: prices: model model-big: unknown field "speed" ignored']);
    near(JSON.parse(r.out)['costUsd'], 2.78);
  });
});

// ---------------------------------------------------------------------------------------------
describe('the table of prices of the tool', () => {
  const text = readFileSync(PRICES_FILE, 'utf8');

  /** The model ids of the tiers of the anthropic provider of the policy file: the models of a Claude Code session. */
  const tierModels = () => {
    const block = readFileSync(POLICY_FILE, 'utf8').split(/^\[/m).find((part) => part.startsWith('tiers.anthropic]')) ?? '';
    return [...block.matchAll(/^\s*[a-z]+\s*=\s*"([^"]+)"/gm)].map((found) => found[1]);
  };

  it('is a table that the core accepts, with no warning, dated and with multipliers of the cache writes', () => {
    const { warnings } = core.parsePrices(text);
    assert.deepEqual(warnings, []);
    const table = JSON.parse(text);
    assert.match(table['as_of'], /^\d{4}-\d{2}-\d{2}$/);
    const { ttl_5m: fiveMinutes, ttl_1h: oneHour } = table['cache_write_multiplier'];
    assert.ok(fiveMinutes >= 1, 'a write costs at least the input price');
    assert.ok(oneHour > fiveMinutes, 'the one-hour write costs more than the five-minute write');
  });
  it('has an entry, with the three prices, for the model of every tier of the policy file', () => {
    const models = tierModels();
    assert.ok(models.length >= 3, `the policy file names ${models.length} anthropic models`);
    const { prices: table } = core.parsePrices(text);
    for (const model of models) {
      const entry = core.resolvePrice(table, model);
      assert.ok(entry, `no price for ${model}`);
      for (const field of ['input', 'output', 'cacheRead']) {
        assert.ok(Number.isFinite(entry[field]) && entry[field] > 0, `${model}: ${field} is ${entry[field]}`);
      }
    }
  });
  // Read on the public price page of the provider on 2026-12-22, dollars per million tokens.
  it('prices a session that runs on a 5.6 model or on a Fable model', () => {
    const { prices: table } = core.parsePrices(text);
    const expected = {
      'claude-fable-5-2': [8, 40, 0.2], 'claude-fable-5-1': [10, 50, 0.25], 'claude-fable-5': [10, 50, 1],
      'claude-opus-5-6': [4, 20, 0.2], 'claude-sonnet-5-6': [2, 10, 0.1],
    };
    for (const [model, [input, output, cacheRead]] of Object.entries(expected)) {
      const entry = core.resolvePrice(table, model);
      assert.ok(entry, `no price for ${model}`);
      assert.deepEqual([entry.input, entry.output, entry.cacheRead], [input, output, cacheRead], model);
    }
  });
  it('orders the prices of every model: cache read below input below output', () => {
    const { prices: table } = core.parsePrices(text);
    for (const id of Object.keys(JSON.parse(text)['models'])) {
      const entry = core.resolvePrice(table, id);
      assert.ok(entry['cacheRead'] < entry['input'] && entry['input'] < entry['output'], id);
    }
  });
});
