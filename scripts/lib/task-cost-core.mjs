// task-cost-core.mjs: the pure core of `task-cost`. No disk, no clock, no environment.
//
// The cost of a task is the price of its tokens at the public API price: a figure to compare, not a bill.
//
//   parsePrices(text)                                  -> { prices, warnings }   (throws an Error `prices: ...`)
//   resolvePrice(prices, model)                        -> { id, input?, output?, cacheRead? } | null
//   taskCost({ id, calls, firstMs, lastMs }, prices)   -> { report, warnings }
//   lowerBoundText(models)                             -> 'lower bound', with the models that have no price
//   renderReport(report)                               -> the text of the report, without a final line break
//
// The table of prices is a JSON file (the tool has no dependency, so no reader of another format):
//   { "as_of": "YYYY-MM-DD",
//     "note": "<text>",                                                   (optional)
//     "cache_write_multiplier": { "ttl_5m": <n > 0>, "ttl_1h": <n > 0> },
//     "models": { "<model id>": { "input": <$ per million>, "output": <$>, "cache_read": <$> }, "<prefix>*": { ... } } }
// A key that ends with `*` is a prefix (a dated id of a model): the exact id wins, then the LONGEST prefix.
//
// Cost of one call, in dollars (prices are per million tokens):
//   input * price.input + cacheWrite5m * price.input * ttl_5m + cacheWrite1h * price.input * ttl_1h
//   + cacheRead * price.cache_read + output * price.output          (cacheWrite5m = cacheWrite - cacheWrite1h)
//
// A model that is not in the table, or that lacks the price of a kind of token its calls used, never costs 0 in silence:
// the cost of the rest is counted, the total is marked a lower bound and a warning says which model.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOP_FIELDS = ['as_of', 'note', 'cache_write_multiplier', 'models'];
const PRICE_FIELDS = ['input', 'output', 'cache_read'];
const CONTROL_G = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value) => typeof value === 'string';
const isPrice = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isFactor = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
const shown = (text) => String(text).replace(CONTROL_G, '?');

// ---------------------------------------------------------------------------------------------
// The table of prices

/**
 * Text of the table -> `{ prices, warnings }`. A text that is not JSON, not an object, without a date or without usable
 * multipliers throws `prices: ...`. A model entry that is not an object, a field outside `input | output | cache_read` and
 * a price that is not a number >= 0 are dropped with a `warning: prices: ...` line (a closed vocabulary is never cast).
 */
export function parsePrices(text) {
  let table;
  try {
    table = JSON.parse(text);
  } catch {
    throw new Error('prices: the table is not valid JSON');
  }
  if (!isObj(table)) throw new Error('prices: the table must be a JSON object');
  const warnings = [];
  for (const key of Object.keys(table)) {
    if (!TOP_FIELDS.includes(key)) warnings.push(`warning: prices: unknown field "${shown(key)}" ignored`);
  }
  const asOf = table['as_of'];
  if (!isStr(asOf) || !DATE_RE.test(asOf)) throw new Error('prices: as_of must be a date (YYYY-MM-DD)');
  const multiplier = table['cache_write_multiplier'];
  if (!isObj(multiplier) || !isFactor(multiplier['ttl_5m']) || !isFactor(multiplier['ttl_1h'])) {
    throw new Error('prices: cache_write_multiplier needs ttl_5m and ttl_1h, numbers above 0');
  }
  if (!isObj(table['models'])) throw new Error('prices: models must be an object');
  const exact = new Map();
  const prefixes = [];
  for (const [id, raw] of Object.entries(table['models'])) {
    if (!isObj(raw)) {
      warnings.push(`warning: prices: model ${shown(id)}: not an object, ignored`);
      continue;
    }
    const entry = { id };
    for (const [field, value] of Object.entries(raw)) {
      if (!PRICE_FIELDS.includes(field)) {
        warnings.push(`warning: prices: model ${shown(id)}: unknown field "${shown(field)}" ignored`);
      } else if (!isPrice(value)) {
        warnings.push(`warning: prices: model ${shown(id)}: ${field} must be a number >= 0, ignored`);
      } else {
        entry[field === 'cache_read' ? 'cacheRead' : field] = value;
      }
    }
    exact.set(id, entry);
    if (id.endsWith('*') && id.length > 1) prefixes.push({ prefix: id.slice(0, -1), entry });
  }
  prefixes.sort((a, b) => b.prefix.length - a.prefix.length);
  const prices = { asOf, ttl5m: multiplier['ttl_5m'], ttl1h: multiplier['ttl_1h'], exact, prefixes };
  return { prices, warnings };
}

