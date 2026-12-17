// Tests of the configuration of the manager: parseConfig and resolveScope of scripts/lib/manager-core.mjs.
//
// The configuration is the file `.orchestrator/manager.json`:
//   { "schemaVersion": 1,
//     "scope": { "include": [ { "id"?, "path", "remote"?, "forge"? } ], "exclude": [ "<id or path>" ] },
//     "protect": { "paths": [...] }, "thresholds": { ... }, "detectors": { "disable": [ "<kind>" ] } }
//
// Contract fixed here (the laws are written in this file, never read back from the code under test):
//   parseConfig(text, { base, home })  ->  { ok: true, config, warnings } | { ok: false, error }
//   resolveScope(config, { exists })   ->  { included: [ { id, path, remote, forge } ], excludedCount, warnings }
//   - `schemaVersion` absent or not the number 1: the file is REFUSED.
//   - a key the `scope` block does not know: the file is REFUSED (a typo on `exclude` must never open the scope).
//   - an unknown key anywhere else: ignored with ONE warning that names the key, never its value.
//   - a refusal never repeats a value read from the file.
//   - `path` is absolute, `~/...` (against `home`) or relative to `base`, the folder that holds `.orchestrator/`.
//   - `id` is [a-z0-9][a-z0-9._-]*, the base name of the path by default; an invalid entry is dropped with a warning
//     that carries its rank, never its value; a duplicate id is dropped (the second one) with a warning.
//   - `exclude` (an id or a path) is HARD: it wins over `include`, an excluded entry is never probed on disk, and its
//     id and path appear in no warning. A path excludes itself and what is under it (`/` boundary, a sibling that
//     only shares a prefix is not excluded).
//   - an included entry that is absent from the disk is not read, and the warning names it (its id is the user's own).
//   - nothing is discovered: only what `include` lists is ever in the scope.
// Warnings are lines `warning: manager: ...`.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { coreFn } from './fixtures/manager/builders.mjs';

const BASE = '/srv/work/app';
const HOME = '/srv/u1';

async function parse(config, options = { base: BASE, home: HOME }) {
  const parseConfig = await coreFn('parseConfig');
  return parseConfig(typeof config === 'string' ? config : JSON.stringify(config), options);
}

/** Parse then resolve; `warnings` is the union of both steps. `probed` lists the paths asked to `exists`. */
async function resolve(config, { present = () => true, options } = {}) {
  const parsed = await parse(config, options);
  assert.equal(parsed.ok, true, `the configuration should be accepted: ${JSON.stringify(parsed)}`);
  const resolveScope = await coreFn('resolveScope');
  const probed = [];
  const scope = resolveScope(parsed.config, { exists: (path) => { probed.push(path); return present(path); } });
  return { parsed, scope, probed, warnings: [...parsed.warnings, ...scope.warnings] };
}

const ids = (scope) => scope.included.map((entry) => entry.id).sort();

