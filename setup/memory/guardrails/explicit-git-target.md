---
id: explicit-git-target
title: "Explicit git target on every write"
severity: important
applies_to:
  - "**"
---

The working directory inherited from a previous call is **not a target**. Every command that
writes to a repository names its target explicitly: `git -C <absolute-path> ...`, or
`cd <absolute-path> && ...` inside the same call. A script that runs git internally follows the
same rule.

Never force-push, and never commit or push directly to the main branch: work on a branch (a
separate worktree is a good way to keep branches isolated) and integrate through a review.
