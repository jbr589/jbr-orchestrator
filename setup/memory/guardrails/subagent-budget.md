---
id: subagent-budget
title: "Sub-agent budget: tier, phase size, waiting"
severity: important
applies_to:
  - "**"
---

The cost of a fleet of agents comes mostly from **who** runs at which tier, from the **size of the
context** an agent drags along, and from the **waiting** during which the cache expires. Four rules.

**(a) No explicit `model` on an agent call.** An explicit `model` overrides the agent's own
frontmatter and runs it outside its declared tier. Never set it, unless the prompt of the call
carries a written justification in the exact form `model-justified: <reason>`. Prefer a typed
agent whose frontmatter carries the wanted tier. Never name a concrete model in a prompt: the tier
is said by the agent, never by the model.

**(b) Phase size.** A **fresh agent per phase**, with a compact handoff (result, files, commit
SHA, open points, not the journal of the previous phase). Do not chain contract, judging and
implementation in one agent. Aim for **at most 200k of context per phase**; beyond that, split the
phase. **Never resume an agent that has finished its phase**: resuming rewrites its whole context
into the cache, and a fresh agent with a compact handoff costs less.

**(c) Waiting.** No blocking call longer than **240 seconds** and no sleep loop. Run long builds
and end-to-end runs in the background and poll at steps of 240 seconds or less.

**(d) Orchestrator.** One **fresh session** per plan execution: the summary table and the starting
prompt are enough to resume. Do not actively probe agents; wait for the end-of-agent notification.
