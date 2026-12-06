---
id: delegation-cap
title: "Explicit delegation cap"
severity: important
applies_to:
  - "**"
---

A sub-agent **multiplies** cost and latency: it rebuilds its context, re-explores, reports, and
the caller reads that report. Delegate only work that is truly **independent and parallelizable**
(a wide multi-file investigation, disjoint tracks), not what you would do yourself in a few tool
calls, and never to **verify your own work**.

Prefer **one** well-briefed sub-agent over several poorly briefed ones, and never redo a
sub-agent's work once it has reported. Sub-agents of one independent batch are launched **in
parallel**, in a single message.
