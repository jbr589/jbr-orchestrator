---
id: hooks-node-canonical
title: "Hook bodies are Node modules"
severity: critical
applies_to:
  - "setup/hooks/**"
---

The canonical body of a hook is a **Node (`.mjs`) module**, never a shell script. Node is
guaranteed to be present (the target harnesses depend on it), it is cross-platform and has no
external dependency (no `jq`, no GNU coreutils). A shell body would degrade into a silent
fail-open on a native Windows target, the worst case for a safeguard.

Keep one canonical logic, with a pure evaluate function that takes its inputs as arguments
so it can be tested without a harness, and a thin wrapper per target.
