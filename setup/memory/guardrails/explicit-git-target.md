---
id: explicit-git-target
title: "Explicit git target on every write"
severity: important
applies_to:
  - "**"
---

The working directory inherited from a previous call is **not a target**. Every command that
writes to a repository names its target explicitly: `git -C <absolute-path> ...`, or
`cd <absolute-path> && ...` inside the same call. A relative path (`-C .`, `cd ..`) does not
count, and neither does a `cd` followed by `;`, `||` or a new line. A script that runs git
internally follows the same rule.

Every command that writes to a code forge (`glab`, `gh`: merge, create, close, release, a
mutating `api` call) names the repository too: `-R <host>/<group>/<project>` or `--repo`.

When the workspace guard is configured with a worktree root, create worktrees only under that
root, with a path written in clear (absolute, `~/...` or `$HOME/...`), never under
the harness's own .claude/worktrees folder, in a temporary directory or with a relative path.

Never force-push, and never commit or push directly to the main branch: work on a branch (a
separate worktree is a good way to keep branches isolated) and integrate through a review.
