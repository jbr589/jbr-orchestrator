import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, scripts } from './fixtures/forge-watch/r3.mjs';

test('unit --print emits a user service with the resolved Node, script and forge PATH', (t) => {
  const f = fixture(t);
  const result = f.run(['unit', '--print']);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^\[Unit\]$/m);
  assert.match(result.out, /^\[Service\]$/m);
  const exec = result.out.split('\n').find((line) => line.startsWith('ExecStart='));
  assert.ok(exec?.includes(process.execPath), result.out);
  assert.ok(exec.includes(join(scripts, 'forge-watch.mjs')), result.out);
  assert.match(exec, /\sserve(?:\s|$)/);
  const path = result.out.split('\n').find((line) => /^Environment="?PATH=/.test(line));
  assert.ok(path?.split('PATH=')[1].replace(/"$/, '').split(':').includes(f.bin), result.out);
  assert.match(result.out, /^WantedBy=default\.target$/m);
});

test('unit --print does not call systemctl or install anything', (t) => {
  const f = fixture(t);
  for (const program of ['systemctl', 'sudo']) {
    writeFileSync(join(f.bin, program), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(f.root, program))}, 'called');\n`, { mode: 0o755 });
  }
  const tree = () => readdirSync(f.root, { recursive: true }).sort();
  const before = tree();
  const result = f.run(['unit', '--print']);
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(tree(), before);
  assert.deepEqual(f.calls(), []);
});
