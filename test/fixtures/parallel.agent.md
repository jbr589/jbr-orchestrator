---
status: ready
created: 2026-01-01
---

# Plan (agent view) - Parallel

## Phase 1 - Setup
<!-- meta: parallel-group=none, depends-on=none -->
**Agent** : scout (tier fast).
**Prompt**
> Do the work of phase 1.

## Phase 2 - Left
<!-- meta: parallel-group=a, depends-on=phase-1 -->
**Agent** : engineer (tier standard).
**Prompt**
> Do the work of phase 2.

## Phase 3 - Right
<!-- meta: parallel-group=a, depends-on=phase-1 -->
**Agent** : test (tier inherit).
**Prompt**
> Do the work of phase 3.

## Phase 4 - Merge
<!-- meta: parallel-group=none, depends-on=phase-2,phase-3 -->
**Agent** : reviewer (tier standard).
**Prompt**
> Do the work of phase 4.

