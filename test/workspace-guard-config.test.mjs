// Judges of the guard configuration and of the fail-closed behaviour of the entry point.
//
// Contract:
//   - resolveConfigPath(env, home) -> { path, explicit }: `env.WORKSPACE_GUARD_CONFIG` (explicit),
//     else `<env.XDG_CONFIG_HOME or home/.config>/magcc/workspace-guard.json`.
//   - parseGuardConfig(text) -> { ok: true, config } | { ok: false, error }: a closed set of keys
//     (forgeHost, forgeGroup, sharedCheckout, worktreeRoot), each validated; anything else is
//     refused. The `error` text never repeats a value from the file.
//   - main(): a missing default file means "no configuration" (the always-on rules stay armed and
//     the worktree rule stays off); a missing explicit file, an unreadable file, invalid JSON or a
//     refused value exits 2, and so does an unreadable payload. A project directory whose
//     `.git` cannot be inspected counts as a shared checkout.
//
// Every subprocess runs in a hermetic environment: HOME and XDG_CONFIG_HOME point into a
// throwaway directory, and no configuration path, project directory or git redirection is
// inherited. Commands are strings sent to the hook on stdin; the hook only evaluates them.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as guard from '../setup/hooks/impl/workspace-guard.mjs';

const HOOK = fileURLToPath(new URL('../setup/hooks/impl/workspace-guard.mjs', import.meta.url));

/** The exported function `name`, or a failing assertion that names it. */
function exported(name) {
  assert.equal(typeof guard[name], 'function', `${name} is exported`);
  return guard[name];
}

// ---------------------------------------------------------------------------------------------
describe('resolveConfigPath', () => {
  it('uses WORKSPACE_GUARD_CONFIG as an explicit path', () => {
    const r = exported('resolveConfigPath')({ WORKSPACE_GUARD_CONFIG: '/etc/acme/guard.json' }, '/users/u');
    assert.deepEqual(r, { path: '/etc/acme/guard.json', explicit: true });
  });

  it('falls back to XDG_CONFIG_HOME, not explicit', () => {
    const r = exported('resolveConfigPath')({ XDG_CONFIG_HOME: '/users/u/xdg' }, '/users/u');
    assert.deepEqual(r, { path: '/users/u/xdg/magcc/workspace-guard.json', explicit: false });
  });

  it('falls back to <home>/.config without any variable', () => {
    const r = exported('resolveConfigPath')({}, '/users/u');
    assert.deepEqual(r, { path: '/users/u/.config/magcc/workspace-guard.json', explicit: false });
  });

  it('prefers the explicit path over XDG_CONFIG_HOME', () => {
    const env = { WORKSPACE_GUARD_CONFIG: '/etc/acme/guard.json', XDG_CONFIG_HOME: '/users/u/xdg' };
    assert.deepEqual(exported('resolveConfigPath')(env, '/users/u'), { path: '/etc/acme/guard.json', explicit: true });
  });

  it('ignores unrelated variables and follows the given home', () => {
    const r = exported('resolveConfigPath')({ HOME: '/users/other', PATH: '/bin' }, '/users/v');
    assert.deepEqual(r, { path: '/users/v/.config/magcc/workspace-guard.json', explicit: false });
  });
});

// ---------------------------------------------------------------------------------------------
const plain = (value) => JSON.parse(JSON.stringify(value));
const FULL = {
  forgeHost: 'example.com',
  forgeGroup: 'acme',
  sharedCheckout: 'the shared checkout of acme',
  worktreeRoot: 'work/trees',
};

