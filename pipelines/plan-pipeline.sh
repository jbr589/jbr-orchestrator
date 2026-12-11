#!/usr/bin/env bash
# Generated from setup/pipeline/plan-pipeline.toml — do not edit by hand.
#
# Pipeline driver: plan-pipeline
# From an idea to a plan: capture (idea box) -> triage -> turn it into an action plan (two files) through the planner agent.
#
# Execution plan (topological order from `start`):
#   start → capture → triage → plan → end
#
# WARNING: dispatch is a PLACEHOLDER. PIPELINE-IR §11 — EXECUTION is
# OUT OF SCOPE. This driver DOCUMENTS and SEQUENCES the plan; a concrete harness
# plugs each step into its agent/command (harness-specific dispatch).

set -euo pipefail

STATE_FILE="${STATE_FILE:-.magcc/pipeline-plan-pipeline.state}"
MAX_ITERS="${MAX_ITERS:-10}"   # bound of the loops (back edges)
mkdir -p "$(dirname "$STATE_FILE")"
: > "$STATE_FILE"   # (re)initialises the pipeline state
echo "promote=no" >> "$STATE_FILE"   # default

# Reads a state variable (KEY=VALUE lines; last write wins).
state_get() { grep -E "^$1=" "$STATE_FILE" 2>/dev/null | tail -n1 | cut -d= -f2- || true; }
# A harness writes the state via:  echo "verdict=approved" >> "$STATE_FILE"

# ─── Steps (work nodes) ──────────────────────────────────────────────────
phase_capture() {
  echo "PHASE capture → delegates to command:idea"
  # DISPATCH PLACEHOLDER: a harness dispatches command 'idea' here.
}
phase_plan() {
  echo "PHASE plan → delegates to command:plan-action (executing agent: planner)"
  # DISPATCH PLACEHOLDER: a harness dispatches command 'plan-action' here.
}

# ─── Graph execution ─────────────────────────────────────────────────────
run_pipeline() {
  phase_capture
  echo "ROUTING triage (branch) → picks the output according to the state"
  # branch on 'triage' (routing according to the state)
  if [ "$(state_get promote)" = "yes" ]; then
    echo "  → edge triage → plan (promote == 'yes'); continuing"
    :
  elif [ "$(state_get promote)" = "no" ]; then
    echo "  → edge triage → end (promote == 'no')"
    :
  else
    echo "WARN: no condition satisfied at 'triage'" >&2
    :
  fi
  phase_plan
  echo "PHASE end → pipeline finished"
}

run_pipeline "$@"