describe('manager configuration: the versioned schema', () => {
  it('refuses a configuration without schemaVersion', async () => {
    const result = await parse({ scope: { include: [] } });
    assert.equal(result.ok, false);
    assert.equal(typeof result.error, 'string');
    assert.notEqual(result.error, '');
  });

  it('refuses any schemaVersion other than the number 1', async () => {
    for (const schemaVersion of [0, 2, '1', null, true, [1]]) {
      const result = await parse({ schemaVersion, scope: { include: [] } });
      assert.equal(result.ok, false, `schemaVersion ${JSON.stringify(schemaVersion)} must be refused`);
    }
  });

  it('refuses a text that is not a JSON object, and the error never repeats the text', async () => {
    for (const text of ['', '[]', 'null', '"text"', '42']) {
      assert.equal((await parse(text)).ok, false, `${JSON.stringify(text)} must be refused`);
    }
    const broken = await parse('{ "schemaVersion": 1, "scope": { "include": [ zz-marker-7731');
    assert.equal(broken.ok, false);
    assert.ok(!String(broken.error).includes('zz-marker-7731'), 'the error repeats a value read from the file');
  });

  it('refuses an unknown key inside scope and never repeats a value of the file', async () => {
    const result = await parse({ schemaVersion: 1, scope: { include: [], exlcude: ['zz-hidden-repo'] } });
    assert.equal(result.ok, false);
    assert.ok(!String(result.error).includes('zz-hidden-repo'), 'the error repeats a value read from the file');
    assert.equal((await parse({ schemaVersion: 1, scope: ['include'] })).ok, false, 'a scope that is not an object is refused');
  });

  it('ignores an unknown top-level key with one warning that names the key and not its value', async () => {
    const result = await parse({ schemaVersion: 1, scope: { include: [] }, flavour: 'zz-secret-value' });
    assert.equal(result.ok, true);
    assert.equal(result.warnings.length, 1);
    assert.ok(result.warnings[0].startsWith('warning: manager: '), result.warnings[0]);
    assert.ok(result.warnings[0].includes('flavour'));
    assert.ok(!result.warnings[0].includes('zz-secret-value'));
  });

  it('accepts a clean configuration without any warning', async () => {
    const result = await parse({ schemaVersion: 1, scope: { include: [{ id: 'alpha', path: '/srv/git/alpha' }], exclude: [] }, detectors: { disable: ['session-stale'] } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.warnings, []);
  });

  it('warns about a detector that is not in the table and still accepts the file', async () => {
    const result = await parse({ schemaVersion: 1, scope: { include: [] }, detectors: { disable: ['session-stale', 'no-such-kind'] } });
    assert.equal(result.ok, true);
    assert.equal(result.warnings.length, 1);
  });
});

describe('manager configuration: what the scope is made of', () => {
  it('reads absolute, ~ and relative paths, the default id, the explicit forge and the one deduced from the remote', async () => {
    const { scope, warnings } = await resolve({
      schemaVersion: 1,
      scope: {
        include: [
          { id: 'app', path: '~/src/app' },
          { id: 'api', path: '../api', forge: 'none' },
          { path: '/srv/git/tools', remote: 'https://example.com/acme/tools.git' },
        ],
      },
    });
    assert.deepEqual(warnings, []);
    const byId = Object.fromEntries(scope.included.map((entry) => [entry.id, entry]));
    assert.deepEqual(Object.keys(byId).sort(), ['api', 'app', 'tools']);
    assert.equal(byId['app'].path, '/srv/u1/src/app');
    assert.equal(byId['api'].path, '/srv/work/api');
    assert.equal(byId['api'].forge, 'none');
    assert.equal(byId['tools'].path, '/srv/git/tools');
    assert.equal(byId['tools'].remote, 'https://example.com/acme/tools.git');
    assert.equal(byId['tools'].forge, 'glab', 'a host that is not the public GitHub host is the GitLab-style forge');
  });

  it('drops an invalid include entry with a warning that holds no value of the file', async () => {
    const { scope, warnings } = await resolve({
      schemaVersion: 1,
      scope: {
        include: [
          { id: 'ok1', path: '/srv/git/ok1' },
          { id: 'Bad ID', path: '/srv/git/leaky-path-value' },
          { id: 'ok3', path: 42 },
          'a string entry',
          { id: 'nopath' },
        ],
      },
    });
    assert.deepEqual(ids(scope), ['ok1']);
    assert.ok(warnings.length >= 1, 'a dropped entry is counted by a warning');
    const text = JSON.stringify(warnings);
    for (const leaked of ['leaky-path-value', 'Bad ID', 'a string entry', 'nopath']) assert.ok(!text.includes(leaked), `a warning repeats ${leaked}`);
  });

  it('drops the second entry of a duplicate id, with a warning', async () => {
    const { scope, warnings } = await resolve({ schemaVersion: 1, scope: { include: [{ id: 'dup', path: '/srv/git/one' }, { id: 'dup', path: '/srv/git/two' }] } });
    assert.deepEqual(scope.included.map((entry) => entry.path), ['/srv/git/one']);
    assert.ok(warnings.length >= 1);
  });

  it('does not read an included entry that is absent from the disk and names it in a warning', async () => {
    const { scope, warnings } = await resolve(
      { schemaVersion: 1, scope: { include: [{ id: 'here', path: '/srv/git/here' }, { id: 'ghost', path: '/srv/git/ghost' }] } },
      { present: (path) => path !== '/srv/git/ghost' },
    );
    assert.deepEqual(ids(scope), ['here']);
    assert.ok(warnings.join('\n').includes('ghost'));
  });

  it('discovers nothing: an empty include lists nothing and probes nothing', async () => {
    const { scope, probed } = await resolve({ schemaVersion: 1, scope: { include: [] } });
    assert.deepEqual(scope.included, []);
    assert.deepEqual(probed, []);
  });
});

describe('manager configuration: the hard exclusion', () => {
  const config = {
    schemaVersion: 1,
    scope: {
      include: [
        { id: 'keep', path: '/srv/git/keep' },
        { id: 'zz-hidden-repo', path: '/srv/git/zz-hidden-repo' },
        { id: 'zz-under-repo', path: '/srv/git/clients/zz-under-repo' },
        { id: 'zz-equal-repo', path: '/srv/git/zz-equal-repo' },
        { id: 'sibling', path: '/srv/git/clients-extra/sibling' },
        { id: 'tilde', path: '/srv/u1/src/clients/tilde' },
      ],
      exclude: ['zz-hidden-repo', '/srv/git/clients', '/srv/git/zz-equal-repo', '~/src/clients'],
    },
  };

  it('wins over include, by id and by path, and keeps a sibling that only shares a prefix', async () => {
    const { scope } = await resolve(config);
    assert.deepEqual(ids(scope), ['keep', 'sibling']);
    assert.ok(Number.isInteger(scope.excludedCount) && scope.excludedCount >= 1, 'the excluded entries are counted');
  });

  it('never probes an excluded entry on the disk and never names it in a warning', async () => {
    const { warnings, probed } = await resolve(config);
    for (const path of ['/srv/git/zz-hidden-repo', '/srv/git/clients/zz-under-repo', '/srv/git/zz-equal-repo', '/srv/u1/src/clients/tilde']) {
      assert.ok(!probed.includes(path), `${path} was probed although it is excluded`);
    }
    const text = JSON.stringify(warnings);
    for (const hidden of ['zz-hidden-repo', 'zz-under-repo', 'zz-equal-repo', 'tilde']) assert.ok(!text.includes(hidden), `a warning names ${hidden}`);
  });

  it('counts nothing as excluded when nothing is excluded', async () => {
    const { scope } = await resolve({ schemaVersion: 1, scope: { include: [{ id: 'keep', path: '/srv/git/keep' }] } });
    assert.equal(scope.excludedCount, 0);
  });
});
