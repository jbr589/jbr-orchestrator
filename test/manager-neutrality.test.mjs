// Tests of the neutrality of what the manager publishes.
//
// The published sources of the manager are
//   scripts/manager.mjs   scripts/lib/manager-core.mjs   scripts/lib/manager-collect.mjs
//   setup/commands/manager.md   docs/manager.md
// A file that is missing is a failed judge ("absent"), then its content is read:
//   - no marker of the machine or of a private setup: a user name host, an absolute home path, a forge CLI written as
//     a shell command, the shorthand of the home folder of the developer, the manifest file of a private workspace,
//     the name of a private dashboard, the word for the measurement setup;
//   - no property access, written as a word, a dot and a name, whose name is also a top-level domain (data, host,
//     report, id, name, to, open, live, run, now, pid, at) inside a string, a comment or a document: a publication
//     scan reads those as host names. The code itself reads such properties by their key, or uses `params` rather
//     than `data`.
// The markers are written in pieces below so that this file does not hold them.
//
// The last judges guard the repository itself: nothing of the measurement setup is tracked, listed or packaged, and
// the files of these judges are as neutral as what they judge.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES, ROOT } from './fixtures/manager/builders.mjs';

const PUBLISHED = [
  'scripts/manager.mjs',
  'scripts/lib/manager-core.mjs',
  'scripts/lib/manager-collect.mjs',
  'setup/commands/manager.md',
  'docs/manager.md',
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const MARKERS = [
  ['a user name host', ['jbr', 'aga']],
  ['an absolute home path', ['/ho', 'me/']],
  ['a forge CLI written as a shell command', ['gl', 'ab ']],
  ['the home folder of the developer', ['~/', 'dev']],
  ['the manifest of a private workspace', ['workspace', '.toml']],
  ['the name of a private dashboard', ['cock', 'pit']],
  ['the measurement setup', ['ben', 'ch']],
].map(([label, pieces]) => ({ label, pattern: new RegExp(escape(pieces.join('')), 'i') }));

const markersIn = (text) => text.split('\n').flatMap((line, index) => MARKERS.filter(({ pattern }) => pattern.test(line)).map(({ label }) => `line ${index + 1}: ${label}`));

/** The strings and the comments of a source, which is what a publication scan reads as text. */
function textOf(file, source) {
  if (!file.endsWith('.mjs')) return source;
  const pieces = [];
  source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g, (all) => { pieces.push(all); return all; });
  return pieces.join('\n');
}

const TLD_LIKE = /\b[A-Za-z_][A-Za-z0-9_]*\.(?:data|host|report|id|name|live|run|now|pid|at|to|open)\b/g;

function read(file) {
  const path = join(ROOT, file);
  assert.ok(existsSync(path), `${file} is absent`);
  return readFileSync(path, 'utf8');
}

describe('manager neutrality: the published sources hold no private marker', () => {
  for (const file of PUBLISHED) {
    it(`${file} exists and holds no marker of the machine or of a private setup`, () => {
      assert.deepEqual(markersIn(read(file)), []);
    });
  }

  it('the published sources read no property whose name is a top-level domain, in a string, a comment or a document', () => {
    const found = [];
    for (const file of PUBLISHED) {
      const text = textOf(file, read(file));
      for (const match of text.matchAll(TLD_LIKE)) found.push(`${file}: ${match[0]}`);
    }
    assert.deepEqual(found, []);
  });

  it('the command and the document are written in English', () => {
    const accents = /[\u00e0\u00e2\u00e7\u00e8\u00e9\u00ea\u00ee\u00f4\u00f9\u00fb]/;
    for (const file of ['setup/commands/manager.md', 'docs/manager.md']) assert.ok(!accents.test(read(file)), `${file} holds French letters`);
  });
});

describe('manager neutrality: the repository embeds nothing of the measurement setup', () => {
  const rigWord = new RegExp(['ben', 'ch'].join(''), 'i');

  it('no tracked or untracked path mentions the measurement setup', () => {
    const listed = execFileSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    assert.ok(listed.length > 20, 'the listing of the repository must not be empty');
    assert.deepEqual(listed.filter((path) => rigWord.test(path)), []);
  });

  it('the package lists nothing of the measurement setup in files or include', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    for (const key of ['files', 'include']) {
      const entries = JSON.stringify(manifest[key] ?? []);
      assert.ok(!rigWord.test(entries), `${key} of package.json mentions the measurement setup`);
    }
  });

  it('these judges and their fixtures hold no marker themselves', () => {
    const files = [
      ...readdirSync(join(ROOT, 'test')).filter((name) => /^manager-.*\.test\.mjs$/.test(name)).map((name) => join(ROOT, 'test', name)),
      ...readdirSync(FIXTURES).map((name) => join(FIXTURES, name)),
    ];
    assert.ok(files.length >= 8);
    const found = files.flatMap((file) => markersIn(readFileSync(file, 'utf8')).map((hit) => `${file}: ${hit}`));
    assert.deepEqual(found, []);
  });
});
