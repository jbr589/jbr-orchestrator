// Tests of the artifacts-detect hook (setup/hooks/impl/artifacts-detect.mjs): after a Write, an
// Edit or a Bash call, it appends what the session produced (an idea, a plan, a merge or pull
// request, a worktree, a branch) to the entry of the session in the registry.
//
// The hook is a sensor, never a gate: it always lets the call through. It only adds to an entry
// that session-start opened, and it records a merge or pull request only when the output of the
// command shows the URL of the request that was created (no URL, no artifact).
//
// Every test works in its own throw-away registry folder (MAGCC_SESSIONS_DIR). All hosts are
// example.com. Expected values are literals, never recomputed with the code under test.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluate, recordArtifact } from '../setup/hooks/impl/artifacts-detect.mjs';

const HOOK = fileURLToPath(new URL('../setup/hooks/impl/artifacts-detect.mjs', import.meta.url));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SID = 'sess-art-1';
const MR_URL = 'https://example.com/group/project/-/merge_requests/12';
const PR_URL = 'https://example.com/owner/repo/pull/7';

let dir;
let savedDir;

beforeEach(() => {
  savedDir = process.env.MAGCC_SESSIONS_DIR;
  dir = mkdtempSync(join(tmpdir(), 'magcc-artifacts-'));
  process.env.MAGCC_SESSIONS_DIR = dir;
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.MAGCC_SESSIONS_DIR;
  else process.env.MAGCC_SESSIONS_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

const entryFile = (key = SID) => join(dir, `${key}.json`);
const readEntry = (key = SID) => JSON.parse(readFileSync(entryFile(key), 'utf8'));

/** The entry session-start would have written. */
function openSession(key = SID, extra = {}) {
  writeFileSync(entryFile(key), JSON.stringify({
    sessionId: key,
    pid: 4242,
    cwd: '/work/alpha',
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'open',
    ...extra,
  }));
}

/** Assert the recorded artifacts are exactly `expected` ([type, ref] pairs, in order), each with an ISO `at`. */
function assertArtifacts(expected, key = SID) {
  const { artifacts } = readEntry(key);
  const list = Array.isArray(artifacts) ? artifacts : [];
  const seen = [];
  for (const item of list) {
    assert.deepEqual(Object.keys(item).sort(), ['at', 'ref', 'type'], 'an artifact has exactly type, ref and at');
    assert.match(item['at'], ISO);
    seen.push([item['type'], item['ref']]);
  }
  assert.deepEqual(seen, expected);
}

const write = (file, extra = {}) => ({
  session_id: SID,
  tool_name: 'Write',
  tool_input: { file_path: file, content: 'text' },
  tool_response: { type: 'create', filePath: file, content: 'text' },
  ...extra,
});

const edit = (file) => ({
  session_id: SID,
  tool_name: 'Edit',
  tool_input: { file_path: file, old_string: 'a', new_string: 'b' },
  tool_response: { filePath: file, oldString: 'a', newString: 'b' },
});

const bash = (command, response = {}) => ({
  session_id: SID,
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, ...response },
});

/** Run the entry point with a raw stdin text. */
function runHook(stdin, env = {}) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, MAGCC_SESSIONS_DIR: dir, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Call recordArtifact in a child process, to read what it prints on stderr. */
function runRecord(type, ref) {
  const code = 'const m = await import(process.argv[1]); m.recordArtifact(process.argv[2], JSON.parse(process.argv[3]), JSON.parse(process.argv[4]));';
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, HOOK, SID, JSON.stringify(type), JSON.stringify(ref)], {
    encoding: 'utf8',
    env: { ...process.env, MAGCC_SESSIONS_DIR: dir },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// ---------------------------------------------------------------------------------------------
describe('artifacts-detect: which calls are looked at', () => {
  it('ignores every tool other than Write, Edit and Bash, even with matching fields', () => {
    openSession();
    const before = readFileSync(entryFile(), 'utf8');
    for (const tool_name of ['Read', 'Grep', 'Glob', 'NotebookEdit', 'Task', 'WebFetch']) {
      const v = evaluate({
        session_id: SID,
        tool_name,
        tool_input: { file_path: '/repo/docs/ideas/idea-x.md', command: 'git switch -c feat/x' },
        tool_response: { stdout: MR_URL },
      });
      assert.equal(v['block'], false, tool_name);
    }
    assert.equal(readFileSync(entryFile(), 'utf8'), before, 'the entry is not even rewritten');
  });

  it('ignores a payload without a tool name', () => {
    openSession();
    const before = readFileSync(entryFile(), 'utf8');
    evaluate({ session_id: SID, tool_input: { file_path: '/repo/docs/ideas/idea-x.md' } });
    assert.equal(readFileSync(entryFile(), 'utf8'), before);
  });
});

describe('artifacts-detect: ideas and plans (Write and Edit)', () => {
  it('records an idea written under docs/ideas as {type: idea, ref: <file name without .md>}', () => {
    openSession();
    const v = evaluate(write('/repo/docs/ideas/idea-x.md'));
    assert.equal(v['block'], false);
    assertArtifacts([['idea', 'idea-x']]);
  });

  it('records an idea touched by Edit alone', () => {
    openSession();
    evaluate(edit('/repo/docs/ideas/idea-y.md'));
    assertArtifacts([['idea', 'idea-y']]);
  });

  it('records a plan, and the human and agent views of a plan make one artifact', () => {
    openSession();
    evaluate(write('/repo/docs/plans/plan-x.md'));
    evaluate(write('/repo/docs/plans/plan-x.agent.md'));
    assertArtifacts([['plan', 'plan-x']]);
  });

  it('keeps a long plan name whole, with or without the agent suffix', () => {
    openSession();
    evaluate(write('/repo/docs/plans/plan-two-words.agent.md'));
    assertArtifacts([['plan', 'plan-two-words']]);
  });

  it('records a plan once when it is written and then edited', () => {
    openSession();
    evaluate(write('/repo/docs/plans/plan-y.md'));
    evaluate(edit('/repo/docs/plans/plan-y.md'));
    assertArtifacts([['plan', 'plan-y']]);
  });

  it('understands a Windows path', () => {
    openSession();
    evaluate(write('C:\\repo\\docs\\ideas\\idea-w.md'));
    evaluate(write('C:\\repo\\docs\\plans\\plan-w.agent.md'));
    assertArtifacts([['idea', 'idea-w'], ['plan', 'plan-w']]);
  });

  it('records nothing for files that are not ideas or plans', () => {
    openSession();
    for (const file of [
      '/repo/docs/ideas/notes.md',
      '/repo/docs/ideas/idea-x.txt',
      '/repo/docs/plans/draft.md',
      '/repo/docs/plans/plan-x.txt',
      '/repo/src/idea-x.md',
      '/repo/docs/other/plan-x.md',
      '/repo/docs/ideas/sub/readme.md',
    ]) evaluate(write(file));
    assertArtifacts([]);
  });

  it('records nothing when the call has no file path, or when the harness reports a refusal', () => {
    openSession();
    evaluate({ session_id: SID, tool_name: 'Write', tool_input: { content: 'x' } });
    evaluate({ session_id: SID, tool_name: 'Write' });
    evaluate(write('/repo/docs/ideas/idea-refused.md', { tool_response: { error: 'refused by a pre-tool hook' } }));
    evaluate(write('/repo/docs/ideas/idea-failed.md', { tool_response: { is_error: true } }));
    assertArtifacts([]);
  });
});

describe('artifacts-detect: merge and pull requests (Bash)', () => {
  it('records {type: mr, ref: <URL>} for "glab mr create" whose output shows the merge request URL', () => {
    openSession();
    const v = evaluate(bash("glab mr create --title 'x' --yes", { stdout: `Creating merge request...\n${MR_URL}\n` }));
    assert.equal(v['block'], false);
    assertArtifacts([['mr', MR_URL]]);
  });

  it('finds the URL on stderr as well', () => {
    openSession();
    evaluate(bash('glab mr create --fill', { stderr: `Creating merge request for feat/x into main\n${MR_URL}\n` }));
    assertArtifacts([['mr', MR_URL]]);
  });

  it('records nothing when the output shows no URL, even if it mentions merge_request', () => {
    openSession();
    evaluate(bash("glab mr create --title 'x' --yes", { stderr: 'error: creating merge_request.create failed: no git remotes found' }));
    evaluate(bash('glab mr create --fill', { stdout: 'Creating merge request...\n' }));
    assertArtifacts([]);
  });

  it('does not take the link of the new-request form for a created request', () => {
    openSession();
    evaluate(bash('git push -o merge_request.create origin feat/x', {
      stderr: 'remote: To create a merge request for feat/x, visit:\nremote:   https://example.com/group/project/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fx\n',
    }));
    assertArtifacts([]);
  });

  it('records the request created by a push with the merge_request.create option, without the "remote:" prefix', () => {
    openSession();
    evaluate(bash('git push -o merge_request.create origin feat/x', {
      stderr: 'remote: View merge request for feat/x:\nremote:   https://example.com/group/project/-/merge_requests/5\n',
    }));
    assertArtifacts([['mr', 'https://example.com/group/project/-/merge_requests/5']]);
  });

  it('records nothing for a push with the option when no request URL comes back', () => {
    openSession();
    evaluate(bash('git push -o merge_request.create origin feat/x', { stderr: 'To example.com:group/project.git\n   abc..def  feat/x -> feat/x\n' }));
    assertArtifacts([]);
  });

  it('records {type: mr, ref: <URL>} for "gh pr create" whose output shows the pull request URL', () => {
    openSession();
    evaluate(bash("gh pr create --title 'x' --body 'y'", { stdout: `${PR_URL}\n` }));
    assertArtifacts([['mr', PR_URL]]);
  });

  it('records nothing for "gh pr create" without a pull request URL', () => {
    openSession();
    evaluate(bash('gh pr create --fill', { stderr: 'could not find any commits between origin/main and feat/x' }));
    evaluate(bash('gh pr create --fill', { stdout: 'https://example.com/owner/repo/issues/3\n' }));
    evaluate(bash('gh pr create --fill', { stdout: '' }));
    assertArtifacts([]);
  });

  it('only counts the creating commands: viewing a request is not creating one', () => {
    openSession();
    evaluate(bash('glab mr view 12', { stdout: `title: x\nurl: ${MR_URL}\n` }));
    evaluate(bash('gh pr view 7', { stdout: `title: x\nurl: ${PR_URL}\n` }));
    evaluate(bash('git log --oneline', { stdout: `${MR_URL}\n${PR_URL}\n` }));
    assertArtifacts([]);
  });

  it('records the same request once', () => {
    openSession();
    evaluate(bash('glab mr create --fill', { stdout: `${MR_URL}\n` }));
    evaluate(bash('glab mr create --fill', { stdout: `${MR_URL}\n` }));
    assertArtifacts([['mr', MR_URL]]);
  });
});

describe('artifacts-detect: worktrees and branches (Bash)', () => {
  it('records {type: worktree, ref: <path>} for "git worktree add"', () => {
    openSession();
    const v = evaluate(bash('git worktree add ../wt-foo -b feat/foo', {
      stdout: "Preparing worktree (new branch 'feat/foo')\nHEAD is now at 8a569a2 init",
    }));
    assert.equal(v['block'], false);
    assertArtifacts([['worktree', '../wt-foo']]);
  });

  it('takes the path, not the options, when the options come first', () => {
    openSession();
    evaluate(bash('git worktree add --no-track -b feat/foo ../wt-one origin/main', { stdout: "Preparing worktree (new branch 'feat/foo')" }));
    evaluate(bash('git worktree add -B feat/bar ../wt-two', { stdout: "Preparing worktree (resetting branch 'feat/bar')" }));
    assertArtifacts([['worktree', '../wt-one'], ['worktree', '../wt-two']]);
  });

  it('records nothing when the output shows a failure ("fatal:" or a line starting with "error:")', () => {
    openSession();
    evaluate(bash('git worktree add occupied-dir feat/x', {
      stdout: "Preparing worktree (checking out 'feat/x')",
      stderr: "fatal: 'occupied-dir' already exists",
    }));
    evaluate(bash('git worktree add ../wt-bad -x', { stderr: "error: unknown switch `x'" }));
    assertArtifacts([]);
  });

  it('records {type: branch, ref: <name>} for "git switch -c" and for "git checkout -b"', () => {
    openSession();
    evaluate(bash('git switch -c feat/bar', { stdout: "Switched to a new branch 'feat/bar'" }));
    evaluate(bash('git checkout -b feat/baz', { stdout: "Switched to a new branch 'feat/baz'" }));
    assertArtifacts([['branch', 'feat/bar'], ['branch', 'feat/baz']]);
  });

  it('records nothing when switching to a branch that exists, or when the output shows a failure', () => {
    openSession();
    evaluate(bash('git switch -c feat/old', { stderr: "fatal: a branch named 'feat/old' already exists" }));
    evaluate(bash('git checkout -b feat/old2', { stderr: "error: pathspec 'x' did not match" }));
    evaluate(bash('git switch main', { stdout: "Switched to branch 'main'" }));
    evaluate(bash('git checkout feat/x', { stdout: "Switched to branch 'feat/x'" }));
    assertArtifacts([]);
  });

  it('does not mistake a branch name containing "fatal" for a failure', () => {
    openSession();
    evaluate(bash('git switch -c feat/fatal-fix', { stdout: "Switched to a new branch 'feat/fatal-fix'" }));
    assertArtifacts([['branch', 'feat/fatal-fix']]);
  });

  it('records nothing for other commands, an empty command or a command that is not text', () => {
    openSession();
    evaluate(bash('git status'));
    evaluate(bash('ls -la'));
    evaluate(bash('git worktree list', { stdout: '/work/alpha  abc123 [main]' }));
    evaluate(bash('   '));
    evaluate({ session_id: SID, tool_name: 'Bash', tool_input: { command: 42 } });
    evaluate({ session_id: SID, tool_name: 'Bash', tool_input: {} });
    assertArtifacts([]);
  });
});

describe('artifacts-detect: what goes into the entry', () => {
  it('records the same worktree or branch once', () => {
    openSession();
    evaluate(bash('git switch -c feat/dup', { stdout: "Switched to a new branch 'feat/dup'" }));
    evaluate(bash('git switch -c feat/dup', { stdout: "Switched to a new branch 'feat/dup'" }));
    evaluate(bash('git worktree add ../wt-dup', { stdout: 'Preparing worktree' }));
    evaluate(bash('git worktree add ../wt-dup', { stdout: 'Preparing worktree' }));
    assertArtifacts([['branch', 'feat/dup'], ['worktree', '../wt-dup']]);
  });

  it('tells artifacts apart by type and ref together: one ref may be a branch and a worktree', () => {
    openSession();
    evaluate(bash('git switch -c shared', { stdout: "Switched to a new branch 'shared'" }));
    evaluate(bash('git worktree add shared', { stdout: 'Preparing worktree' }));
    assertArtifacts([['branch', 'shared'], ['worktree', 'shared']]);
  });

  it('appends in the order the calls were made', () => {
    openSession();
    evaluate(write('/repo/docs/ideas/idea-a.md'));
    evaluate(bash('git switch -c feat/a', { stdout: "Switched to a new branch 'feat/a'" }));
    evaluate(bash('glab mr create --fill', { stdout: `${MR_URL}\n` }));
    evaluate(write('/repo/docs/plans/plan-a.md'));
    assertArtifacts([['idea', 'idea-a'], ['branch', 'feat/a'], ['mr', MR_URL], ['plan', 'plan-a']]);
  });

  it('keeps the artifacts already in the entry and the other fields', () => {
    openSession(SID, { artifacts: [{ type: 'idea', ref: 'idea-old', at: '2026-01-01T00:00:01.000Z' }] });
    evaluate(bash('git switch -c feat/new', { stdout: "Switched to a new branch 'feat/new'" }));
    const entry = readEntry();
    assert.deepEqual(entry['artifacts'][0], { type: 'idea', ref: 'idea-old', at: '2026-01-01T00:00:01.000Z' });
    assert.deepEqual(
      { ...entry, artifacts: undefined },
      { sessionId: SID, pid: 4242, cwd: '/work/alpha', startedAt: '2026-01-01T00:00:00.000Z', status: 'open', artifacts: undefined },
    );
    assertArtifacts([['idea', 'idea-old'], ['branch', 'feat/new']]);
  });

  it('writes to the entry named after the sanitised session id', () => {
    openSession('team_a_b');
    evaluate({ ...write('/repo/docs/ideas/idea-k.md'), session_id: 'team/a b' });
    assert.deepEqual(readdirSync(dir), ['team_a_b.json']);
    assertArtifacts([['idea', 'idea-k']], 'team_a_b');
  });

  it('writes to the entry keyed on the parent process id when the payload has no session_id', () => {
    const key = String(process['ppid']);
    openSession(key);
    const { session_id: dropped, ...noId } = write('/repo/docs/ideas/idea-k.md');
    evaluate(noId);
    assertArtifacts([['idea', 'idea-k']], key);
  });

  it('creates no entry for a session that was never opened', () => {
    const v = evaluate(write('/repo/docs/ideas/idea-orphan.md'));
    assert.equal(v['block'], false);
    assert.deepEqual(readdirSync(dir), []);
  });

  it('leaves an unreadable entry as it is', () => {
    writeFileSync(entryFile(), 'not json{{{');
    evaluate(write('/repo/docs/ideas/idea-x.md'));
    assert.equal(readFileSync(entryFile(), 'utf8'), 'not json{{{');
  });

  it('leaves no temporary file behind', () => {
    openSession();
    evaluate(write('/repo/docs/ideas/idea-a.md'));
    evaluate(write('/repo/docs/ideas/idea-b.md'));
    assert.deepEqual(readdirSync(dir), [`${SID}.json`]);
  });
});

describe('artifacts-detect: never a gate, always fail-open', () => {
  it('always returns block: false, whatever the payload', () => {
    openSession();
    const payloads = [
      undefined, null, 'text', 42, [], {},
      { tool_name: 'Write' },
      { tool_name: 'Edit', tool_input: null },
      { tool_name: 'Bash', tool_input: {} },
      { tool_name: 'Bash', tool_input: { command: 'git switch -c x' }, tool_response: null },
      { tool_name: 'Bash', tool_input: { command: 'glab mr create' }, tool_response: 'text' },
    ];
    for (const payload of payloads) {
      let v;
      assert.doesNotThrow(() => { v = evaluate(payload); }, JSON.stringify(payload));
      assert.equal(v['block'], false, JSON.stringify(payload));
    }
  });

  it('does not throw when the folder cannot be created', () => {
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    process.env.MAGCC_SESSIONS_DIR = join(blocker, 'sessions');
    assert.doesNotThrow(() => evaluate(write('/repo/docs/ideas/idea-z.md')));
  });
});

describe('recordArtifact', () => {
  it('SY-14: normalises refs before deduplication and caps the list', () => {
    openSession();
    recordArtifact(SID, 'branch', ' feat/\u0007example ');
    recordArtifact(SID, 'branch', 'feat/?example');
    assertArtifacts([['branch', 'feat/?example']]);
    for (let n = 0; n < 110; n++) recordArtifact(SID, 'branch', `feat/example-${n}`);
    const { artifacts } = readEntry();
    assert.equal(artifacts.length, 100);
    assert.equal(artifacts.at(-1).ref, 'feat/example-109');
    assert.equal(readEntry().artifactsIncomplete, true);
  });

  it('SY-14: skips overlong URL candidates and keeps a subsequent request URL', () => {
    openSession();
    const longUrl = `https://forge.invalid/${'a'.repeat(2048)}/-/merge_requests/1`;
    evaluate(bash('glab mr create', { stdout: `${longUrl}\n${MR_URL}` }));
    assertArtifacts([['mr', MR_URL]]);
  });

  it('accepts exactly the five types idea, plan, mr, worktree and branch', () => {
    openSession();
    for (const type of ['idea', 'plan', 'mr', 'worktree', 'branch']) recordArtifact(SID, type, `${type}-ref`);
    assertArtifacts([['idea', 'idea-ref'], ['plan', 'plan-ref'], ['mr', 'mr-ref'], ['worktree', 'worktree-ref'], ['branch', 'branch-ref']]);
  });

  it('says nothing on stderr for a type of the vocabulary', () => {
    openSession();
    const r = runRecord('idea', 'idea-ok');
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assertArtifacts([['idea', 'idea-ok']]);
  });

  it('discards a type outside the vocabulary with a WARN on stderr that names it', () => {
    openSession();
    for (const type of ['commit', 'MR', 'Idea', '', 'pull-request']) {
      const r = runRecord(type, 'abc123');
      assert.equal(r.code, 0, JSON.stringify(type));
      assert.match(r.err, /WARN/, JSON.stringify(type));
      if (type !== '') assert.ok(r.err.includes(type), `the warning names ${type}: ${r.err}`);
    }
    assertArtifacts([]);
  });

  it('discards a type that is not even text, with a WARN', () => {
    openSession();
    const r = runRecord(42, 'abc123');
    assert.equal(r.code, 0);
    assert.match(r.err, /WARN/);
    assertArtifacts([]);
  });

  it('records nothing for a ref that is empty or not text', () => {
    openSession();
    recordArtifact(SID, 'idea', '');
    recordArtifact(SID, 'idea', undefined);
    recordArtifact(SID, 'idea', 12);
    assertArtifacts([]);
  });

  it('records the same type and ref once', () => {
    openSession();
    recordArtifact(SID, 'branch', 'feat/dup');
    recordArtifact(SID, 'branch', 'feat/dup');
    assertArtifacts([['branch', 'feat/dup']]);
  });

  it('stamps each artifact with the time it was recorded', () => {
    openSession();
    const before = new Date().getTime();
    recordArtifact(SID, 'plan', 'plan-t');
    const after = new Date().getTime();
    const stamp = new Date(readEntry()['artifacts'][0]['at']).getTime();
    assert.ok(stamp >= before - 1 && stamp <= after + 1, String(stamp));
  });
});

describe('artifacts-detect: entry point (what the harness runs)', () => {
  it('exits 0, prints nothing and records the artifact', () => {
    openSession();
    const r = runHook(JSON.stringify(write('/repo/docs/ideas/idea-main.md')));
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    assert.equal(r.err, '');
    assertArtifacts([['idea', 'idea-main']]);
  });

  it('records a pull request created with gh, end to end', () => {
    openSession();
    const r = runHook(JSON.stringify(bash('gh pr create --fill', { stdout: `${PR_URL}\n` })));
    assert.equal(r.code, 0);
    assertArtifacts([['mr', PR_URL]]);
  });

  it('exits 0 on stdin that is empty, not JSON, null or not an object', () => {
    openSession();
    for (const raw of ['', 'not json at all', '{"tool_name": ', 'null', '[]', '"text"', '42']) {
      const r = runHook(raw);
      assert.equal(r.code, 0, JSON.stringify(raw));
      assert.equal(r.out, '', JSON.stringify(raw));
    }
    assertArtifacts([]);
  });

  it('exits 0 and stays silent when the folder cannot be created', () => {
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const r = runHook(JSON.stringify(write('/repo/docs/ideas/idea-z.md')), { MAGCC_SESSIONS_DIR: join(blocker, 'sessions') });
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    assert.equal(r.err, '');
    assert.equal(existsSync(join(blocker, 'sessions')), false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('artifacts-detect: an artifacts field that is not a clean list', () => {
  const ideaWrite = () => write('/repo/docs/ideas/idea-fresh.md');

  it('starts a new one-element list when the field is a text', () => {
    openSession(SID, { artifacts: 'oops' });
    evaluate(ideaWrite());
    const { artifacts } = readEntry();
    assert.equal(Array.isArray(artifacts), true);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0]['type'], 'idea');
    assert.equal(artifacts[0]['ref'], 'idea-fresh');
  });

  it('starts a new one-element list when the field is an object', () => {
    openSession(SID, { artifacts: {} });
    evaluate(ideaWrite());
    assertArtifacts([['idea', 'idea-fresh']]);
    assert.equal(Array.isArray(readEntry().artifacts), true);
  });

  it('keeps a null element of the list and still appends the new artifact after it', () => {
    openSession(SID, { artifacts: [null] });
    evaluate(ideaWrite());
    const { artifacts } = readEntry();
    assert.equal(artifacts.length, 2);
    assert.equal(artifacts[0], null);
    assert.equal(artifacts[1]['type'], 'idea');
    assert.equal(artifacts[1]['ref'], 'idea-fresh');
  });
});

describe('artifacts-detect: fallback ref and the reach of the checks', () => {
  it('uses the whole command as the ref of a worktree when no path can be read', () => {
    openSession();
    evaluate(bash('git worktree add -b feat/x', { stdout: "Preparing worktree (new branch 'feat/x')" }));
    assertArtifacts([['worktree', 'git worktree add -b feat/x']]);
  });

  it('cuts the fallback ref at 200 characters', () => {
    openSession();
    evaluate(bash(`git worktree add -b ${'y'.repeat(300)}`, { stdout: 'Preparing worktree' }));
    const { artifacts } = readEntry();
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0]['ref'], `git worktree add -b ${'y'.repeat(180)}`);
    assert.equal(artifacts[0]['ref'].length, 200);
  });

  it('does not take an "error:" in the middle of a line for a failure', () => {
    openSession();
    evaluate(bash('git switch -c feat/mid', { stderr: 'note: no error: found' }));
    evaluate(bash('git worktree add ../wt-mid', { stdout: 'Preparing worktree (detached HEAD)\nsaw an error: nothing' }));
    assertArtifacts([['branch', 'feat/mid'], ['worktree', '../wt-mid']]);
  });

  it('still takes an "error:" at the start of a later line for a failure', () => {
    openSession();
    evaluate(bash('git switch -c feat/late', { stdout: 'Switched', stderr: 'warning: x\n  error: boom' }));
    assertArtifacts([]);
  });

  it('records no idea for a file whose name only ends like one (old-idea-x.md)', () => {
    openSession();
    evaluate(write('/repo/docs/ideas/old-idea-x.md'));
    evaluate(edit('/repo/docs/ideas/old-idea-x.md'));
    assertArtifacts([]);
  });

  it('records no plan for a file whose name only ends like one (old-plan-x.md)', () => {
    openSession();
    evaluate(write('/repo/docs/plans/old-plan-x.md'));
    evaluate(edit('/repo/docs/plans/old-plan-x.agent.md'));
    assertArtifacts([]);
  });
});
