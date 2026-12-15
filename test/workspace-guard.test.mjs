// Judges of the workspace guard (setup/hooks/impl/workspace-guard.mjs): the rules that decide
// a verdict, driven through the pure `evaluate(payload, ctx)`.
//
// `ctx = { sharedCheckout, home, currentBranch, hasBranch, redirected, config }`, where `config`
// is a validated configuration object or `undefined`. Rules:
//   - always active: force push (R5), commit or push on main or master (R6), a git redirection
//     through GIT_DIR / GIT_WORK_TREE;
//   - active in a shared checkout only (`ctx.sharedCheckout === true`): a git mutation without an
//     explicit absolute target (R1), a forge mutation without `-R` / `--repo` (R2);
//   - active only when `config.worktreeRoot` is set: `git worktree add` must land under
//     `<home>/<worktreeRoot>/` (R3).
// There is no rule for the `EnterWorktree` tool: the matcher of the emitted hook only selects the
// shell tool, so that tool never reaches the guard.
//
// The configuration contract (parse table, path resolution) is judged in
// workspace-guard-config.test.mjs, and `main()` in subprocesses there too. Every command below is
// a string handed to `evaluate`; none is ever run.
//
// Tests are named after what they pin; the expected verdicts are written out literally.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as guard from '../setup/hooks/impl/workspace-guard.mjs';

const HOOK = fileURLToPath(new URL('../setup/hooks/impl/workspace-guard.mjs', import.meta.url));
const HOME = '/users/u';
const CWD = '/work/shared';
const CONFIG = {
  forgeHost: 'example.com',
  forgeGroup: 'acme',
  sharedCheckout: 'the shared checkout of acme',
  worktreeRoot: 'work/trees',
};

const SHARED = { sharedCheckout: true, home: HOME, currentBranch: 'feat/x' };
const WORKTREE = { sharedCheckout: false, home: HOME, currentBranch: 'feat/x' };
const SHARED_CONFIGURED = { ...SHARED, config: CONFIG };
const WORKTREE_CONFIGURED = { ...WORKTREE, config: CONFIG };

const sh = (command, cwd = CWD) => ({ tool_name: 'Bash', tool_input: { command }, cwd });
const verdict = (command, ctx) => guard.evaluate(sh(command), ctx);

function blocked(command, ctx) {
  const v = verdict(command, ctx);
  assert.equal(v.block, true, `should block: ${command}`);
  assert.equal(typeof v.message, 'string');
  return v;
}

function allowed(command, ctx) {
  assert.deepEqual(verdict(command, ctx), { block: false }, `should allow: ${command}`);
}

/** One test per case so that a failure names the command. */
function table(cases, ctx, { blockedLabel = 'blocks', allowedLabel = 'allows' } = {}) {
  for (const [command, isBlocked] of cases) {
    it(`${isBlocked ? blockedLabel : allowedLabel} ${JSON.stringify(command)}`, () => {
      if (isBlocked) blocked(command, ctx);
      else allowed(command, ctx);
    });
  }
}

// ---------------------------------------------------------------------------------------------
describe('workspace-guard module surface', () => {
  for (const name of ['evaluate', 'parseGuardConfig', 'resolveConfigPath', 'main']) {
    it(`exports ${name} as a function`, () => {
      assert.equal(typeof guard[name], 'function', `${name} is exported`);
    });
  }

  it('evaluates a payload without any context', () => {
    assert.deepEqual(guard.evaluate(sh('git status')), { block: false });
    assert.equal(guard.evaluate(sh('git push --force origin feat/x')).block, true);
  });
});

