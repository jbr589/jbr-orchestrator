// Judges of the questions that a session asks its human: the two hooks, the files they write, and `sessions.mjs questions`.
//
//   hook question-asked     setup/hooks/impl/question-asked.mjs     before the question tool runs (event pre-tool, capacity `ask-user`)
//   hook question-answered  setup/hooks/impl/question-answered.mjs  after it ran (event post-tool, capacity `ask-user`)
//   files                   <state>/questions/asked.jsonl and answered.jsonl (folder 0700, files 0600, append only)
//   command                 sessions.mjs questions [--all] [--json]    read only
//
// Both hooks are sensors: they exit 0 and print nothing on stdout whatever happens (unreadable input, an input of another shape, a
// write that fails). They are autonomous Node programs (imports of node: built-ins only) and target Claude Code only.
//
// Shapes read from the payload (the names of the question tool of the harness are never read: only the shape)
//   asked     tool_input.questions: a non-empty list of { header, question }, both non-empty text, else nothing is written.
//             The line: { ts, session_id, session_name, cwd, questions: [{ header, question }] }, each text at most 300 characters.
//   answered  tool_input.questions (with options) and tool_response.answers: an object { <question text>: <answer> }, one entry per
//             question. NEVER tool_input.answers (the caller can fill it in). Nothing is written when tool_response.is_error is true.
//             The line: { ts, session_id, session_name, cwd, questions: [{ header, question, answers: [labels], note }] }; the question
//             is at most 300 characters and the note at most 500; the note is the free text of the person (annotations, or the answer
//             itself when it is none of the options), else null. A multiple choice is split on the labels of the options (a label can
//             hold a comma).
//   cleaning  every text that is stored (questions, headers, answers, notes) loses secret tokens, e-mail addresses, home folder paths
//             and control characters before it is written.
//
// `questions` lists the questions of the sessions of the tool that are still waiting for an answer: a session that is open, is not the
// orchestrator, and has no answer line later than its question. With --all it also lists the answered ones. --json: a list of
// { name, session_id, header, ts, answered }. It writes nothing.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  HOME_PATH, MAIL, ROOT, SECRET, SID, at, castJournal, environment, jline, launchedLine, orchestratorLine, readJsonLines, runVerb, scratch,
  writeJournal,
} from './fixtures/messaging/kit.mjs';

const HOOKS = { asked: 'setup/hooks/impl/question-asked.mjs', answered: 'setup/hooks/impl/question-answered.mjs' };
const DESCRIPTORS = { asked: 'setup/hooks/question-asked.toml', answered: 'setup/hooks/question-answered.toml' };
const askedFile = (ctx) => join(ctx.state, 'questions', 'asked.jsonl');
const answeredFile = (ctx) => join(ctx.state, 'questions', 'answered.jsonl');
const mode = (path) => statSync(path).mode & 0o777;
const present = (relative) => {
  const file = join(ROOT, relative);
  if (!existsSync(file)) throw new Error(`ABSENT file ${relative}`);
  return file;
};

