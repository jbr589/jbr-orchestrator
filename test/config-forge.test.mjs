import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, head, mr, mrPath, response, targets } from './fixtures/forge-watch/r3.mjs';

const schemas = ['FORGE_CONFIG_SCHEMA', 'REPOSITORY_CONFIG_SCHEMA'];
const v1 = { schemaVersion: 1 };
const encode = (value) => JSON.stringify(value);

async function parse(text, name) {
  const core = await import('../scripts/lib/config-core.mjs');
  assert.equal(typeof core.parseConfig, 'function');
  assert.ok(core[name], `${name} must be exported`);
  return core.parseConfig(text, core[name]);
}

for (const schema of schemas) {
  test(`${schema}: G1/G6/G8 a version-only document has no workstation defaults`, async () => {
    assert.deepEqual(await parse(encode(v1), schema), { ok: true, config: v1 });
  });
  for (const [label, input, reason] of [
    ['broken JSON', '{"schemaVersion":', null],
    ['array root', '[]', 'wrong-type'],
    ['missing version', '{}', 'schema-version'],
    ['future version', '{"schemaVersion":2}', 'schema-version'],
    ['string version', '{"schemaVersion":"1"}', 'schema-version'],
  ]) {
    test(`${schema}: G1 refuses ${label}`, async () => {
      const { ok, error } = await parse(input, schema);
      assert.equal(ok, false);
      assert.ok(error);
      if (reason) assert.ok(JSON.stringify(error).includes(reason), JSON.stringify(error));
    });
  }
}

const [forge, repository] = schemas;
for (const [schema, fields] of [
  [forge, { arming: { hosts: ['forge-2.example.test'] } }],
  [repository, { baseBranch: 'release/stable' }],
]) {
  test(`${schema}: G3 accepts the declared feature fields`, async () => {
    const config = { ...v1, ...fields };
    assert.deepEqual(await parse(encode(config), schema), { ok: true, config });
  });
}

for (const [schema, fields, path, reason] of [
  [forge, { extra: 'sensitive-value' }, /extra/, 'unknown-key'],
  [forge, { arming: { extra: 'sensitive-value' } }, /arming\.extra/, 'unknown-key'],
  [forge, { arming: [] }, /arming/, 'wrong-type'],
  [forge, { arming: { hosts: 'sensitive-value' } }, /arming\.hosts/, 'wrong-type'],
  [forge, { arming: { hosts: [3] } }, /arming\.hosts/, 'wrong-type'],
  [forge, { arming: { hosts: ['https://sensitive-value'] } }, /arming\.hosts/, 'outside-vocabulary'],
  [repository, { forge: 'sensitive-value' }, /forge/, 'unknown-key'],
  [repository, { baseBranch: 3 }, /baseBranch/, 'wrong-type'],
  [repository, { baseBranch: 'sensitive-value..other' }, /baseBranch/, 'outside-vocabulary'],
  // `installCommand` is reserved to R5, which will flip this row when it adds the key: until then the
  // repository schema only knows `baseBranch`, so the key is unknown whatever its value.
  [repository, { installCommand: 'sensitive-value' }, /installCommand/, 'unknown-key'],
]) {
  test(`${schema}: ${reason} at ${path} (${JSON.stringify(fields).replace(/sensitive-value/g, '<value>')})`, async () => {
    const { ok, error } = await parse(encode({ ...v1, ...fields }), schema);
    assert.equal(ok, false);
    assert.match(JSON.stringify(error), path);
    assert.ok(JSON.stringify(error).includes(reason), JSON.stringify(error));
    assert.doesNotMatch(JSON.stringify(error), /sensitive-value/);
  });
}

const approve = ['approve', ...targets(), '--sha', head, '--subscriber', 'ORCH'];

test('G5: --config takes precedence over MAGCC_FORGE_CONFIG and the XDG default', (t) => {
  const f = fixture(t);
  f.config([]);
  const designated = join(f.root, 'designated.json');
  f.config(undefined, designated);
  f.routes({ [mrPath]: [response(mr())] });
  const result = f.run([...approve, '--config', designated], { env: { MAGCC_FORGE_CONFIG: join(f.root, 'missing.json') } });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /approved/);
});

test('G5: MAGCC_FORGE_CONFIG takes precedence over the XDG default', (t) => {
  const f = fixture(t);
  f.config([]);
  const designated = join(f.root, 'designated.json');
  f.config(undefined, designated);
  f.routes({ [mrPath]: [response(mr())] });
  const result = f.run(approve, { env: { MAGCC_FORGE_CONFIG: designated } });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /approved/);
});

for (const [label, reason] of [['designated file missing', 'missing-file'], ['configured file invalid', 'unknown-key']]) {
  test(`G7: ${label} refuses approval before any write`, (t) => {
    const f = fixture(t);
    const designated = join(f.root, 'designated.json');
    if (reason === 'unknown-key') writeFileSync(designated, encode({ ...v1, extra: 'sensitive-value' }));
    f.routes({ [mrPath]: [response(mr())] });
    const result = f.run(approve, { env: { MAGCC_FORGE_CONFIG: designated } });
    assert.match(result.err, new RegExp(`config-refused:.*${reason}`));
    assert.doesNotMatch(result.err, /sensitive-value/);
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
    assert.deepEqual(f.calls(), []);
    assert.deepEqual(f.lines('subscriptions.jsonl'), []);
  });
}

test('G6: an absent XDG default leaves arming disabled', (t) => {
  const f = fixture(t);
  const result = f.run(approve);
  assert.match(result.err, /arming-disabled/);
  assert.equal(result.code, 1);
  assert.deepEqual(f.lines('subscriptions.jsonl'), []);
});
