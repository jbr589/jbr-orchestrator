---
description: "Show the state of the orchestrator on one page: its address and the size of its context (with a handover warning past the threshold), the sessions, the linked worktrees, the plans on the base branch and the sessions to close. Runs one command and pastes its output."
model: github-copilot/claude-haiku-4.5
---
<!-- Generated from setup/commands/overview.md — do not edit by hand. -->

# /overview: the state of the orchestrator on one page

You run one command and paste what it prints. You do not interpret it, you do not summarize it and
you do not add a section of your own.

`<tool>` is the absolute path of the repository that carries `scripts/overview.mjs` (usually the
current repository). Run:

```bash
node <tool>/scripts/overview.mjs
```

Paste the output as it is. It has five parts, always in this order: the address of the orchestrator
and the size of its context, the sessions (the registry joined with the list of the harness), the
linked worktrees of the repository (branch, dirty or clean, commits ahead of the base branch), the
plans of `docs/plans` on `origin/<base>` (status and phases done), and the sessions to close (those
whose last recorded verdict is `closable`).

Options, only when the human asks for them: `--json` (the same facts as JSON), `--threshold <tokens>`
(the context size above which the handover is due, `200000` by default) and `--base <branch>` (the
branch the plans are read on, `main` by default).

## Rules

- **Read only.** The command reads the registry, the list of the harness, git (it does not fetch)
  and the transcript of the orchestrator; it writes nothing. A problem it meets (a bad journal
  line, a list of the harness that cannot be read, a plan with a status outside the vocabulary)
  is printed as a `warning:` line on the error output, and the page is still printed: paste those
  lines too.
- **The threshold is a measure, not a feeling.** When the context line ends with `handover due`,
  say so in one sentence and name `/handover`; start nothing yourself.
- **Nothing is closed from here.** The sessions to close are a fact of the journal, not a decision:
  closing is `/sessions` and its guard.
- If the command exits with a usage error (exit code `2`), report its message as it is.
