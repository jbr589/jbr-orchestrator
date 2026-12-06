---
status: ready
created: 2026-01-01
---

# Plan (agent view) - Duplicate

## Phase 1 - Setup
<!-- meta: parallel-group=none, depends-on=none -->
**Agent** : scout (tier fast).
**Prompt**
> Do the work of phase 1.

## Phase 2 - Build
<!-- meta: parallel-group=none, depends-on=phase-1 -->
**Agent** : engineer (tier standard).
**Prompt**
> Do the work of phase 2.

## Phase 2 - Build again
<!-- meta: parallel-group=none, depends-on=phase-1 -->
**Agent** : engineer (tier standard).
**Prompt**
> Do the work of phase 2.

## Phase 3 - Close
<!-- meta: parallel-group=none, depends-on=phase-2 -->
**Agent** : reviewer (tier standard).
**Prompt**
> Do the work of phase 3.

