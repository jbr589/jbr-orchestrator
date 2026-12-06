---
description: "Capture a raw idea in docs/ideas/ without analysing it: a fast way to lose nothing during a session."
model: haiku
allowed-tools: Read, Write
---
<!-- Generated from setup/commands/idea.md — do not edit by hand. -->

# /idea: capture an idea

Idea to capture: $ARGUMENTS

You **capture**; you do **not analyse**. The user sends an idea that crossed their mind
mid-session. Your only job is to put it down cleanly in `docs/ideas/` and hand control back fast.

## Steps

1. If no idea was given, ask for it in one plain-text question and stop.
2. Derive a short kebab-case `<slug>` from the idea.
3. Write `docs/ideas/idea-<slug>.md` (create the folder if needed; never overwrite an existing
   file, pick another slug instead) with:
   - a first line `# <title>` taken from the idea;
   - a `created:` date line (today);
   - the idea **in the user's own words**, as faithfully as possible;
   - a short list of the open questions the user themselves raised, if any.
4. Reply with the path of the file and nothing else.

## Boundaries

- No analysis, no recommendation, no plan, no research: do not enrich the idea.
- Write only under `docs/ideas/`.