/** The price entry of a model: the exact id, else the longest prefix; `null` for a model the table does not know. */
export function resolvePrice(prices, model) {
  if (!isObj(prices) || !isStr(model) || model === '') return null;
  const exact = prices['exact'].get(model);
  if (exact !== undefined) return exact;
  for (const { prefix, entry } of prices['prefixes']) {
    if (model.startsWith(prefix)) return entry;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The cost

const UNKNOWN_MODEL = '(unknown)';

function emptyTotals() {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
}

/** Dollars of the tokens of one model (the sums of its calls) at the entry `price`, and the kinds of token left unpriced. */
function priceModel(totals, price, prices) {
  const missing = [];
  const need = (value, tokens, label) => {
    if (value === undefined) {
      if (tokens > 0) missing.push(label);
      return 0;
    }
    return value;
  };
  const input = need(price['input'], totals.input + totals.cacheWrite, 'input');
  const output = need(price['output'], totals.output, 'output');
  const cacheRead = need(price['cacheRead'], totals.cacheRead, 'cache_read');
  const cacheWrite5m = totals.cacheWrite - totals.cacheWrite1h;
  const micro = totals.input * input
    + cacheWrite5m * input * prices['ttl5m']
    + totals.cacheWrite1h * input * prices['ttl1h']
    + totals.cacheRead * cacheRead
    + totals.output * output;
  return { costUsd: micro / 1e6, missing };
}

/**
 * The cost of a task. `task` = `{ id, calls, firstMs, lastMs }` (the calls and the times of the transcript reader),
 * `prices` = the result of `parsePrices`. `report` is the object that `--json` prints.
 */
export function taskCost(task, prices) {
  const { id, calls, firstMs, lastMs } = task;
  const warnings = [];
  const byModel = new Map();
  const total = emptyTotals();
  for (const call of calls) {
    const model = isStr(call['model']) ? call['model'] : UNKNOWN_MODEL;
    if (!byModel.has(model)) byModel.set(model, emptyTotals());
    const totals = byModel.get(model);
    for (const target of [totals, total]) {
      target.calls += 1;
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h']) target[key] += call[key];
    }
  }
  let costUsd = 0;
  let lowerBound = false;
  const models = [];
  for (const model of [...byModel.keys()].sort()) {
    const totals = byModel.get(model);
    const price = model === UNKNOWN_MODEL ? null : resolvePrice(prices, model);
    let modelCost = null;
    if (price === null) {
      warnings.push(`warning: no price for model ${shown(model)}: the cost is a lower bound`);
      lowerBound = true;
    } else {
      const priced = priceModel(totals, price, prices);
      modelCost = priced.costUsd;
      costUsd += modelCost;
      for (const label of priced.missing) {
        warnings.push(`warning: model ${shown(model)} has no ${label} price: the cost is a lower bound`);
        lowerBound = true;
      }
    }
    models.push([model, {
      calls: totals.calls, input: totals.input, output: totals.output, cacheRead: totals.cacheRead, cacheWrite: totals.cacheWrite, costUsd: modelCost,
    }]);
  }
  const known = Number.isFinite(firstMs) && Number.isFinite(lastMs);
  const report = {
    id,
    startedAt: known ? new Date(firstMs).toISOString() : null,
    endedAt: known ? new Date(lastMs).toISOString() : null,
    durationMs: known ? lastMs - firstMs : 0,
    calls: total.calls,
    tokens: { input: total.input, output: total.output, cacheRead: total.cacheRead, cacheWrite: total.cacheWrite },
    models: Object.fromEntries(models),
    costUsd,
    lowerBound,
    pricesAsOf: prices['asOf'],
  };
  return { report, warnings };
}

// ---------------------------------------------------------------------------------------------
// The text

const line = (label, value) => `  ${`${label}:`.padEnd(10)}${value}`;

/** `lower bound`, with the models that have no price at all: their cost is counted as 0, so the figure must name them. */
export function lowerBoundText(models) {
  const unpriced = Object.keys(models).filter((id) => models[id]['costUsd'] === null).sort();
  return unpriced.length > 0 ? `lower bound: no price for ${unpriced.map(shown).join(', ')}` : 'lower bound';
}

/** The report in six fixed lines, without a final line break. */
export function renderReport(report) {
  const seconds = String(Number((report['durationMs'] / 1000).toFixed(3)));
  const ids = Object.keys(report['models']).sort();
  const { tokens } = report;
  const kind = report['lowerBound'] ? `${lowerBoundText(report['models'])}, API-equivalent price` : 'API-equivalent price';
  return [
    `Task cost for ${shown(report['id'])}`,
    line('duration', `${seconds} s`),
    line('calls', String(report['calls'])),
    line('models', ids.length > 0 ? ids.map(shown).join(', ') : '-'),
    line('tokens', `input ${tokens.input}, output ${tokens.output}, cache read ${tokens.cacheRead}, cache written ${tokens.cacheWrite}`),
    line('cost', `$${report['costUsd'].toFixed(4)} (${kind}, prices as of ${report['pricesAsOf']})`),
  ].join('\n');
}
