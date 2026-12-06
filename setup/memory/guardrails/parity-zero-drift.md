---
id: parity-zero-drift
title: "Zero drift between source and generated outputs"
severity: critical
applies_to:
  - "setup/**"
  - "scripts/**"
---

The parity check must stay at **zero drift**: every regenerated output is byte-for-byte identical
to the output already committed. A change in `setup/` propagates **only** through the build,
never by editing a generated file by hand.

If the check fails, the fix is in the source (or in the compiler version pinned by the project),
not in the diverging output file.