// ---------------------------------------------------------------------------------------------
// 1.1 Rules that are already public: they must hold in every mode, with or without configuration.
describe('rules active in every mode', () => {
  const MODES = [
    ['a linked worktree', WORKTREE],
    ['a shared checkout', SHARED],
    ['a shared checkout with a configuration', SHARED_CONFIGURED],
    ['a linked worktree with a configuration', WORKTREE_CONFIGURED],
  ];

  for (const [label, ctx] of MODES) {
    describe(`in ${label}`, () => {
      const FORCE = [
        'git -C /w push --force origin feat/x',
        'git -C /w push -f origin feat/x',
        'git -C /w push origin feat/x --force',
        'git -C /w push --force-with-lease origin feat/x',
        'git -C /w push --force-with-lease=feat/x:abc123 origin feat/x',
        'git -C /w push --force-if-includes origin feat/x',
        'git -C /w push -fu origin feat/x',
        'git -C /w push -uf origin feat/x',
        'git -C /w push origin +feat/x',
        'git -C /w push origin +HEAD:feat/x',
        'git -C /w push --mirror origin',
        'cd /w && git push -f origin feat/x',
        'bash -c "git -C /w push --force origin feat/x"',
        'env GIT_TRACE=1 git -C /w push -f origin feat/x',
      ];
      for (const command of FORCE) {
        it(`blocks the force push ${JSON.stringify(command)}`, () => {
          const v = blocked(command, ctx);
          assert.match(v.message, /WORKSPACE GUARD/);
          assert.match(v.message, /force/i);
          assert.ok(v.message.includes(command), 'the message quotes the command');
        });
      }

      const PROTECTED_TARGETS = [
        'git -C /w push origin main',
        'git -C /w push origin master',
        'git -C /w push -u origin main',
        'git -C /w push origin HEAD:main',
        'git -C /w push origin HEAD:refs/heads/master',
        'git -C /w push origin feat/x:main',
      ];
      for (const command of PROTECTED_TARGETS) {
        it(`blocks the push to a protected branch ${JSON.stringify(command)}`, () => {
          const v = blocked(command, ctx);
          assert.match(v.message, /main or master/);
        });
      }

      it('blocks a commit or a bare push while HEAD is on main or master', () => {
        for (const currentBranch of ['main', 'master']) {
          const onProtected = { ...ctx, currentBranch };
          blocked('git -C /w commit -m x', onProtected);
          blocked('git -C /w push', onProtected);
          blocked('git -C /w push origin HEAD', onProtected);
        }
      });

      it('resolves the branch of the directory the command runs in', () => {
        const byDir = { ...ctx, currentBranch: (dir) => (dir === '/w-main' ? 'main' : 'feat/x') };
        blocked('git -C /w-main commit -m x', byDir);
        blocked('cd /w-main && git commit -m x', byDir);
        allowed('git -C /w commit -m x', byDir);
      });

      it('lets a feature branch commit and push through', () => {
        allowed('git -C /w commit -m x', ctx);
        allowed('git -C /w push origin feat/x', ctx);
        allowed('git -C /w push -u origin feat/x', ctx);
        allowed('git -C /w push --follow-tags origin feat/x', ctx);
        allowed('git -C /w push origin feat/main', ctx);
      });

      it('refuses an implicit target when the current branch is unknown', () => {
        blocked('git -C /w commit -m x', { ...ctx, currentBranch: undefined });
        blocked('git -C /w push', { ...ctx, currentBranch: undefined });
      });

      it('blocks a mutation under an inherited GIT_DIR or GIT_WORK_TREE', () => {
        const v = blocked('git -C /w commit -m x', { ...ctx, redirected: true });
        assert.match(v.message, /redirect/);
        allowed('git -C /w status', { ...ctx, redirected: true });
      });

      it('blocks a mutation redirected on the command line, not a read', () => {
        for (const prefix of ['GIT_DIR=/meta git', 'env GIT_WORK_TREE=/tree git', 'git --git-dir=/meta', 'git --work-tree /tree']) {
          assert.match(blocked(`${prefix} commit -m x`, ctx).message, /redirect/, prefix);
          allowed(`${prefix} status`, ctx);
        }
      });

      it('blocks an alias declared on the command line, not a plain config option', () => {
        assert.match(blocked('git -C /w -c alias.commitx=commit commitx -m x', ctx).message, /alias/);
        allowed('git -C /w -c alias.statusx=status status', ctx);
      });

      it('blocks a push whose target needs shell expansion', () => {
        assert.match(blocked('git -C /w push origin "$branch"', ctx).message, /expansion/);
        allowed("git -C /w push origin 'feat/$literal'", ctx);
      });

      it('ignores text that only mentions a forbidden command', () => {
        allowed('echo "git push --force origin main"', ctx);
        allowed('git -C /w commit -m "explain why git push --force is blocked"', ctx);
        allowed('rm -f build.log', ctx);
      });
    });
  }

  it('follows a checkout or switch earlier in the command line', () => {
    const onMain = { ...WORKTREE, currentBranch: 'main' };
    allowed('git -C /w checkout -b feat/y && git -C /w commit -m x', onMain);
    allowed('git -C /w switch -c feat/y && git -C /w commit -m x', onMain);
    blocked('git -C /w switch master && git -C /w commit -m x', WORKTREE);
  });

  it('inspects the shell tools only', () => {
    for (const tool_name of ['Bash', 'bash', 'shell', 'SHELL']) {
      assert.equal(guard.evaluate({ tool_name, tool_input: { command: 'git push -f' } }, WORKTREE).block, true, tool_name);
    }
    for (const tool_name of ['Write', 'Edit', 'Read', 'Agent']) {
      assert.deepEqual(guard.evaluate({ tool_name, tool_input: { command: 'git push -f' } }, WORKTREE), { block: false }, tool_name);
    }
  });

  it('lets a payload without a command through, whatever it holds', () => {
    for (const payload of [undefined, null, 'x', 5, [], {}, { tool_input: null }, { tool_input: { command: '' } }, { tool_input: { command: 42 } }]) {
      assert.deepEqual(guard.evaluate(payload, SHARED), { block: false }, JSON.stringify(payload));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// 1.2 R1: a git mutation from a shared checkout needs an explicit absolute target.
describe('R1: explicit git target in a shared checkout', () => {
  describe('bare mutations are blocked', () => {
    table([
      ['git commit -m x', true],
      ['git checkout -b x', true],
      ['git switch -c x', true],
      ['git push', true],
      ['git push origin feat/x', true],
      ['git pull', true],
      ['git add .', true],
      ['git merge origin/x', true],
      ['git rebase origin/x', true],
      ['git reset --hard', true],
      ['git cherry-pick abc123', true],
      ['git restore notes', true],
      ['git stash', true],
      ['git stash pop', true],
      ['git branch -d x', true],
      ['git branch x', true],
      ['git worktree remove x', true],
      ['git config core.pager x', true],
      ['git remote add x url', true],
      ['git tag v1', true],
    ], SHARED);

    it('treats an unknown sub-command as a mutation', () => {
      blocked('git frobnicate', SHARED);
      blocked('git frobnicate --list', SHARED);
    });

    it('names the rule and the way out', () => {
      const v = blocked('git commit -m x', SHARED);
      assert.match(v.message, /\(R1\)/);
      assert.match(v.message, /git -C/);
    });

    it('applies to every mutation of a chain, not only the first', () => {
      blocked('git status && git commit -m x', SHARED);
      blocked('git -C /abs status && git commit -m x', SHARED);
    });
  });

  describe('a read-only sub-command needs no target', () => {
    table([
      ['git status', false],
      ['git log --oneline', false],
      ['git diff HEAD', false],
      ['git show HEAD', false],
      ['git rev-parse HEAD', false],
      ['git fetch origin', false],
      ['git ls-files', false],
      ['git blame notes', false],
      ['git stash list', false],
      ['git stash show', false],
      ['git config --get core.pager', false],
      ['git remote -v', false],
      ['git branch', false],
      ['git branch --show-current', false],
      ['git branch --contains abc123', false],
      ['git tag', false],
      ['git tag -l', false],
      ['git worktree list', false],
    ], SHARED);

    it('does not let a mutation hide behind a read-only sub-command name', () => {
      blocked('git branch -d x', SHARED);
      blocked('git config core.pager x', SHARED);
      blocked('git stash drop', SHARED);
      blocked('git worktree prune', SHARED);
      blocked('git tag -d v1', SHARED);
    });
  });

  describe('an explicit absolute target admits the mutation', () => {
    table([
      ['git -C /abs commit -m x', false],
      ['git -C /abs/sub add .', false],
      ['git -C /abs push origin feat/x', false],
      ['git -C /abs checkout -b feat/y', false],
      ['cd /abs && git commit -m x', false],
      ['cd /abs && git add . && git commit -m x', false],
      ['bash -c "cd /abs && git commit -m x"', false],
      ['timeout 10 git -C /abs commit -m x', false],
      ['env LANG=C git -C /abs commit -m x', false],
    ], SHARED);
  });

  describe('a target that is not absolute does not count', () => {
    table([
      ['git -C . commit -m x', true],
      ['git -C ./x commit -m x', true],
      ['git -C ../x commit -m x', true],
      ['git -C x commit -m x', true],
      ['git -C "" commit -m x', true],
      ['git -c core.pager=x commit -m x', true],
      ['git --no-pager commit -m x', true],
      ['cd x && git commit -m x', true],
      ['cd ../x && git commit -m x', true],
      ['cd . && git commit -m x', true],
    ], SHARED);
  });

  describe('only an unbroken chain of "&&" keeps the directory change armed', () => {
    table([
      ['cd /abs; git commit -m x', true],
      ['cd /abs || true && git commit -m x', true],
      ['cd /abs & git commit -m x', true],
      ['cd /abs\ngit commit -m x', true],
      ['git commit -m x && cd /abs', true],
      ['cd /abs && git status; git commit -m x', true],
    ], SHARED);
  });

  describe('the target is looked for inside wrappers and nested commands', () => {
    table([
      ['env git commit -m x', true],
      ['command git commit -m x', true],
      ['sudo git commit -m x', true],
      ['time git commit -m x', true],
      ['nohup git commit -m x', true],
      ['timeout 10 git commit -m x', true],
      ['nice -n 5 git commit -m x', true],
      ['echo x | xargs git commit -m', true],
      ['bash -c "git commit -m x"', true],
      ["bash -lc 'git commit -m x'", true],
      ['sh -c "git commit -m x"', true],
      ['( git commit -m x )', true],
      ['{ git commit -m x; }', true],
      ['if git commit -m x; then echo ok; fi', true],
      ['echo $(git commit -m x)', true],
      ['echo `git commit -m x`', true],
      ['eval "git commit -m x"', true],
    ], SHARED);

    table([
      ['echo $(git rev-parse HEAD)', false],
      ['eval "echo hi"', false],
      ['echo "git commit -m x"', false],
      ["echo 'git push'", false],
      ['git -C /abs commit -F - <<EOF\nmessage\ngit push --force\nEOF', false],
    ], SHARED);

    it('does not read the body of a heredoc as commands', () => {
      allowed('git -C /abs commit -F - <<EOF\ngit push --force origin main\nEOF', WORKTREE);
      blocked('git commit -F - <<EOF\nmessage\nEOF', SHARED);
    });
  });

  describe('forms that hide the command word are blocked, not guessed', () => {
    table([
      ['GIT=git; $GIT commit -m x', true],
      ['echo "git commit -m x" | sh', true],
      ['bash <<< "git commit -m x"', true],
    ], SHARED);

    it('lets a pipe into a shell through when no forge command appears in it', () => {
      allowed('echo hi | sh', SHARED);
    });

    it('does not apply to a linked worktree', () => {
      allowed('GIT=git; $GIT commit -m x', WORKTREE);
      allowed('echo "git commit -m x" | sh', WORKTREE);
    });
  });

  describe('a redirection of the repository is refused for any mutation', () => {
    it('blocks a mutation even when the target is explicit', () => {
      blocked('git -C /abs --git-dir=/meta add .', SHARED);
      blocked('GIT_WORK_TREE=/tree git -C /abs add .', SHARED);
    });

    it('lets a read through', () => {
      allowed('git --git-dir=/meta status', SHARED);
    });
  });

  describe('a linked worktree is not concerned', () => {
    table([
      ['git commit -m x', false],
      ['git add .', false],
      ['git checkout -b x', false],
      ['git pull', false],
      ['git frobnicate', false],
      ['git stash', false],
    ], WORKTREE);

    it('treats a missing sharedCheckout flag as no shared checkout', () => {
      allowed('git add .', { home: HOME, currentBranch: 'feat/x' });
    });
  });

  describe('messages', () => {
    it('stays neutral without a configuration', () => {
      const v = blocked('git add .', SHARED);
      assert.match(v.message, /\(R1\)/);
      assert.ok(!v.message.includes('example.com'));
      assert.ok(!v.message.includes('acme'));
    });

    it('carries the shared-checkout text of the configuration', () => {
      const v = blocked('git add .', SHARED_CONFIGURED);
      assert.match(v.message, /\(R1\)/);
      assert.ok(v.message.includes('the shared checkout of acme'), v.message);
    });

    it('stays active when the configuration is present but empty', () => {
      blocked('git add .', { ...SHARED, config: {} });
    });
  });
});

// ---------------------------------------------------------------------------------------------
// 1.2 R2: a forge mutation from a shared checkout needs an explicit repository.
describe('R2: explicit repository for glab and gh in a shared checkout', () => {
  describe('a mutation without -R or --repo is blocked', () => {
    table([
      ['glab mr merge 12', true],
      ['glab mr create --fill', true],
      ['glab mr close 12', true],
      ['glab issue close 3', true],
      ['glab issue create --title t', true],
      ['glab ci run', true],
      ['glab release create v1', true],
      ['glab api -X PUT projects/1', true],
      ['glab api --method=DELETE projects/1', true],
      ['glab api projects/1/merge_requests -f state_event=close', true],
      ['gh pr merge 1', true],
      ['gh pr create --fill', true],
      ['gh issue close 3', true],
      ['gh api -X POST repos/acme/x/issues', true],
      ['bash -c "glab mr merge 12"', true],
      ['echo $(glab mr merge 12)', true],
      ['timeout 10 glab mr merge 12', true],
      ['git -C /abs status && glab mr merge 12', true],
    ], SHARED);
  });

  describe('an explicit repository admits it', () => {
    table([
      ['glab mr merge 12 -R example.com/acme/proj', false],
      ['glab -R example.com/acme/proj mr merge 12', false],
      ['glab mr merge 12 --repo=example.com/acme/proj', false],
      ['glab mr merge 12 --repo example.com/acme/proj', false],
      ['glab api -X PUT projects/1 -R example.com/acme/proj', false],
      ['gh pr merge 1 -R acme/proj', false],
      ['gh pr merge 1 --repo acme/proj', false],
    ], SHARED);
  });

  describe('reads and text are not mutations', () => {
    table([
      ['glab mr list', false],
      ['glab mr view 12', false],
      ['glab issue list', false],
      ['glab api projects/1', false],
      ['glab auth status', false],
      ['gh pr list', false],
      ['gh pr view 1', false],
      ['echo "glab mr merge 12"', false],
    ], SHARED);
  });

  describe('a linked worktree is not concerned', () => {
    table([
      ['glab mr merge 12', false],
      ['gh pr merge 1', false],
      ['glab api -X PUT projects/1', false],
    ], WORKTREE);
  });

  describe('messages', () => {
    it('stays neutral without a configuration', () => {
      const v = blocked('glab mr merge 12', SHARED);
      assert.match(v.message, /\(R2\)/);
      assert.match(v.message, /-R/);
      assert.ok(!v.message.includes('example.com'));
      assert.ok(!v.message.includes('acme'));
      assert.ok(!/-R \S+\/\S+\/<project>/.test(v.message), 'no host/group/project template without a configuration');
    });

    it('spells the repository from the configuration', () => {
      const v = blocked('glab mr merge 12', SHARED_CONFIGURED);
      assert.match(v.message, /\(R2\)/);
      assert.ok(v.message.includes('-R example.com/acme/<project>'), v.message);
    });

    it('names the rule for gh as well', () => {
      assert.match(blocked('gh pr merge 1', SHARED).message, /\(R2\)/);
      assert.match(blocked('gh pr merge 1', SHARED_CONFIGURED).message, /\(R2\)/);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// 1.3 R3: worktrees are created under <home>/<worktreeRoot>/ when the configuration says so.
describe('R3: worktree convention', () => {
  const ADD = 'git worktree add';

  describe('without a worktreeRoot the rule is inactive', () => {
    const NO_ROOT = [
      ['no configuration', WORKTREE],
      ['an empty configuration', { ...WORKTREE, config: {} }],
      ['a configuration without worktreeRoot', { ...WORKTREE, config: { forgeHost: 'example.com', forgeGroup: 'acme' } }],
    ];
    for (const [label, ctx] of NO_ROOT) {
      it(`allows any path with ${label}`, () => {
        allowed(`${ADD} /tmp/x`, ctx);
        allowed(`${ADD} ../x`, ctx);
        allowed(`${ADD} .claude/worktrees/x`, ctx);
        allowed(`${ADD} /users/u/anything/x -b b origin/main`, ctx);
      });
    }

    it('allows any path in a shared checkout when the target is explicit', () => {
      allowed('git -C /abs worktree add /tmp/x', SHARED);
      allowed('git -C /abs worktree add /tmp/x', { ...SHARED, config: { forgeHost: 'example.com' } });
    });
  });

  describe('with a worktreeRoot, a path under <home>/<worktreeRoot>/ is admitted', () => {
    table([
      [`${ADD} /users/u/work/trees/proj-x -b feat/y origin/main`, false],
      [`${ADD} --no-track /users/u/work/trees/proj-x -b feat/y origin/main`, false],
      [`${ADD} -b feat/y /users/u/work/trees/proj-x origin/main`, false],
      [`${ADD} ~/work/trees/proj-x -b feat/y`, false],
      [`${ADD} $HOME/work/trees/proj-x -b feat/y`, false],
      [`${ADD} \${HOME}/work/trees/proj-x -b feat/y`, false],
      [`${ADD} /users/u/work/trees/a/b`, false],
      [`git -C /abs worktree add /users/u/work/trees/proj-x -b feat/y`, false],
      [`git worktree list`, false],
      [`git -C /abs commit -m "note: worktree add later"`, false],
      [`echo "git worktree add /tmp/x"`, false],
    ], WORKTREE_CONFIGURED);
  });

  describe('with a worktreeRoot, anything else is blocked', () => {
    table([
      [`${ADD} /tmp/x`, true],
      [`${ADD} /users/u/other/x`, true],
      [`${ADD} /users/u/work/treesx/y`, true],
      [`${ADD} /users/u/work/trees`, true],
      [`${ADD} /users/u/work/trees/../x`, true],
      [`${ADD} /users/v/work/trees/x`, true],
      [`${ADD} ../wt-x -b feat/y origin/main`, true],
      [`${ADD} wt-x`, true],
      [`${ADD} .claude/worktrees/x`, true],
      [`${ADD} /users/u/.claude/worktrees/x`, true],
      [`${ADD} /users/u/work/trees/.claude/worktrees/x`, true],
      [`${ADD} $WT/x`, true],
      [`${ADD} $HOMEX/work/trees/x`, true],
      [`${ADD} --no-track /tmp/x -b feat/y origin/main`, true],
      [`git -C /abs worktree add /tmp/x`, true],
      [`git -c core.editor=true worktree add /tmp/x`, true],
      [`cd /abs && git worktree add /tmp/x`, true],
      [`bash -c "git worktree add /tmp/x"`, true],
      [`git worktree add /tmp/x && git commit -m x`, true],
    ], WORKTREE_CONFIGURED);

    it('applies in a shared checkout too', () => {
      blocked('git -C /abs worktree add /tmp/x', SHARED_CONFIGURED);
      allowed('git -C /abs worktree add /users/u/work/trees/x', SHARED_CONFIGURED);
    });

    it('names the rule and the configured root', () => {
      const v = blocked(`${ADD} /tmp/x`, WORKTREE_CONFIGURED);
      assert.match(v.message, /\(R3\)/);
      assert.ok(v.message.includes('work/trees'), v.message);
    });

    it('names the rule for a path that cannot be resolved', () => {
      assert.match(blocked(`${ADD} $WT/x`, WORKTREE_CONFIGURED).message, /\(R3\)/);
    });
  });

  describe('a change of worktreeRoot moves the convention', () => {
    const oldRoot = { ...WORKTREE, config: { worktreeRoot: 'old/root' } };
    const newRoot = { ...WORKTREE, config: { worktreeRoot: 'new/root' } };

    it('blocks the old root and admits the new one', () => {
      blocked(`${ADD} /users/u/old/root/x`, newRoot);
      allowed(`${ADD} /users/u/new/root/x`, newRoot);
    });

    it('does the reverse when the value changes back', () => {
      blocked(`${ADD} /users/u/new/root/x`, oldRoot);
      allowed(`${ADD} /users/u/old/root/x`, oldRoot);
    });

    it('follows the home directory of the context', () => {
      const elsewhere = { ...newRoot, home: '/users/v' };
      allowed(`${ADD} /users/v/new/root/x`, elsewhere);
      blocked(`${ADD} /users/u/new/root/x`, elsewhere);
    });

    it('admits a single-segment root', () => {
      const single = { ...WORKTREE, config: { worktreeRoot: 'wt' } };
      allowed(`${ADD} /users/u/wt/x`, single);
      blocked(`${ADD} /users/u/elsewhere/x`, single);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// 1.4 There is no rule for the EnterWorktree tool in this guard.
describe('EnterWorktree', () => {
  it('is not judged: the verdict is a plain admission in every mode', () => {
    for (const ctx of [SHARED, WORKTREE, SHARED_CONFIGURED, WORKTREE_CONFIGURED]) {
      assert.deepEqual(guard.evaluate({ tool_name: 'EnterWorktree', tool_input: {} }, ctx), { block: false });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// 1.7 Neutrality: nothing belonging to a particular workstation or forge appears in the hooks.
// The markers are assembled from fragments so that this file does not carry them itself.
describe('neutrality of the hooks', () => {
  const MARKERS = [
    ['jb', 'raga'].join(''),
    ['/ho', 'me/'].join(''),
    ['~/', 'dev'].join(''),
    ['git', 'lab', '.com'].join('').replace('.', '\\.'),
  ];
  const marker = new RegExp(MARKERS.join('|'));
  const hooksDir = fileURLToPath(new URL('../setup/hooks', import.meta.url));

  function filesUnder(dir) {
    return readdirSync(dir, { recursive: true })
      .map((entry) => join(dir, String(entry)))
      .filter((path) => statSync(path).isFile());
  }

  it('recognises each marker (the matcher is not empty)', () => {
    for (const text of ['at ' + ['jb', 'raga'].join(''), ['/ho', 'me/'].join('') + 'u', ['~/', 'dev'].join('') + '/x', ['git', 'lab', '.com'].join('')]) {
      assert.ok(marker.test(text), text);
    }
    assert.ok(!marker.test('example.com and /users/u and acme'));
  });

  it('scans the guard and its sibling hooks', () => {
    const files = filesUnder(hooksDir);
    assert.ok(files.some((path) => path.endsWith('workspace-guard.mjs')));
    assert.ok(files.some((path) => path.endsWith('workspace-guard.toml')));
  });

  it('finds no marker under setup/hooks', () => {
    const hits = [];
    for (const path of filesUnder(hooksDir)) {
      readFileSync(path, 'utf8').split('\n').forEach((line, index) => {
        if (marker.test(line)) hits.push(`${path.slice(hooksDir.length + 1)}:${index + 1}`);
      });
    }
    assert.deepEqual(hits, []);
  });
});

// ---------------------------------------------------------------------------------------------
// Reinforcement batch 2: branch tracking, unknown directories, internal errors, forge groups.
describe('branch tracking through checkout and switch (reinforcement)', () => {
  const onFeature = WORKTREE; // current branch: feat/x
  const onMain = { ...WORKTREE, currentBranch: 'main' };

  it('follows the forced creation forms -B and -C to a protected branch', () => {
    blocked('git checkout -B main origin/main && git commit -m x', onFeature);
    blocked('git switch -C main && git commit -m x', onFeature);
    blocked('git checkout -B master && git commit -m x', onFeature);
    blocked('git switch -C master origin/main && git push', onFeature);
  });

  it('follows the forced creation forms -B and -C away from a protected branch', () => {
    allowed('git checkout -B feat/y origin/main && git commit -m x', onMain);
    allowed('git switch -C feat/y && git commit -m x', onMain);
  });

  it('forgets the branch when the new name is only known to the shell', () => {
    blocked('git switch "$B" && git commit -m x', onFeature);
    blocked('git switch -c "$B" && git commit -m x', onFeature);
    blocked('git checkout -b "$B" && git commit -m x', onFeature);
    blocked('git checkout -B "$B" && git push', onFeature);
    blocked('git switch "$(cat name)" && git commit -m x', onFeature);
    blocked('git switch "$B" && git commit -m x', onMain);
  });

  it('forgets the branch after a detach', () => {
    blocked('git switch --detach HEAD~1 && git commit -m x', onFeature);
    blocked('git checkout --detach && git commit -m x', onFeature);
  });
});

describe('a directory that cannot be known (reinforcement)', () => {
  it('blocks a commit or a push whose directory comes from the shell', () => {
    blocked('cd "$X" && git commit -m x', WORKTREE);
    blocked('cd "$X" && git push origin feat/x', WORKTREE);
    blocked('cd $X && git commit -m x', WORKTREE);
    blocked('git -C "$X" commit -m x', WORKTREE);
    blocked('git -C "$X" push origin feat/x', WORKTREE);
    blocked('cd - && git commit -m x', WORKTREE);
  });

  it('blocks it even when the context holds a plain branch name', () => {
    const v = blocked('cd "$X" && git commit -m x', { ...WORKTREE, currentBranch: 'feat/x' });
    assert.match(v.message, /unknown or redirected/);
  });

  it('lets a known directory, a read and an unrelated command through', () => {
    allowed('cd sub && git commit -m x', WORKTREE);
    allowed('cd /w && git commit -m x', WORKTREE);
    allowed('cd "$X" && git status', WORKTREE);
    allowed('cd "$X" && echo hi', WORKTREE);
  });
});

describe('a failure inside the evaluation blocks (reinforcement)', () => {
  it('turns an exception of the branch lookup into a block that names an internal error', () => {
    const v = blocked('git -C /w commit -m x', { ...WORKTREE, currentBranch: () => { throw new Error('boom'); } });
    assert.match(v.message, /internal error/);
    assert.match(v.message, /WORKSPACE GUARD/);
  });

  it('does so for a value that is not an Error as well', () => {
    const v = blocked('git -C /w push', { ...WORKTREE, currentBranch: () => { throw 'plain text'; } });
    assert.match(v.message, /internal error/);
  });

  it('does so when hasBranch fails', () => {
    const v = blocked('git -C /w checkout x && git -C /w commit -m x', { ...WORKTREE, hasBranch: () => { throw new Error('boom'); } });
    assert.match(v.message, /internal error/);
  });

  it('does not touch a command that never asks for the branch', () => {
    const ctx = { ...WORKTREE, currentBranch: () => { throw new Error('boom'); } };
    allowed('git -C /w status', ctx);
    allowed('echo hi', ctx);
  });
});

describe('nesting depth (reinforcement)', () => {
  /** `command` wrapped in `levels` shells, the quoting built by code: each level escapes `\` and `"`. */
  function nested(command, levels) {
    let text = command;
    for (let level = 0; level < levels; level++) text = `bash -c "${text.replace(/[\\"]/g, '\\$&')}"`;
    return text;
  }

  it('builds the nesting it claims to build', () => {
    assert.equal(nested('echo hi', 2), 'bash -c "bash -c \\"echo hi\\""');
  });

  it('inspects the command at the deepest level that is still read', () => {
    const v = blocked(nested('git push -f origin feat/x', 12), WORKTREE);
    assert.match(v.message, /force/i);
    allowed(nested('git -C /w push origin feat/x', 12), WORKTREE);
  });

  it('blocks a command nested one level deeper, whatever it is', () => {
    assert.match(blocked(nested('git push -f origin feat/x', 13), WORKTREE).message, /too deep/);
    assert.match(blocked(nested('echo hi', 13), WORKTREE).message, /too deep/);
    assert.match(blocked(nested('git -C /w push origin feat/x', 13), WORKTREE).message, /too deep/);
  });
});

describe('forge groups that always write (reinforcement)', () => {
  table([
    ['gh repo delete x', true],
    ['gh repo create x', true],
    ['gh secret set X', true],
    ['gh secret delete X', true],
    ['gh variable set X', true],
    ['gh label create y', true],
    ['gh label delete y', true],
    ['glab repo delete x', true],
    ['glab repo create x', true],
    ['gh repo delete x -R acme/proj', false],
    ['glab repo delete x -R example.com/acme/proj', false],
    ['gh secret set X --repo acme/proj', false],
  ], SHARED);

  it('names the rule', () => {
    assert.match(blocked('gh secret set X', SHARED).message, /\(R2\)/);
    assert.match(blocked('glab repo delete x', SHARED).message, /\(R2\)/);
  });

  it('does not concern a linked worktree', () => {
    allowed('gh repo delete x', WORKTREE);
    allowed('gh secret set X', WORKTREE);
  });
});

describe('forge api calls in their attached forms (reinforcement)', () => {
  describe('a field flag glued to its value writes', () => {
    table([
      ['gh api repos/a/b -fkey=v', true],
      ['gh api repos/a/b -Fkey=v', true],
      ['glab api projects/1 -fstate=close', true],
      ['gh api repos/a/b -f key=v', true],
      ['gh api repos/a/b --field=key=v', true],
      ['gh api repos/a/b -fkey=v -R acme/proj', false],
      ['gh api repos/a/b -q .id', false],
      ['gh api repos/a/b', false],
    ], SHARED);
  });

  describe('a method flag glued to its value', () => {
    table([
      ['glab api -XDELETE projects/1', true],
      ['gh api -XPOST repos/a/b', true],
      ['glab api -XPUT projects/1', true],
      ['glab api --method=DELETE projects/1', true],
      ['glab api -XGET projects/1', false],
      ['glab api -Xget projects/1', false],
      ['glab api --method GET projects/1', false],
      ['glab api -XDELETE projects/1 -R example.com/acme/proj', false],
    ], SHARED);
  });
});

describe('git options that take a separate value (reinforcement)', () => {
  const onMain = { ...WORKTREE, currentBranch: 'main' };

  it('reads --namespace and its value, and refuses the redirection', () => {
    const v = blocked('git --namespace x commit -m x', onMain);
    assert.match(v.message, /unknown or redirected/);
    blocked('git --namespace x commit -m x', WORKTREE);
    blocked('git --namespace=x commit -m x', WORKTREE);
    allowed('git --namespace x status', WORKTREE);
  });

  it('reads --config-env and its value, then judges the sub-command that follows', () => {
    const v = blocked('git --config-env k=V commit -m x', onMain);
    assert.match(v.message, /main or master/);
    allowed('git --config-env k=V commit -m x', WORKTREE);
    blocked('git --config-env k=V push origin main', WORKTREE);
  });

  it('reads -c and its value the same way', () => {
    blocked('git -c k=v commit -m x', onMain);
    allowed('git -c k=v commit -m x', WORKTREE);
  });
});

describe('reflog is a read only for its read forms (reinforcement)', () => {
  table([
    ['git reflog delete HEAD@{0}', true],
    ['git reflog expire --all', true],
    ['git reflog', false],
    ['git reflog show', false],
    ['git reflog show HEAD', false],
    ['git -C /abs reflog delete HEAD@{0}', false],
  ], SHARED);
});

// The entry point without any project directory: the hook cannot tell which checkout it guards.
describe('main() without a payload directory or a project directory (reinforcement)', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'guard-nocwd-'));
  after(() => rmSync(sandbox, { recursive: true, force: true }));
  let counter = 0;

  /** Run the hook in a hermetic process whose own directory is a throwaway one without `.git`. */
  function run(payload, env = {}) {
    const root = mkdtempSync(join(sandbox, `r${counter++}-`));
    const base = { ...process.env };
    for (const key of ['WORKSPACE_GUARD_CONFIG', 'CLAUDE_PROJECT_DIR', 'GIT_DIR', 'GIT_WORK_TREE']) delete base[key];
    const result = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      cwd: root,
      env: { ...base, HOME: root, XDG_CONFIG_HOME: join(root, 'xdg'), ...env },
    });
    return { status: result.status, stderr: result.stderr };
  }

  const noCwd = (command) => ({ tool_name: 'Bash', tool_input: { command } });

  it('treats a missing project directory as a shared checkout', () => {
    const git = run(noCwd('git add notes'));
    assert.equal(git.status, 2);
    assert.match(git.stderr, /\(R1\)/);
    const forge = run(noCwd('glab mr merge 12'));
    assert.equal(forge.status, 2);
    assert.match(forge.stderr, /\(R2\)/);
  });

  it('blocks a commit there as well', () => {
    const { status, stderr } = run(noCwd('git commit -m x'));
    assert.equal(status, 2);
    assert.match(stderr, /WORKSPACE GUARD/);
  });

  it('admits the same command once the project directory is a linked worktree', () => {
    const linked = mkdtempSync(join(sandbox, 'linked-'));
    writeFileSync(join(linked, '.git'), 'gitdir: /nonexistent\n');
    assert.equal(run(noCwd('git add notes'), { CLAUDE_PROJECT_DIR: linked }).status, 0);
    assert.equal(run(noCwd('glab mr merge 12'), { CLAUDE_PROJECT_DIR: linked }).status, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// Known defects (reinforcement, batch 3). These judges are RED on the code that precedes the fix:
// each one states the rule the hook must hold, written independently of the code.

// D1: only an absolute `cd` chained by "&&" arms the target, and a later `cd` that is not itself
// absolute and explicit takes the arming away.
describe('D1: a later directory change that is not explicit disarms the target', () => {
  table([
    ['cd /abs && cd "$X" && git add .', true],
    ['cd /abs && cd - && git reset --hard', true],
    ['cd /abs && popd && git add .', true],
    ['cd /abs && cd .. && git add .', true],
    ['cd /abs && pushd x && git add .', true],
    ['cd /abs && cd x && git add .', true],
    ['cd /abs && cd /other && git add .', false],
    ['cd /abs && cd /other && cd /third && git add .', false],
    ['cd /abs && git status && git add .', false],
    ['cd /abs && git add . && git commit -m x', false],
  ], SHARED);

  it('keeps a mutation blocked after the disarming change even when reads come between', () => {
    blocked('cd /abs && cd .. && git status && git add .', SHARED);
  });
});

// D2: a checkout or switch that the hook does not understand leaves the current branch unknown.
describe('D2: a checkout or switch with options or an unknown target forgets the branch', () => {
  const ctx = { ...WORKTREE, currentBranch: 'feat/x', hasBranch: (dir, name) => name === 'main' };

  describe('is blocked', () => {
    table([
      ['git checkout -q main && git commit -m x', true],
      ['git checkout --quiet main && git commit -m x', true],
      ['git checkout -f main && git commit -m x', true],
      ['git switch - && git commit -m x', true],
      ['git checkout @{-1} && git commit -m x', true],
      ['git checkout "$B" && git commit -m x', true],
      ['git switch -q main && git commit -m x', true],
    ], ctx);
  });

  describe('is not a regression', () => {
    table([
      ['git checkout README.md && git commit -m x', false],
      ['git checkout main && git commit -m x', true],
      ['git checkout -b feat/y && git commit -m x', false],
    ], ctx);
  });
});

// D3: long options of `git push` may be abbreviated, and some push everything or delete remotely.
describe('D3: abbreviated and wide push options', () => {
  const FORCING = [
    'git push --force-with-l origin feat/x',
    'git push --force-with origin feat/x',
    'git push --forc origin feat/x',
    'git push --for origin feat/x',
    'git push --force-if origin feat/x',
    'git push --mirr origin',
    'git push --mir origin',
  ];
  for (const command of FORCING) {
    it(`blocks the force push ${JSON.stringify(command)}`, () => {
      assert.match(blocked(command, WORKTREE).message, /force/i);
    });
  }

  table([
    ['git push --all origin', true],
    ['git push --all', true],
    ['git push --prune origin feat/x', true],
    ['git push --prun origin feat/x', true],
    ['git push --no-verify origin feat/x', false],
    ['git push --dry-run origin feat/x', false],
    ['git push --tags origin', false],
    ['git push --set-upstream origin feat/x', false],
    ['git push --follow-tags origin feat/x', false],
  ], WORKTREE);

  it('judges the same forms behind an explicit target', () => {
    blocked('git -C /w push --forc origin feat/x', WORKTREE);
    blocked('git -C /w push --all origin', WORKTREE);
    blocked('cd /w && git push --prune origin feat/x', WORKTREE);
  });
});

// D4: global git options that take a value must be skipped, or the value is read as the sub-command.
describe('D4: global options with a separate value', () => {
  const onMain = { ...WORKTREE, currentBranch: 'main' };

  it('reads the sub-command after --attr-source and its value', () => {
    assert.match(blocked('git --attr-source HEAD commit -m x', onMain).message, /main or master/);
    allowed('git --attr-source HEAD commit -m x', WORKTREE);
    blocked('git --attr-source HEAD push origin main', WORKTREE);
  });

  it('reads the sub-command after --super-prefix and its value', () => {
    assert.match(blocked('git --super-prefix p/ commit -m x', onMain).message, /main or master/);
    allowed('git --super-prefix p/ commit -m x', WORKTREE);
    blocked('git --super-prefix p/ push origin main', WORKTREE);
  });

  it('applies the shared-checkout target rule behind them', () => {
    blocked('git --attr-source HEAD add .', SHARED);
    blocked('git --super-prefix p/ add .', SHARED);
    allowed('git --attr-source HEAD -C /abs add .', SHARED);
  });
});

// D5: `env -S` carries a whole command line in one word.
describe('D5: env -S split string', () => {
  it('inspects the command line it carries', () => {
    assert.match(blocked('env -S "git push --force origin feat/x"', WORKTREE).message, /force/i);
    blocked('env -S "git push origin main"', WORKTREE);
    blocked('env -S "git add ."', SHARED);
  });

  it('lets a harmless or explicit command through', () => {
    allowed('env -S "git -C /w push origin feat/x"', WORKTREE);
    allowed('env -S "echo hi"', WORKTREE);
    allowed('env -S "git -C /abs add ."', SHARED);
  });
});

// D6: `glab --hostname <host>` is a global option with a value, not a command group.
describe('D6: glab --hostname', () => {
  table([
    ['glab --hostname h.example.com mr merge 3', true],
    ['glab --hostname=h.example.com mr merge 3', true],
    ['glab --hostname h.example.com issue close 3', true],
    ['glab --hostname h.example.com -R example.com/acme/p mr merge 3', false],
    ['glab --hostname h.example.com mr merge 3 -R example.com/acme/p', false],
    ['glab --hostname h.example.com mr list', false],
    ['glab --hostname h.example.com mr view 3', false],
  ], SHARED);

  it('names the rule', () => {
    assert.match(blocked('glab --hostname h.example.com mr merge 3', SHARED).message, /\(R2\)/);
  });

  it('does not concern a linked worktree', () => {
    allowed('glab --hostname h.example.com mr merge 3', WORKTREE);
  });
});

// ---------------------------------------------------------------------------------------------
// Reinforcement batch 1: forms that hide the command word, control words, groups, shells.
describe('opaque forms in a shared checkout (reinforcement)', () => {
  describe('a shell fed by a pipe, including "|&"', () => {
    table([
      ['echo "git commit" |& sh', true],
      ['echo "git commit" | sh', true],
      ['echo "git commit" | zsh', true],
      ['echo "gh pr merge 1" | sh', true],
      ['echo "glab mr merge 1" |& bash', true],
      ['echo hi |& sh', false],
      ['echo "git commit" | cat', false],
    ], SHARED);

    it('does not concern a linked worktree', () => {
      allowed('echo "git commit" |& sh', WORKTREE);
    });
  });

  describe('find -exec with a forge command', () => {
    table([
      ['find . -exec git add {} \;', true],
      ['find . -execdir git add {} \;', true],
      ['find . -ok git add {} \;', true],
      ['find . -exec gh pr merge 1 \;', true],
      ['find . -exec echo {} \;', false],
      ['find . -name x', false],
    ], SHARED);

    it('does not concern a linked worktree', () => {
      allowed('find . -exec git add {} \;', WORKTREE);
    });
  });

  describe('gh counts as a forge word, like git and glab', () => {
    table([
      ['GH=gh; $GH pr merge 1', true],
      ['GLAB=glab; $GLAB mr merge 1', true],
      ['echo ghost | sh', false],
      ['echo "github" | sh', false],
    ], SHARED);
  });

  describe('a substitution that carries the command word', () => {
    // The head of the command is the substitution, and the forge word sits inside the
    // substitution only: both the head test and the forge-word scan are needed.
    table([
      ['$(echo git) add .', true],
      ['`echo git` commit -m x', true],
      ['$(echo gh) pr merge 1', true],
      ['$(echo x) add .', false],
    ], SHARED);

    // The forge word is a word of another command, the head is a substitution.
    it('blocks a substitution head when git appears as a word elsewhere in the line', () => {
      blocked('echo git; $(echo x) add .', SHARED);
      allowed('echo hi; $(echo x) add .', SHARED);
    });

    // The head is a plain shell, the forge word is inside a substitution only.
    it('blocks a shell fed by a pipe when git appears inside a substitution only', () => {
      blocked('echo $(git status) | sh', SHARED);
      blocked('echo `git status` | sh', SHARED);
      allowed('echo $(date) | sh', SHARED);
    });
  });
});

describe('control words before a command (reinforcement)', () => {
  table([
    ['while true; do git add .; done', true],
    ['while git add .; do :; done', true],
    ['until x; do git add .; done', true],
    ['until git add .; do :; done', true],
    ['if x; then :; else git add .; fi', true],
    ['if x; then :; elif git add .; then :; fi', true],
    ['if x; then git add .; fi', true],
    ['! git add .', true],
    ['{ git add .; }', true],
    ['while true; do git -C /abs add .; done', false],
    ['if x; then :; else git -C /abs add .; fi', false],
    ['! git -C /abs add .', false],
    ['while true; do git status; done', false],
  ], SHARED);

  it('also reaches the protected-branch rule in a linked worktree', () => {
    const onMain = { ...WORKTREE, currentBranch: 'main' };
    blocked('while true; do git commit -m x; done', onMain);
    blocked('if x; then :; else git commit -m x; fi', onMain);
    blocked('! git commit -m x', onMain);
    blocked('until x; do git push origin feat/x -f; done', WORKTREE);
  });
});

describe('a group closes the directory change it opened (reinforcement)', () => {
  table([
    ['(cd /abs && true) && git add .', true],
    ['(cd /abs && true); git add .', true],
    ['(cd /abs && git add .)', false],
    ['(cd /abs && true) && git -C /abs add .', false],
    ['cd /abs && (true) && git add .', false],
  ], SHARED);

  it('restores the directory as well as the armed state after the group', () => {
    const mainAtStart = { ...WORKTREE, currentBranch: (dir) => (dir === CWD ? 'main' : 'feat/x') };
    blocked('(cd /other && true) && git commit -m x', mainAtStart);
    allowed('(cd /other && git commit -m x)', mainAtStart);
  });
});

describe('every common shell is entered through -c (reinforcement)', () => {
  for (const shell of ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']) {
    it(`inspects ${shell} -c`, () => {
      const v = blocked(`${shell} -c 'git push -f origin feat/x'`, WORKTREE);
      assert.match(v.message, /force/i);
      blocked(`${shell} -c 'git push origin main'`, WORKTREE);
      allowed(`${shell} -c 'git -C /w push origin feat/x'`, WORKTREE);
      blocked(`${shell} -c 'git add .'`, SHARED);
      allowed(`${shell} -c 'cd /abs && git add .'`, SHARED);
    });
  }

  it('treats a pipe into zsh, dash, ksh or fish as a shell fed by stdin', () => {
    for (const shell of ['zsh', 'dash', 'ksh', 'fish']) {
      blocked(`echo "git commit" | ${shell}`, SHARED);
    }
  });
});

describe('wrappers that change the directory (reinforcement)', () => {
  const MAIN_CO = '/main-co';
  const byDir = { ...WORKTREE, currentBranch: (dir) => (dir === MAIN_CO ? 'main' : 'feat/x') };
  const at = (command, cwd) => guard.evaluate(sh(command, cwd), byDir);

  it('follows env -C and env --chdir to the branch of the directory it enters', () => {
    for (const prefix of ['env -C /main-co', 'env --chdir=/main-co', 'env --chdir /main-co']) {
      const v = at(`${prefix} git commit -m x`, CWD);
      assert.equal(v.block, true, prefix);
      assert.match(v.message, /main or master/, prefix);
    }
  });

  it('leaves the directory it was started in', () => {
    for (const prefix of ['env -C /w', 'env --chdir=/w', 'env --chdir /w']) {
      assert.deepEqual(at(`${prefix} git commit -m x`, MAIN_CO), { block: false }, prefix);
    }
  });

  it('reads the branch of the payload directory when no wrapper moves it', () => {
    assert.equal(at('git commit -m x', MAIN_CO).block, true);
    assert.deepEqual(at('git commit -m x', CWD), { block: false });
  });
});

describe('what the lexer takes for a comment or a quoted variable (reinforcement)', () => {
  it('opens a comment only at the start of a word', () => {
    const v = blocked('git push origin feat#1 --force', WORKTREE);
    assert.match(v.message, /force/i);
    blocked('git push origin feat#1 -f', WORKTREE);
    allowed('git -C /w push origin feat#1', WORKTREE);
    allowed('git -C /w push origin feat/x # --force', WORKTREE);
    allowed('git -C /w push origin feat/x #--force', WORKTREE);
  });

  it('does not expand $HOME or ~ inside single quotes or quoted tildes', () => {
    blocked("git -C '$HOME/x' commit -m x", SHARED);
    blocked("git -C '~/x' commit -m x", SHARED);
    blocked('git -C "~/x" commit -m x', SHARED);
    blocked("git -C '${HOME}/x' commit -m x", SHARED);
    allowed('git -C "$HOME/x" commit -m x', SHARED);
    allowed('git -C ~/x commit -m x', SHARED);
    allowed('git -C $HOME/x commit -m x', SHARED);
  });

  it('does not expand $HOME inside single quotes in a worktree path (R3)', () => {
    blocked("git worktree add '$HOME/work/trees/x'", WORKTREE_CONFIGURED);
    blocked("git worktree add '~/work/trees/x'", WORKTREE_CONFIGURED);
    allowed('git worktree add "$HOME/work/trees/x"', WORKTREE_CONFIGURED);
    allowed('git worktree add ~/work/trees/x', WORKTREE_CONFIGURED);
  });
});

// ---------------------------------------------------------------------------------------------
// Judges added after the second review: each one pins a rule by its message, so that the blocking
// "internal error" path cannot stand in for the rule it is meant to prove.
describe('surviving mutants of the second review', () => {
  const messageOf = (command, ctx) => {
    const { message } = blocked(command, ctx);
    return message;
  };
  const onMain = { ...WORKTREE, currentBranch: 'main' };
  const FORCE_RULE = /git push --force is blocked/;
  const MAIN_COMMIT_RULE = /git commit directly on main or master is blocked/;
  const R1_RULE = /\(R1\): git commit has no explicit target/;

  describe('a three-character prefix of --mirror is a force push', () => {
    it('blocks "git push --m origin x" with the force-push rule', () => {
      assert.match(messageOf('git push --m origin x', WORKTREE), FORCE_RULE);
    });
  });

  describe('--all, spelled in full or abbreviated, names its own rule', () => {
    it('blocks the full option with the --all rule', () => {
      assert.match(messageOf('git push --all origin feat/x', WORKTREE), /git push --all pushes main and master too/);
    });

    it('blocks an abbreviation with the --all rule, not an internal error', () => {
      const message = messageOf('git push --al origin feat/x', WORKTREE);
      assert.match(message, /git push --all pushes main and master too/);
      assert.ok(!message.includes('internal error'), message);
    });

    it('still lets a plain push of a feature branch through', () => {
      allowed('git push origin feat/x', WORKTREE);
    });
  });

  describe('env --split-string, long form', () => {
    it('inspects the glued long option', () => {
      assert.match(messageOf('env --split-string="git commit -m x"', SHARED), R1_RULE);
    });

    it('inspects an abbreviated long option', () => {
      assert.match(messageOf('env --split="git commit -m x"', SHARED), R1_RULE);
    });

    it('inspects the long option with a separate value', () => {
      assert.match(messageOf('env --split-string "git commit -m x"', SHARED), R1_RULE);
    });

    it('admits a read-only command carried the same way', () => {
      allowed('env --split-string="git status"', SHARED);
      allowed('env --split="git status"', SHARED);
    });
  });

  describe('env -S: the split words stand where the option was', () => {
    it('keeps the words that follow the string after the split words', () => {
      assert.match(messageOf('env -S "git commit" -m x', SHARED), R1_RULE);
    });

    it('takes a split command word followed by the real sub-command', () => {
      assert.match(messageOf('env -S "git" commit -m x', SHARED), R1_RULE);
    });

    it('admits a read-only sub-command behind a split command word', () => {
      allowed('env -S "git" status', SHARED);
      allowed('env -S "git status" -s', SHARED);
    });
  });

  describe('a wrapper cluster whose value letter is not the first', () => {
    it('reads FOO as the value of -u, so that git commit on main is blocked (R6)', () => {
      assert.match(messageOf('env -iu FOO git commit -m x', onMain), MAIN_COMMIT_RULE);
    });

    it('admits the same command on a feature branch', () => {
      allowed('env -iu FOO git commit -m x', WORKTREE);
    });

    it('also reads a value letter glued after other letters', () => {
      assert.match(messageOf('env -iuFOO git commit -m x', onMain), MAIN_COMMIT_RULE);
      allowed('env -iuFOO git commit -m x', WORKTREE);
    });
  });

  describe('an abbreviated long option of a wrapper', () => {
    it('resolves sudo --us to --user, so that root is a value (R6)', () => {
      assert.match(
        messageOf('sudo --us root git push origin main', WORKTREE),
        /git push directly to main or master is blocked/,
      );
    });

    it('admits a read-only command behind the abbreviation', () => {
      allowed('sudo --us root git status', WORKTREE);
    });
  });

  // Each of these options takes a value, which the guard skips to reach the command word. Short -h
  // is left out on purpose: alone it prints the help of sudo, so it is read as a flag and
  // `sudo -h git push origin main` stays blocked.
  describe('sudo value options (aligned on the previous guard)', () => {
    for (const command of [
      'sudo -R /r git add x',
      'sudo -T 5 git add x',
      'sudo --host host git add x',
      'sudo -U bob git add x',
      'sudo -r role git add x',
      'sudo -t type git add x',
      'sudo --chroot /r git add x',
      'sudo --command-timeout 5 git add x',
      'xargs -J % git add %',
    ]) {
      it(`reads the value, then the command: ${JSON.stringify(command)}`, () => {
        assert.match(messageOf(command, SHARED), /\(R1\): git add has no explicit target/);
      });
    }
    it('reads a short -h as a flag, so the git command after it is still inspected', () => {
      assert.match(messageOf('sudo -h git push origin main', WORKTREE), /git push directly to main or master is blocked/);
    });
  });
});