function runHook(ctx, which, payload, env = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const r = spawnSync(process.execPath, [present(HOOKS[which])], { input, encoding: 'utf8', env: environment(ctx, env), cwd: ctx.root, timeout: 20_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const quiet = (r, label = '') => {
  assert.equal(r.code, 0, `${label}: exit code (stderr: ${r.err})`);
  assert.equal(r.out, '', `${label}: nothing on stdout`);
};

const askedPayload = (extra = {}) => ({
  session_id: SID.s1, session_name: 'ONE', cwd: '/work/tree', hook_event_name: 'PreToolUse',
  tool_input: { questions: [{ header: 'Scope', question: 'Which target?', options: [{ label: 'A' }, { label: 'B' }] }] }, ...extra,
});
const QUESTIONS = [
  { header: 'Branch', question: 'Where to deliver?', options: [{ label: 'Branch A' }, { label: 'Branch B' }] },
  { header: 'Gates', question: 'Which gates?', multiSelect: true, options: [{ label: 'Tests, then build' }, { label: 'Parity' }] },
];
const answeredPayload = (response = {}, extra = {}) => ({
  session_id: SID.s1, session_name: 'ONE', cwd: '/work/tree', hook_event_name: 'PostToolUse',
  tool_input: { questions: QUESTIONS, answers: { 'Where to deliver?': 'forged by the caller' } },
  tool_response: { answers: { 'Where to deliver?': 'Branch A', 'Which gates?': 'Tests, then build, Parity' }, ...response }, ...extra,
});

describe('question hooks: the descriptors and the programs', () => {
  it('declares the two hooks on the capacity ask-user (no tool name), before and after the tool, for Claude Code only', () => {
    const asked = readFileSync(present(DESCRIPTORS.asked), 'utf8');
    const answered = readFileSync(present(DESCRIPTORS.answered), 'utf8');
    assert.match(asked, /^id\s*=\s*"question-asked"\s*$/m);
    assert.match(asked, /^event\s*=\s*"pre-tool"\s*$/m);
    assert.match(answered, /^id\s*=\s*"question-answered"\s*$/m);
    assert.match(answered, /^event\s*=\s*"post-tool"\s*$/m);
    for (const text of [asked, answered]) {
      assert.match(text, /^match\s*=\s*\["ask-user"\]\s*$/m);
      assert.match(text, /^targets\s*=\s*\["claude-code"\]\s*$/m);
      assert.match(text, /^impl\s*=\s*"impl\/question-(asked|answered)\.mjs"\s*$/m);
    }
  });

  it('is autonomous: each program imports node: built-ins only, never another file, and uses no require', () => {
    for (const which of ['asked', 'answered']) {
      const source = readFileSync(present(HOOKS[which]), 'utf8');
      const specifiers = [...source.matchAll(/(?:^|\n)\s*import\b[^'"\n]*?['"]([^'"]+)['"]/g)].map((m) => m[1]);
      assert.ok(specifiers.length > 0, `${which}: it imports something to write its file`);
      for (const specifier of specifiers) assert.match(specifier, /^node:/, `${which}: ${specifier}`);
      assert.equal(/\brequire\s*\(/.test(source), false);
    }
  });
});

describe('question hooks: the question that is asked', () => {
  it('appends one line per question, only the fields of the contract, texts cut to 300 characters, in a folder 0700 and a file 0600', (t) => {
    const ctx = scratch(t, 'q');
    const long = '\u{1F600}'.repeat(301);
    for (let i = 0; i < 2; i += 1) quiet(runHook(ctx, 'asked', askedPayload({ tool_input: { questions: [{ header: 'Scope', question: 'Which target?' }, { header: 'Length', question: long }] } })));
    const lines = readJsonLines(askedFile(ctx));
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(new Date(line.ts).toISOString(), line.ts);
      assert.deepEqual(
        { session_id: line.session_id, session_name: line.session_name, cwd: line.cwd, questions: line.questions },
        { session_id: SID.s1, session_name: 'ONE', cwd: '/work/tree', questions: [{ header: 'Scope', question: 'Which target?' }, { header: 'Length', question: '\u{1F600}'.repeat(300) }] },
      );
      assert.deepEqual(Object.keys(line).sort(), ['cwd', 'questions', 'session_id', 'session_name', 'ts']);
    }
    assert.equal(mode(join(ctx.state, 'questions')), 0o700);
    assert.equal(mode(askedFile(ctx)), 0o600);
  });

  it('removes secrets, e-mail addresses, home folder paths and control characters from the stored texts', (t) => {
    const ctx = scratch(t, 'q');
    quiet(runHook(ctx, 'asked', askedPayload({ tool_input: { questions: [{ header: `Key ${SECRET}`, question: `Mail ${MAIL} about ${HOME_PATH}\u0007\u001b[31m?` }] } })));
    const stored = readFileSync(askedFile(ctx), 'utf8');
    for (const leak of [SECRET, MAIL, HOME_PATH, HOME_PATH.split('/work')[0]]) assert.ok(!stored.includes(leak), `${leak} is not stored`);
    const [line] = readJsonLines(askedFile(ctx));
    assert.ok(!/[\u0000-\u001f\u007f]/.test(line.questions[0].question), 'no control character');
    assert.ok(line.questions[0].question.includes('about'), 'the words around stay');
  });

  it('exits 0 with nothing on stdout, and writes nothing, on input that is unreadable or of another shape, and when the file cannot be written', (t) => {
    const ctx = scratch(t, 'q');
    for (const input of ['{', '', '[]', {}, { tool_input: { questions: [{ header: 'Oops' }] } }, { tool_input: { questions: [] } }, { tool_input: {} }]) quiet(runHook(ctx, 'asked', input), JSON.stringify(input));
    assert.equal(existsSync(askedFile(ctx)), false);
    mkdirSync(join(ctx.state, 'questions'), { recursive: true });
    mkdirSync(askedFile(ctx));
    quiet(runHook(ctx, 'asked', askedPayload()), 'a file that is a folder');
  });
});

describe('question hooks: the answer that is given', () => {
  it('appends one line with the choices (a multiple choice split on the labels, a label may hold a comma) and never reads tool_input.answers', (t) => {
    const ctx = scratch(t, 'q');
    quiet(runHook(ctx, 'answered', answeredPayload()));
    const [line, ...others] = readJsonLines(answeredFile(ctx));
    assert.equal(others.length, 0);
    assert.deepEqual(
      { session_id: line.session_id, session_name: line.session_name, cwd: line.cwd, questions: line.questions },
      {
        session_id: SID.s1, session_name: 'ONE', cwd: '/work/tree',
        questions: [
          { header: 'Branch', question: 'Where to deliver?', answers: ['Branch A'], note: null },
          { header: 'Gates', question: 'Which gates?', answers: ['Tests, then build', 'Parity'], note: null },
        ],
      },
    );
    assert.equal(new Date(line.ts).toISOString(), line.ts);
    assert.ok(!readFileSync(answeredFile(ctx), 'utf8').includes('forged'));
    assert.equal(mode(answeredFile(ctx)), 0o600);
    assert.equal(mode(join(ctx.state, 'questions')), 0o700);
  });

  it('keeps the free text of the person as the note (annotations, or an answer that is no option), cut to 500 characters, cleaned', (t) => {
    const ctx = scratch(t, 'q');
    const annotations = { 'Where to deliver?': { notes: `after the build, ask ${MAIL} ${'x'.repeat(600)}` } };
    quiet(runHook(ctx, 'answered', answeredPayload({ annotations })));
    quiet(runHook(ctx, 'answered', answeredPayload({ answers: { 'Where to deliver?': `somewhere under ${HOME_PATH} with ${SECRET}`, 'Which gates?': 'Parity' } })));
    const [annotated, other] = readJsonLines(answeredFile(ctx));
    assert.equal(annotated.questions[0].note.length <= 500, true);
    assert.ok(annotated.questions[0].note.startsWith('after the build, ask '));
    assert.deepEqual(other.questions[0].answers, [], 'an answer that is no option is no choice');
    const stored = readFileSync(answeredFile(ctx), 'utf8');
    for (const leak of [MAIL, SECRET, HOME_PATH]) assert.ok(!stored.includes(leak), `${leak} is not stored`);
    assert.ok(other.questions[0].note.includes('somewhere under'));
  });

  it('writes nothing when the call failed, when the answers are missing, one per question is not given, or only tool_input.answers is there', (t) => {
    const ctx = scratch(t, 'q');
    quiet(runHook(ctx, 'answered', answeredPayload({ is_error: true })), 'is_error');
    quiet(runHook(ctx, 'answered', answeredPayload({ answers: undefined })), 'no answers');
    quiet(runHook(ctx, 'answered', answeredPayload({ answers: { 'Where to deliver?': 'Branch A' } })), 'one answer for two questions');
    quiet(runHook(ctx, 'answered', answeredPayload({ answers: [] })), 'answers is a list');
    quiet(runHook(ctx, 'answered', '{'), 'unreadable');
    quiet(runHook(ctx, 'answered', {}), 'empty');
    assert.equal(existsSync(answeredFile(ctx)), false);
  });
});

describe('questions: the command', () => {
  const asked = (sessionId, name, minutesAgo, header) => ({ ts: at(minutesAgo), session_id: sessionId, session_name: name, cwd: '/work', questions: [{ header, question: `${header}?` }] });
  const answeredLine = (sessionId, minutesAgo) => ({ ts: at(minutesAgo), session_id: sessionId, session_name: 'x', cwd: '/work', questions: [{ header: 'h', question: 'q?', answers: ['A'], note: null }] });
  const writeLines = (file, lines) => {
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', { mode: 0o600 });
  };
  const setup = (t) => {
    const ctx = scratch(t, 'q');
    castJournal(ctx);
    writeLines(askedFile(ctx), [
      asked(SID.s1, 'ONE', 10, 'Scope'),
      asked(SID.s2, 'TWO', 30, 'Target'),
      asked(SID.s4, 'FOUR', 20, 'Closed'),
      asked(SID.orch, 'ORCH-MAIN', 15, 'Orchestrator'),
      asked(SID.stranger, 'STRANGER', 12, 'Unknown'),
    ]);
    writeLines(answeredFile(ctx), [answeredLine(SID.s2, 20), answeredLine(SID.s1, 40)]);
    return ctx;
  };
  const tree = (root) => (existsSync(root) ? readdirSync(root, { recursive: true }).sort().map((entry) => `${entry}:${statSync(join(root, entry)).isFile() ? readFileSync(join(root, entry), 'utf8') : ''}`) : []);

  it('lists the pending questions of the open sessions of the tool: not an answered one, not a closed session, not the orchestrator, not a stranger', (t) => {
    const ctx = setup(t);
    const r = runVerb(ctx, ['questions', '--json']);
    assert.equal(r.code, 0, r.err);
    const list = JSON.parse(r.out);
    assert.deepEqual(list.map((q) => [q.name, q.header, q.session_id, q.answered]), [['ONE', 'Scope', SID.s1, false]]);
    const text = runVerb(ctx, ['questions']);
    assert.equal(text.code, 0, text.err);
    assert.ok(text.out.includes('ONE') && text.out.includes('Scope'));
    for (const hidden of ['TWO', 'FOUR', 'Orchestrator', 'Unknown']) assert.ok(!text.out.includes(hidden), `${hidden} is not pending`);
  });

  it('adds the answered questions of those sessions with --all, marked answered', (t) => {
    const ctx = setup(t);
    const r = runVerb(ctx, ['questions', '--all', '--json']);
    assert.equal(r.code, 0, r.err);
    const list = JSON.parse(r.out);
    assert.deepEqual(list.map((q) => [q.name, q.answered]).sort(), [['ONE', false], ['TWO', true]]);
    assert.ok(list.every((q) => typeof q.ts === 'string' && !Number.isNaN(Date.parse(q.ts))));
  });

  it('says so when nothing is pending (exit 0), and never writes anything: the state and the registry are the same after', (t) => {
    const ctx = setup(t);
    const before = [tree(ctx.state), tree(ctx.registry)];
    assert.equal(runVerb(ctx, ['questions']).code, 0);
    assert.equal(runVerb(ctx, ['questions', '--all', '--json']).code, 0);
    assert.deepEqual([tree(ctx.state), tree(ctx.registry)], before);
    writeJournal(ctx, [orchestratorLine(), launchedLine('ONE', SID.s1, 1), jline('closed', { name: 'ONE', sessionId: SID.s1 })]);
    const none = runVerb(ctx, ['questions', '--json']);
    assert.equal(none.code, 0, none.err);
    assert.deepEqual(JSON.parse(none.out), []);
  });
});
