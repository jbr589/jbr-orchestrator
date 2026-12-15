---
id: pipeline-run
description: "Run a compiled pipeline (pipelines/<id>.json): validate the graph, dispatch its work nodes to the agents and commands they name, evaluate branch routing on the persisted state, bound the loops. The harness is the runtime."
tier: standard
args:
  - { name: pipeline, required: true }
  - { name: mode, required: false, default: exec }
---
# /pipeline-run: run a pipeline step by step

Pipeline to run: {{pipeline}}
Mode: {{mode}} (`exec` if omitted; `dry-run` shows a preview and dispatches nothing)

You are the **orchestrator** of a pipeline run. The graph (nodes, edges, conditions, state) is
defined in `setup/pipeline/<id>.toml` and compiled at build time into `pipelines/<id>.json`: that
normalized form, never the TOML, is what counts at run time. `/pipeline-run` **is** the runtime:
there is no separate Node runner. **You**, the agent running this command, walk the graph one step
at a time and dispatch its work nodes to the real agents and commands they name.

## Role: dispatch, never implement

You **never** modify code, tests or application documentation yourself. Each work node is
handed over **entirely** to the agent it names, on that agent's own declared neutral tier
(`fast|standard|deep|apex|inherit`), exactly as `/plan-run` hands a phase to the agent the
plan names. Your only direct writes: the run state `.magcc/pipeline-{{pipeline}}.state`, through
the compiler's command line (`--init` and `--set`). Never a source file, never
`pipelines/{{pipeline}}.json`.

## Args

- `$1` (`{{pipeline}}`, required): id of the pipeline (`pipelines/<id>.json`, emitted at build time
  from `setup/pipeline/<id>.toml`). If that file is missing, run `npm exec --no -- magcc build` first.
- `$2` (`{{mode}}`, optional): `exec` (default) or `dry-run` for a preview that dispatches nothing
  and writes nothing.

## Sequence

### 1. Validate the pipeline

Run `npm exec --no -- magcc pipeline-run --json {{pipeline}}` and read the JSON it prints (`{ ok, id, order,
nodes, state:{schema,current}, problems }`). It is a data query, not a gate: it exits 0 even when
`ok` is `false`. **Stop** before any dispatch if:
- the exit code is not 0 (invocation error);
- the JSON says `"ok": false`: pipeline not found under `pipelines/` (run `npm exec --no -- magcc build`),
  invalid JSON, or a pipeline containing a node outside the supported set (`parallel`, `join` and
  `hook` nodes are refused outright).

Then show `problems` as they are and stop. Remind the user that the source of execution is
`pipelines/{{pipeline}}.json` (emitted at build time), never the TOML.

### 2. Dry-run mode

If `{{mode}}` is `dry-run`: from the JSON of step 1, print the topological order (`order`), the
work nodes with their dispatch target (`nodes[].dispatch`), the outgoing conditions of each
`branch` node (`nodes[].outgoing`) and the state schema (`state.schema`). **Stop here**: no
dispatch, no state write (no `--init`).

### 3. Initialize the state

`npm exec --no -- magcc pipeline-run --init {{pipeline}}` (re)writes `.magcc/pipeline-{{pipeline}}.state` with
the default values of the state schema (`state.schema`).

### 4. Walk the graph

The cursor starts at `start`. Bound the walk with **`MAX_ITERS` (default 10)**: increment a counter
on every `--step` call (loops included); if the counter reaches `MAX_ITERS` before the end of the
pipeline, **stop** with an explicit message (bound reached, never an infinite loop). At each
iteration:

- `npm exec --no -- magcc pipeline-run --step {{pipeline}} --from <cursor>`, then read
  `{ ok, kind, dispatch, next, edge?, terminal, unmatched?, problems? }`.
- `"ok": false` (for example an unknown node): **stop**, show `problems` as they are.
- `kind = "control"`: this is the `start` node (nothing to dispatch). Move the cursor to
  `next`. A `control` node other than `start` should never occur (already refused in step 1); if
  one shows up anyway, **stop** with a warning.
- `kind = "work"` (`dispatch.type` is `command` or `agent`): **hand over** `dispatch.ref` to the
  agent it names (`dispatch.agent` when set, otherwise the natural agent of the referenced
  command), on its declared neutral tier, through the harness's native sub-agent mechanism (in
  parallel if it allows it natively, otherwise one after the other; note the limit in the trace
  when it applies). The dispatched node may record a result in the state, observable by the
  branches that follow, with `npm exec --no -- magcc pipeline-run --set {{pipeline}} <key>=<value>` (the write
  is validated: closed vocabulary, a value outside the enum is warned about and discarded). Then
  move the cursor to `next`.
- `kind = "branch"`: the routing is **already resolved** by `--step` (the edge whose `condition`
  matched, exposed as `edge`). It is observable: record it in the trace, then move the cursor to
  `next`. If `unmatched: true` (no condition was satisfied), **stop** with a warning: never move
  on blindly.
- `terminal: true` (the edge taken leads to the `end` node): **end of the pipeline**. Stop the walk
  after recording the transition; there is no need to call `--step` from `end`.

### 5. Report

Give the **trace** of the walk (nodes visited in order, the routing decision at each `branch`,
state changes made with `--set`) and the final content of `.magcc/pipeline-{{pipeline}}.state`.

## Guardrails

- `/pipeline-run` **never modifies** code or application documentation: it dispatches the work
  nodes to the agents and commands they name.
- The state file is **runtime** (`.magcc/`, git-ignored): never committed, never a build artifact.
- The supported set is `{start, end, command, agent, branch}` plus bounded loops (`MAX_ITERS`).
  `parallel`, `join` and `hook` nodes are unsupported: they are refused outright in step 1
  (`ok: false` plus a warning), never a silent partial run of the graph.