describe('parseGuardConfig: accepted configurations', () => {
  it('returns a complete configuration unchanged', () => {
    const r = exported('parseGuardConfig')(JSON.stringify(FULL));
    assert.equal(r.ok, true);
    assert.deepEqual(plain(r.config), FULL);
  });

  it('accepts a partial configuration and invents no default', () => {
    const r = exported('parseGuardConfig')(JSON.stringify({ worktreeRoot: 'wt' }));
    assert.equal(r.ok, true);
    assert.deepEqual(plain(r.config), { worktreeRoot: 'wt' });
  });

  it('accepts an empty object', () => {
    const r = exported('parseGuardConfig')('{}');
    assert.equal(r.ok, true);
    assert.deepEqual(plain(r.config), {});
  });

  for (const [key, value] of [
    ['forgeHost', 'git-forge.example.com'],
    ['forgeGroup', 'acme_team-2'],
    ['worktreeRoot', 'wt'],
    ['worktreeRoot', 'a/b/c'],
    ['sharedCheckout', 'x'.repeat(200)],
  ]) {
    it(`accepts ${key} = ${JSON.stringify(value.length > 40 ? `${value.slice(0, 10)}... (${value.length} chars)` : value)}`, () => {
      const r = exported('parseGuardConfig')(JSON.stringify({ [key]: value }));
      assert.equal(r.ok, true);
      assert.deepEqual(plain(r.config), { [key]: value });
    });
  }

  it('tolerates surrounding whitespace and a trailing newline', () => {
    assert.equal(exported('parseGuardConfig')(`\n  ${JSON.stringify(FULL)}\n`).ok, true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('parseGuardConfig: rejected configurations', () => {
  const REJECTED = [
    // not a configuration object at all
    ['an empty text', ''],
    ['invalid JSON', '{not json'],
    ['a truncated object', '{"worktreeRoot": "wt"'],
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"worktreeRoot"'],
    ['a number', '42'],
    // keys outside the closed set
    ['an unknown key', JSON.stringify({ forgeHots: 'example.com' })],
    ['an unknown key next to valid ones', JSON.stringify({ ...FULL, extra: 1 })],
    ['an inherited-property key', '{"constructor":{"worktreeRoot":"wt"}}'],
    // wrong types
    ['a numeric forgeHost', JSON.stringify({ forgeHost: 5 })],
    ['a list forgeGroup', JSON.stringify({ forgeGroup: ['acme'] })],
    ['a boolean sharedCheckout', JSON.stringify({ sharedCheckout: true })],
    ['a numeric worktreeRoot', JSON.stringify({ worktreeRoot: 5 })],
    ['a null worktreeRoot', JSON.stringify({ worktreeRoot: null })],
    ['an object worktreeRoot', JSON.stringify({ worktreeRoot: { path: 'wt' } })],
    // worktreeRoot
    ['worktreeRoot with ..', JSON.stringify({ worktreeRoot: '../wt' })],
    ['worktreeRoot ending in ..', JSON.stringify({ worktreeRoot: 'wt/..' })],
    ['worktreeRoot with .. inside', JSON.stringify({ worktreeRoot: 'a/../b' })],
    ['worktreeRoot of a single dot', JSON.stringify({ worktreeRoot: '.' })],
    ['worktreeRoot starting with ./', JSON.stringify({ worktreeRoot: './wt' })],
    ['worktreeRoot with a . segment', JSON.stringify({ worktreeRoot: 'a/./b' })],
    ['worktreeRoot of a tilde', JSON.stringify({ worktreeRoot: '~' })],
    ['worktreeRoot under a tilde', JSON.stringify({ worktreeRoot: '~/wt' })],
    ['worktreeRoot with a variable', JSON.stringify({ worktreeRoot: '$HOME/wt' })],
    ['worktreeRoot with a variable inside', JSON.stringify({ worktreeRoot: 'wt/$X' })],
    ['worktreeRoot with a backslash', JSON.stringify({ worktreeRoot: 'a\\b' })],
    ['an absolute worktreeRoot', JSON.stringify({ worktreeRoot: '/abs/wt' })],
    ['an empty worktreeRoot', JSON.stringify({ worktreeRoot: '' })],
    ['worktreeRoot of .claude', JSON.stringify({ worktreeRoot: '.claude' })],
    ['worktreeRoot under .claude', JSON.stringify({ worktreeRoot: '.claude/worktrees' })],
    // forgeHost
    ['forgeHost with a slash', JSON.stringify({ forgeHost: 'example.com/acme' })],
    ['forgeHost with a space', JSON.stringify({ forgeHost: 'example com' })],
    ['forgeHost with an underscore', JSON.stringify({ forgeHost: 'ex_ample.example.com' })],
    ['forgeHost with a scheme', JSON.stringify({ forgeHost: 'https://example.com' })],
    // forgeGroup
    ['forgeGroup with a slash', JSON.stringify({ forgeGroup: 'acme/team' })],
    ['forgeGroup with a space', JSON.stringify({ forgeGroup: 'ac me' })],
    ['an empty forgeGroup', JSON.stringify({ forgeGroup: '' })],
    // sharedCheckout
    ['a multi-line sharedCheckout', JSON.stringify({ sharedCheckout: 'first\nsecond' })],
    ['a sharedCheckout with a carriage return', JSON.stringify({ sharedCheckout: 'first\rsecond' })],
    ['a sharedCheckout with a control character', JSON.stringify({ sharedCheckout: 'bell\u0007' })],
    ['a sharedCheckout of 201 characters', JSON.stringify({ sharedCheckout: 'x'.repeat(201) })],
  ];

  for (const [label, text] of REJECTED) {
    it(`refuses ${label}`, () => {
      const r = exported('parseGuardConfig')(text);
      assert.equal(r.ok, false, `accepted: ${label}`);
      assert.equal(typeof r.error, 'string');
      assert.ok(r.error.length > 0, 'the error text is not empty');
      assert.equal('config' in r, false, 'a refusal carries no config');
    });
  }

  it('never repeats the offending value in the error', () => {
    for (const text of [
      JSON.stringify({ forgeHost: 'bad host SECRETQQ' }),
      JSON.stringify({ worktreeRoot: '../SECRETQQ' }),
      JSON.stringify({ sharedCheckout: `SECRETQQ\n${'y'.repeat(10)}` }),
      JSON.stringify({ forgeGroup: 'SECRETQQ/team' }),
      JSON.stringify({ forgeHost: 'example.com', unknownKey: 'SECRETQQ' }),
      '{"worktreeRoot": "SECRETQQ", broken',
    ]) {
      const r = exported('parseGuardConfig')(text);
      assert.equal(r.ok, false);
      assert.ok(!r.error.includes('SECRETQQ'), `echoed the value: ${r.error}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The entry point, in subprocesses.
const sandbox = mkdtempSync(join(tmpdir(), 'guard-config-'));
after(() => rmSync(sandbox, { recursive: true, force: true }));

let counter = 0;

/** A fresh scenario: its own HOME, XDG directory, shared checkout, linked worktree and writable config files. */
function scenario() {
  const root = join(sandbox, `s${counter++}`);
  const s = {
    root,
    home: join(root, 'home'),
    xdg: join(root, 'xdg'),
    shared: join(root, 'shared'),
    linked: join(root, 'linked'),
    defaultConfig: join(root, 'xdg', 'magcc', 'workspace-guard.json'),
  };
  mkdirSync(s.home, { recursive: true });
  mkdirSync(join(s.shared, '.git'), { recursive: true }); // a shared checkout has a `.git` directory
  mkdirSync(s.linked, { recursive: true });
  writeFileSync(join(s.linked, '.git'), 'gitdir: /nonexistent\n'); // a linked worktree has a `.git` file
  mkdirSync(join(s.xdg, 'magcc'), { recursive: true });
  s.write = (path, text) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof text === 'string' ? text : JSON.stringify(text));
    return path;
  };
  return s;
}

/**
 * Run the hook on one payload (an object, or `raw` stdin text). `env` overrides the hermetic base;
 * a `null` value removes the variable.
 */
function run(s, payload, { env = {}, raw } = {}) {
  const base = { ...process.env };
  for (const key of ['WORKSPACE_GUARD_CONFIG', 'CLAUDE_PROJECT_DIR', 'GIT_DIR', 'GIT_WORK_TREE']) delete base[key];
  const full = { ...base, HOME: s.home, XDG_CONFIG_HOME: s.xdg };
  for (const [key, value] of Object.entries(env)) {
    if (value === null) delete full[key];
    else full[key] = value;
  }
  const r = spawnSync(process.execPath, [HOOK], { input: raw ?? JSON.stringify(payload), encoding: 'utf8', env: full });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const bash = (command, cwd) => ({ tool_name: 'Bash', tool_input: { command }, cwd });

describe('main: no configuration file', () => {
  it('keeps R1 armed in a shared checkout', () => {
    const s = scenario();
    const r = run(s, bash('git add notes', s.shared));
    assert.equal(r.code, 2);
    assert.match(r.err, /\(R1\)/);
    assert.equal(r.out, '');
  });

  it('keeps R2 armed in a shared checkout', () => {
    const s = scenario();
    const r = run(s, bash('glab mr merge 12', s.shared));
    assert.equal(r.code, 2);
    assert.match(r.err, /\(R2\)/);
  });

  it('keeps R5 armed', () => {
    const s = scenario();
    const r = run(s, bash(`git -C ${s.root} push --force-with-lease origin feat/x`, s.linked));
    assert.equal(r.code, 2);
    assert.match(r.err, /force/i);
  });

  it('keeps R6 armed', () => {
    const s = scenario();
    const r = run(s, bash(`git -C ${s.root} push origin HEAD:refs/heads/main`, s.linked));
    assert.equal(r.code, 2);
    assert.match(r.err, /main or master/);
  });

  it('leaves R3 off, in a linked worktree and in a shared checkout', () => {
    const s = scenario();
    assert.equal(run(s, bash(`git -C ${s.root} worktree add /tmp/anywhere`, s.linked)).code, 0);
    assert.equal(run(s, bash(`git -C ${s.root} worktree add /tmp/anywhere`, s.shared)).code, 0);
  });

  it('lets an explicit mutation and a read through from a shared checkout', () => {
    const s = scenario();
    const r = run(s, bash(`git -C ${s.root} status && git -C ${s.root} fetch origin`, s.shared));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
  });

  it('lets a bare mutation through from a linked worktree', () => {
    const s = scenario();
    assert.equal(run(s, bash('git add notes', s.linked)).code, 0);
  });
});

describe('main: a configuration file in effect', () => {
  it('reads the default file under XDG_CONFIG_HOME', () => {
    const s = scenario();
    s.write(s.defaultConfig, { worktreeRoot: 'wt-s' });
    const outside = run(s, bash(`git -C ${s.root} worktree add ${s.home}/elsewhere/x`, s.linked));
    assert.equal(outside.code, 2);
    assert.match(outside.err, /\(R3\)/);
    assert.equal(run(s, bash(`git -C ${s.root} worktree add ${s.home}/wt-s/x`, s.linked)).code, 0);
  });

  it('reads <HOME>/.config when XDG_CONFIG_HOME is not set', () => {
    const s = scenario();
    s.write(join(s.home, '.config', 'magcc', 'workspace-guard.json'), { worktreeRoot: 'wt-h' });
    const env = { XDG_CONFIG_HOME: null };
    assert.equal(run(s, bash(`git -C ${s.root} worktree add ${s.home}/elsewhere/x`, s.linked), { env }).code, 2);
    assert.equal(run(s, bash(`git -C ${s.root} worktree add ${s.home}/wt-h/x`, s.linked), { env }).code, 0);
  });

  it('reads the file named by WORKSPACE_GUARD_CONFIG, ahead of the default one', () => {
    const s = scenario();
    s.write(s.defaultConfig, { worktreeRoot: 'wt-default' });
    const explicit = s.write(join(s.root, 'other', 'guard.json'), { worktreeRoot: 'wt-explicit' });
    const env = { WORKSPACE_GUARD_CONFIG: explicit };
    assert.equal(run(s, bash(`git -C ${s.root} worktree add ${s.home}/wt-explicit/x`, s.linked), { env }).code, 0);
    assert.equal(run(s, bash(`git -C ${s.root} worktree add ${s.home}/wt-default/x`, s.linked), { env }).code, 2);
  });

  it('puts the configured forge in the R2 message', () => {
    const s = scenario();
    s.write(s.defaultConfig, { forgeHost: 'example.com', forgeGroup: 'acme' });
    const r = run(s, bash('glab mr merge 12', s.shared));
    assert.equal(r.code, 2);
    assert.ok(r.err.includes('-R example.com/acme/<project>'), r.err);
  });

  it('puts the configured shared-checkout text in the R1 message', () => {
    const s = scenario();
    s.write(s.defaultConfig, { sharedCheckout: 'the shared checkout of acme' });
    const r = run(s, bash('git add notes', s.shared));
    assert.equal(r.code, 2);
    assert.ok(r.err.includes('the shared checkout of acme'), r.err);
  });

  it('leaves R3 off when the file has no worktreeRoot', () => {
    const s = scenario();
    s.write(s.defaultConfig, { forgeHost: 'example.com', forgeGroup: 'acme' });
    assert.equal(run(s, bash(`git -C ${s.root} worktree add /tmp/anywhere`, s.linked)).code, 0);
  });

  it('keeps R5 and R6 armed whatever the file says', () => {
    const s = scenario();
    s.write(s.defaultConfig, { worktreeRoot: 'wt-s' });
    assert.equal(run(s, bash(`git -C ${s.root} push -f origin feat/x`, s.linked)).code, 2);
    assert.equal(run(s, bash(`git -C ${s.root} push origin main`, s.linked)).code, 2);
  });
});

describe('main: a configuration that cannot be trusted exits 2', () => {
  const HARMLESS = (s) => bash(`git -C ${s.root} status`, s.linked);

  it('exits 2 when WORKSPACE_GUARD_CONFIG names a file that does not exist', () => {
    const s = scenario();
    const r = run(s, HARMLESS(s), { env: { WORKSPACE_GUARD_CONFIG: join(s.root, 'missing.json') } });
    assert.equal(r.code, 2);
    assert.match(r.err, /WORKSPACE GUARD/);
    assert.equal(r.out, '');
  });

  it('exits 2 even for a command that no rule concerns, when the explicit file is missing', () => {
    const s = scenario();
    const r = run(s, bash('echo hello', s.linked), { env: { WORKSPACE_GUARD_CONFIG: join(s.root, 'missing.json') } });
    assert.equal(r.code, 2);
  });

  it('exits 2 when the explicit file is unreadable (a directory)', () => {
    const s = scenario();
    const dir = join(s.root, 'a-directory');
    mkdirSync(dir);
    const r = run(s, HARMLESS(s), { env: { WORKSPACE_GUARD_CONFIG: dir } });
    assert.equal(r.code, 2);
    assert.match(r.err, /WORKSPACE GUARD/);
  });

  it('exits 2 when the default file exists but is unreadable (a directory)', () => {
    const s = scenario();
    mkdirSync(s.defaultConfig);
    const r = run(s, HARMLESS(s));
    assert.equal(r.code, 2);
    assert.match(r.err, /WORKSPACE GUARD/);
  });

  const BROKEN = [
    ['invalid JSON', '{"worktreeRoot": "SECRETQQ", broken'],
    ['an empty file', ''],
    ['an unknown key', JSON.stringify({ forgeHost: 'example.com', unknownKey: 'SECRETQQ' })],
    ['a wrong type', JSON.stringify({ worktreeRoot: ['SECRETQQ'] })],
    ['a worktreeRoot with ..', JSON.stringify({ worktreeRoot: '../SECRETQQ' })],
    ['an absolute worktreeRoot', JSON.stringify({ worktreeRoot: '/SECRETQQ' })],
    ['a forgeHost with a slash', JSON.stringify({ forgeHost: 'SECRETQQ/x' })],
    ['a multi-line sharedCheckout', JSON.stringify({ sharedCheckout: 'SECRETQQ\nsecond' })],
  ];
  for (const [label, text] of BROKEN) {
    it(`exits 2 on ${label} in the default file, without echoing a value`, () => {
      const s = scenario();
      s.write(s.defaultConfig, text);
      const r = run(s, HARMLESS(s));
      assert.equal(r.code, 2);
      assert.match(r.err, /WORKSPACE GUARD/);
      assert.ok(!r.err.includes('SECRETQQ'), r.err);
      assert.equal(r.out, '');
    });

    it(`exits 2 on ${label} in the explicit file, without echoing a value`, () => {
      const s = scenario();
      const file = s.write(join(s.root, 'explicit.json'), text);
      const r = run(s, HARMLESS(s), { env: { WORKSPACE_GUARD_CONFIG: file } });
      assert.equal(r.code, 2);
      assert.ok(!r.err.includes('SECRETQQ'), r.err);
    });
  }

  it('does not fall back to a valid default file when the explicit file is broken', () => {
    const s = scenario();
    s.write(s.defaultConfig, { worktreeRoot: 'wt-s' });
    const file = s.write(join(s.root, 'broken.json'), '{nope');
    assert.equal(run(s, HARMLESS(s), { env: { WORKSPACE_GUARD_CONFIG: file } }).code, 2);
  });
});

describe('main: an unreadable payload exits 2', () => {
  const RAW = [
    ['not JSON', 'not json'],
    ['an empty input', ''],
    ['a blank input', ' \n\t'],
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"git push -f"'],
    ['bytes that are not UTF-8', Buffer.from([0xff, 0xfe, 0xfd])],
    ['a payload cut inside a multi-byte character', Buffer.concat([
      Buffer.from('{"tool_name":"Bash","tool_input":{"command":"echo '), Buffer.from([0xc3]), Buffer.from('"}}'),
    ])],
    ['a shell payload without a command', JSON.stringify({ tool_name: 'Bash', tool_input: {} })],
    ['a shell payload with a non-text command', JSON.stringify({ tool_name: 'Bash', tool_input: { command: 42 } })],
  ];
  for (const [label, raw] of RAW) {
    it(`exits 2 on ${label}`, () => {
      const s = scenario();
      const r = run(s, undefined, { raw });
      assert.equal(r.code, 2);
      assert.match(r.err, /WORKSPACE GUARD/);
    });
  }
});

describe('main: shared checkout or linked worktree', () => {
  const BARE = 'git add notes';

  it('treats a project directory with a `.git` directory as a shared checkout', () => {
    const s = scenario();
    assert.equal(run(s, bash(BARE, s.shared)).code, 2);
  });

  it('treats a project directory with a `.git` file as a linked worktree', () => {
    const s = scenario();
    assert.equal(run(s, bash(BARE, s.linked)).code, 0);
  });

  it('treats a project directory without any `.git` as a shared checkout (fail-closed)', () => {
    const s = scenario();
    const bare = join(s.root, 'no-git');
    mkdirSync(bare);
    assert.equal(run(s, bash(BARE, bare)).code, 2);
  });

  it('treats a project directory that does not exist as a shared checkout (fail-closed)', () => {
    const s = scenario();
    assert.equal(run(s, bash(BARE, join(s.root, 'does-not-exist'))).code, 2);
  });

  it('takes the project directory from CLAUDE_PROJECT_DIR, ahead of the payload directory', () => {
    const s = scenario();
    assert.equal(run(s, bash(BARE, s.shared), { env: { CLAUDE_PROJECT_DIR: s.linked } }).code, 0);
    assert.equal(run(s, bash(BARE, s.linked), { env: { CLAUDE_PROJECT_DIR: s.shared } }).code, 2);
  });

  it('treats a CLAUDE_PROJECT_DIR that does not exist as a shared checkout', () => {
    const s = scenario();
    const env = { CLAUDE_PROJECT_DIR: join(s.root, 'does-not-exist') };
    assert.equal(run(s, bash(BARE, s.linked), { env }).code, 2);
  });
});

describe('main: the current branch comes from the repository', () => {
  /** A minimal repository written as plain files, with HEAD on `branch` and no commit (an unborn branch). */
  function repository(s, name, branch) {
    const dir = join(s.root, name);
    mkdirSync(join(dir, '.git', 'objects'), { recursive: true });
    mkdirSync(join(dir, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
    return dir;
  }

  for (const branch of ['main', 'master']) {
    it(`blocks a commit when HEAD is the unborn branch ${branch}`, () => {
      const s = scenario();
      const repo = repository(s, 'repo', branch);
      const r = run(s, bash(`git -C ${repo} commit -m x`, s.linked));
      assert.equal(r.code, 2);
      assert.match(r.err, /main or master/);
    });
  }

  it('blocks a bare push when HEAD is main', () => {
    const s = scenario();
    const repo = repository(s, 'repo', 'main');
    assert.equal(run(s, bash(`git -C ${repo} push origin HEAD`, s.linked)).code, 2);
  });

  it('lets a commit through on a work branch', () => {
    const s = scenario();
    const repo = repository(s, 'repo', 'feat/x');
    const r = run(s, bash(`git -C ${repo} commit -m x`, s.linked));
    assert.equal(r.code, 0, r.err);
  });

  it('refuses a commit whose repository cannot be read', () => {
    const s = scenario();
    assert.equal(run(s, bash(`git -C ${join(s.root, 'missing')} commit -m x`, s.linked)).code, 2);
  });
});

describe('main: a redirected git', () => {
  it('blocks a mutation when GIT_DIR is set in the environment of the hook', () => {
    const s = scenario();
    const r = run(s, bash(`git -C ${s.root} commit -m x`, s.linked), { env: { GIT_DIR: join(s.root, 'meta') } });
    assert.equal(r.code, 2);
    assert.match(r.err, /redirect/);
  });

  it('lets a read through under GIT_WORK_TREE', () => {
    const s = scenario();
    const r = run(s, bash(`git -C ${s.root} status`, s.linked), { env: { GIT_WORK_TREE: s.root } });
    assert.equal(r.code, 0, r.err);
  });
});
