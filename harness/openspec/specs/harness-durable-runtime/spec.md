# harness-durable-runtime Specification

## Purpose

Defines the harness runtime architecture: how the same agent loop runs in two
execution modes, how durable work is composed and scheduled, how it survives
host restarts, and where the line between open-source core and a managed
embedder is drawn.

The shaping decision is that **chat is not a workflow**. Chat turns are
short-lived and bounded by user attention; if a host process dies mid-turn the
user re-sends the message, so paying the DBOS write tax (a workflow row plus a
step row per LLM/tool call) for every turn buys little. Only the operations the
user has explicitly asked to be durable — analyses, data-profile, and
ephemeral exploration — run as DBOS workflows, started from
tools and independent of the chat turn that triggered them. The single
`runLoop` primitive runs in both contexts. Inside a workflow body,
`@dbos-inc/vercel-ai` makes each model call a step named `<agentId>.model`, and
each tool call a step named `<tool>.<toolCallId>`. Outside a workflow, each call
runs directly.

Composition is centralized. `assembleCoreRuntime` is the one host-neutral
assembly point: it registers the durable workflows and builds the conversation
agent over the registered callables, in a load-bearing order. Dependencies are
split by lifetime — construction-time collaborators (`Pool`, providers, logger,
sandbox factories, seam realizations) are injected when a module is built;
call-time values (`Session`, `AbortSignal`, `EmitFn`) are passed as explicit
parameters. There is no `AsyncLocalStorage`, no magic-key bag, and no ambient
accessor: a module's dependency list is its factory signature.

The runtime is a host-agnostic library behind a small set of injected capability
seams, runnable with filesystem/no-op defaults; each deployment is an embedder
that wires concrete realizations at the composition root and core never branches
on which realization is bound. Durable scheduling is dependency-gated rather
than wave-batched — each child workflow starts the moment its `depends_on` steps
complete, with fail-fast sibling cancellation — and it is written to replay
deterministically under DBOS recovery. Recovery itself rides a host-supplied
stable executor identity, with no standing recovery component or HTTP route in
core.

## Requirements

### Requirement: Chat runs in-process; durable operations run as DBOS workflows

Chat turns SHALL run in-process, single-replica per turn, with no workflow or
step rows. User-named long operations (`executeAnalysis` and the
data-profile task) SHALL run as DBOS
workflows started from tools and SHALL be independent of the chat turn that
triggered them. Planned and ad hoc analysis modes SHALL both launch
`executeAnalysis`; there SHALL be no separate turn-scoped computation workflow.
The same `runLoop` body SHALL serve both modes: inside a workflow, each model
call and each tool call is one checkpointed DBOS step, and in chat each call
runs directly.

#### Scenario: A tool starts a workflow that outlives the chat turn

- **GIVEN** a chat turn whose agent dispatches `execute_analysis`
- **WHEN** the tool launches the `executeAnalysis` workflow
- **THEN** the workflow runs independently of the in-process chat turn and continues if the turn ends

#### Scenario: A pod death mid-turn does not lose durable work

- **GIVEN** a chat turn that has already started a durable workflow
- **WHEN** the host process dies mid-turn
- **THEN** the user re-sends the message and the already-running workflow is unaffected

### Requirement: assembleCoreRuntime is the single host-neutral composition root

`assembleCoreRuntime` SHALL be the one assembly point that registers the durable
workflows with DBOS AND builds the conversation agent over the registered
callables, registering that agent in the type-keyed agent registry `CoreRuntime`
exposes as its resolution surface (`agents` — see the thread-agent-resolution
spec); `CoreRuntime` SHALL NOT expose a bare `conversationAgent` field.
Registration order SHALL be preserved because the parent's child
dispatch closes over the registered child callable: the sandbox-step workflow
SHALL register before `executeAnalysis`, which receives that callable. All
workflows SHALL register in this one call before `launchDbos`, so they land under
one `applicationVersion` cohort.

#### Scenario: The parent workflow is built over the registered child callable

- **WHEN** `assembleCoreRuntime` runs
- **THEN** the sandbox-step workflow is registered first
- **AND** `executeAnalysis` is built with the registered sandbox-step callable, not a pre-built one

#### Scenario: The runtime exposes agents only through the resolution surface

- **WHEN** `assembleCoreRuntime` returns
- **THEN** `CoreRuntime` carries the agent resolution surface (`agents`) and the registered workflows
- **AND** the conversation agent is reachable only via `agents.forThread("conversation")`

### Requirement: Dependencies are split by lifetime with no ambient lookups

The runtime SHALL inject construction-time dependencies (`Pool`, `ChatProvider`,
`EmbeddingProvider`, logger, sandbox factories, seam realizations) when a module
is built. Call-time values (`Session`, `AbortSignal`, `EmitFn`) SHALL be passed
as explicit parameters. The runtime SHALL NOT use `AsyncLocalStorage`, a
magic-key context bag, or module-level ambient accessors for dependencies.
Modules SHALL be factory closures whose dependency list is their factory
signature.

#### Scenario: A module declares its dependencies in its factory signature

- **GIVEN** a module that needs the connection pool
- **WHEN** it is constructed
- **THEN** it receives the pool as a factory dependency rather than reaching for an ambient accessor

### Requirement: Capability seams isolate core from managed realizations

Core SHALL declare its external capabilities as injected seams and ship trivial
local realizations, so it runs with filesystem/no-op defaults and no
hosted-service dependency. The external seams MUST be these:

- `RunAuthorizer`: the only constructor of a `RunSession`. `authorize` and `renew` are gates. `revoke`,
  `revokeByMandateId`, and `suspend` are notices. The OSS realization is `createLocalRunAuthorizer`.
- `ArtifactRegistry`: the post-step record of the artifacts of a step. `register` is a gate, and `sync` is a notice.
  The OSS realization `createNoopArtifactRegistry` registers nothing outside the harness, and it reports zero
  failures. The harness itself writes the local `cortex_artifacts` ledger around the seam. An embedder without an
  external provenance system has nothing to register.
- `RunCharge`: the run-level billing bracket. `open` is a gate, and `close` is a notice. The OSS realization is
  `createNoopRunCharge`.
- `UsageRecorder`: it gets one usage record for each completed LLM call. `record` is a notice. The OSS realization is
  `createNoopUsageRecorder`.

The embedder can also give two optional hooks to the components that use their values:

- `resolveRequestHeaders` is a gate on each model provider. The provider adds the headers that the hook gives to each
  model request, and it does not read them (see the host-hooks spec).
- `resolveSandboxLabels` is a gate on the configuration of the sandbox client. The client calls it at each spawn, on
  the Docker backend and on the K8s backend (see the sandbox-labels spec).

Each hook MUST be a gate or a notice, and its type MUST show its kind (see the host-hooks spec). If an optional hook is
absent, the provider adds no headers, and the sandbox has no host labels. The harness has no `ResolveBilling` seam, and
it exports no `createNoopBillingResolver`. The shared `RunLauncher` seam (single realization `createDbosRunLauncher`)
SHALL be the only way tools start durable runs. Core SHALL NOT branch on which realization is bound.

#### Scenario: An embedder swaps a seam without touching core

- **GIVEN** an embedder that wires a cloud `ArtifactRegistry` at the composition root
- **WHEN** a workflow records artifacts through the seam
- **THEN** core calls the same interface and never inspects which realization is bound

#### Scenario: Tools reach the durability engine only through RunLauncher

- **GIVEN** the `execute_analysis` tool
- **WHEN** it starts a durable run
- **THEN** it calls `RunLauncher.launch` and never imports the DBOS engine directly

#### Scenario: The OSS ArtifactRegistry realization never fails a registration

- **GIVEN** a runtime assembled with `createNoopArtifactRegistry`
- **WHEN** a step registers its artifacts through the seam
- **THEN** `register` gives `ok({ registered: [], failed: [], failedCount: 0 })`, and `sync` gives `ok` with no effect
- **AND** the local default never fails a step

#### Scenario: A runtime without the optional hooks adds no host values

- **GIVEN** a runtime whose providers have no `resolveRequestHeaders` and whose sandbox client has no `resolveSandboxLabels`
- **WHEN** a step sends a model request and spawns a sandbox
- **THEN** the model request carries no host headers, and the sandbox carries only the harness labels

#### Scenario: The harness exports no billing resolver

- **WHEN** an embedder imports the public exports of `@inflexa-ai/harness`
- **THEN** the exports hold no `ResolveBilling` and no `createNoopBillingResolver`

### Requirement: The scheduler replays deterministically

The parent workflow body MUST reach the same durable operations in the same
order on replay. The "which child finished first" decision MUST use
`DBOS.waitFirst` (a checkpointed step), NOT `Promise.race` over `getResult`.
Dispatch decisions MUST derive only from the plan in the workflow input and the
checkpointed completion state. Thus every replay dispatches the same steps in the
same order. The body MUST await its UI emits in loop order. A conditional
post-step emit from a non-deterministic producer MUST gate on a value
checkpointed in `DBOS.runStep`.

#### Scenario: The completion order is checkpointed

- **GIVEN** multiple completed child workflows whose `getResult` resolves instantly on replay
- **WHEN** the scheduler selects the next finished child
- **THEN** it uses `DBOS.waitFirst` so the winning workflow id is recorded and replays identically

#### Scenario: Admission decisions replay identically

- **GIVEN** a recovered parent workflow whose original execution dispatched steps as their dependencies completed
- **WHEN** the scheduler loop replays from the checkpointed completion sequence
- **THEN** the same dispatch decisions are recomputed and the same child workflows are dispatched in the same order

### Requirement: DBOS launches with a stable executor identity and recovers under it

The host SHALL call `launchDbos` after configuring and registering workflows.
`launchDbos` SHALL apply the schedule of each scheduled workflow after the launch,
because DBOS stores a schedule only after its launch. `launchDbos` SHALL then delete
each stored schedule of the application that no code registers, because DBOS only
upserts a schedule and a schedule of a removed workflow finds no function.
Configuration SHALL set `executorID` from the host's stable process identity,
and an optional `applicationVersion`. When the host gives no `applicationVersion`,
`launchDbos` SHALL give DBOS one constant version, which stays the same across upgrades.
Thus a paused workflow recovers after an upgrade. A change of the operations of a
workflow body SHALL use `DBOS.patch`, thus a recorded execution replays the old path. When the same process slot
relaunches under the same `executorID`, DBOS SHALL be able to reclaim the pending
workflows its predecessor left behind. Core SHALL NOT ship an HTTP recovery route
or a standing recovery component; operator controls for retired executor ids are
a host concern.

#### Scenario: Executor identity is provided by the host

- **GIVEN** a host has chosen executor id `"core-worker-0"`
- **WHEN** `launchDbos` runs
- **THEN** DBOS is configured with `executorID = "core-worker-0"`

#### Scenario: A restart under the same identity can recover in-flight workflows

- **GIVEN** a host process that crashed with pending workflows under `executorID = "core-worker-0"`
- **WHEN** a new process launches under the same `executorID`
- **THEN** DBOS can reclaim those pending workflows without any core-owned recovery route

#### Scenario: A paused workflow recovers after an upgrade

- **GIVEN** a workflow that waits in `paused`, and a host that gives no `applicationVersion`
- **WHEN** a later build of the host, with a changed system prompt and a later DBOS, launches under the same `executorID`
- **THEN** DBOS recovers the workflow, and it waits in `paused` again

#### Scenario: A stored schedule of a removed workflow goes at the launch

- **GIVEN** the system database stores a schedule that no code registers
- **WHEN** `launchDbos` applies the registered schedules
- **THEN** the stored schedule is deleted, and each registered schedule stays

### Requirement: Lifecycle flags are process-local

Core SHALL expose process-local lifecycle helpers so a host can mark the process
draining and use that fact in its own readiness/traffic policy.

#### Scenario: Draining flag flips

- **WHEN** `markDraining()` is called
- **THEN** `isDraining()` returns `true`

### Requirement: Graceful shutdown order is injectable

`runShutdownSequence` SHALL mark draining, close the host's HTTP server through
an injected callback, shut DBOS down, close the app pool, flush telemetry/logs,
and exit. Core SHALL NOT own the HTTP server itself.

`bootHarness` SHALL return a `shutdown(signal)` handle that drives
`runShutdownSequence` wired with the harness-owned callbacks (`markDraining`,
`shutdownDbos`, and closing the app pool). The HTTP-drain, logger-flush,
telemetry-shutdown, and process-`exit` callbacks SHALL default to no-ops so a
library host that owns none of those (and owns its own process lifecycle) is not
forced to supply them; an embedder overrides any it does own (e.g. a server host
supplies `closeHttpServer` and `exit`).

#### Scenario: Shutdown ordering is preserved

- **GIVEN** a host wires all shutdown callbacks
- **WHEN** `runShutdownSequence` runs
- **THEN** DBOS shutdown runs after HTTP drain and before pool close

#### Scenario: The boot handle closes the pool without an embedder callback

- **GIVEN** an embedder that supplies no `closeHttpServer` / `exit` override
- **WHEN** the returned `shutdown` handle runs
- **THEN** draining is marked, DBOS is shut down, and the app pool is closed, and the missing callbacks default to no-ops rather than failing

### Requirement: DBOS owns its system connections; the application pool is bounded per process

DBOS SHALL manage its own system-database connections. Application queries use
the app pool. `runtime/connection-budget.ts` SHALL verify the per-process
connection footprint fits inside Postgres `max_connections`.

#### Scenario: Pools are distinct

- **WHEN** the runtime launches
- **THEN** application queries use the app pool
- **AND** DBOS uses its own system-database pool

#### Scenario: Per-process budget is documented and configurable

- **GIVEN** Postgres exposes a known `max_connections`
- **WHEN** the application pool `max` is configured
- **THEN** the guard checks one process's footprint and reports available headroom

### Requirement: Unreachable dependents are visible as skipped in the DAG stream

The `DagStepState.status` vocabulary in the `data-dag-state` part SHALL gain a
`"skipped"` value. When a step settles as a failure or as a blocker, and not as a suspension, the parent MUST walk the
plan DAG. The parent MUST mark each transitive dependent of the failed step as `"skipped"` in the emitted snapshot. A
dependent that is already terminal keeps its status. Thus the snapshot shows which steps can never run and which steps
will still run.

The walk consumes only workflow-input plan data and checkpointed settlement state, so it replays
deterministically. The `StepExecutionRow.status` database enum SHALL NOT
change: ledger rows stay `pending` until the terminal sweep flips them to
`skipped` (see the workflow-failure-lifecycle capability) — skipped visibility
during the run is a stream concern only.

#### Scenario: Dependents of a failed step show as skipped immediately

- **GIVEN** a plan `A → B → D` with D pending and B running
- **WHEN** B settles as `failed`
- **THEN** the next `data-dag-state` emission shows D as `"skipped"` while independent steps keep their own statuses

#### Scenario: The ledger is not written at doom-marking time

- **GIVEN** a step marked `"skipped"` in the stream after its upstream dependency failed
- **WHEN** its `cortex_step_executions` row is read while the run is still in flight
- **THEN** the row still reads `pending`; it reaches `skipped` only via the terminal sweep

#### Scenario: A suspension marks no dependent as skipped

- **GIVEN** a plan `A → B → D`, where D has the status `pending` and B has the status `running`
- **WHEN** B settles as a suspension
- **THEN** the next `data-dag-state` emission does not show D as `"skipped"`

### Requirement: The harness owns the ordered boot sequence

`bootHarness` (`runtime/boot.ts`) MUST be the harness-owned boot sequence that
wraps `assembleCoreRuntime` with the effectful, order-dependent boot steps, and
MUST return a `{ runtime, shutdown }` handle. `assembleCoreRuntime` MUST stay
synchronous and pure (registration only). The steps MUST run cheapest-failure
first, in this order:

1. injected telemetry init (default no-op, so a library host acquires no
   process-wide telemetry it did not ask for),
2. `initCortexState(pool)`,
3. `assertConnectionBudget(...)`,
4. `assembleCoreRuntime(core)`,
5. an optional embedder `beforeLaunch()` hook (host-specific pre-launch work —
   scheduled sweeps, an ephemeral reap, an agent-switch install — that must
   attach before DBOS launch re-emits events),
6. `launchDbos(...)`,
7. the start of the runs of the launch intents of this executor (refer to the
   `run-launch-recovery` capability),
8. `reconcileOrphanedRuns(pool)`.

The boot MUST NOT read the agent catalog and MUST NOT validate skills. A
defect of the built-in content fails a CI test, and custom content never
stops the boot (refer to the `agent-catalog` and `skill-store` capabilities).

Boot-step failures MUST propagate to the caller (the embedder's composition
root releases whatever it acquired). Only `shutdown` swallows per-step failures.
The repairs of steps 7 and 8 are the exception: a failure MUST be logged and
MUST NOT stop the boot. Step 7 comes before step 8, thus the orphan repair never
meets an intent that this executor can still resolve.

`reconcileOrphanedRuns` MUST set `failed` on each `running` run that started
more than `ORPHANED_RUN_GRACE_MS` (5 minutes) ago and that has no
`dbos.workflow_status` row, no claim, and no current launch intent. Such a run reserved its row, but its workflow never
started. Thus nothing will ever settle it, and it holds the active-plan slot of
its plan. A run whose workflow row exists MUST stay with its workflow, but the
`run-retry` capability gives one exception: a run with a dispatch token whose
workflow ended before it recorded its claim becomes `failed`, with no grace. The grace keeps a launch that is between its reservation and its
workflow start from being failed. After the boot, the same repair MUST run on
the timer that sweeps the background calls.

#### Scenario: A run whose workflow never started is failed at boot

- **GIVEN** a `running` run that started 10 minutes ago and has no workflow row
- **WHEN** the harness boots
- **THEN** the run is `failed`, and a new launch of its plan can reserve a run

#### Scenario: A run becomes an orphan after the boot

- **GIVEN** a `running` run with no workflow row and no launch intent, whose grace ends after the boot
- **WHEN** the next pass of the sweep timer runs
- **THEN** the run is `failed`, with no other boot

#### Scenario: Skills are validated before launch

- **GIVEN** a built-in pack with no readable `SKILL.md`
- **WHEN** the CI test of the built-in content runs before a release
- **THEN** the test fails, and no release with that pack launches

#### Scenario: A catalog with a gap does not stop the boot

- **GIVEN** a catalog whose custom executor attaches a skill that the `SkillStore` does not list
- **WHEN** the harness boots
- **THEN** the boot completes

#### Scenario: The embedder hook runs after registration and before launch

- **GIVEN** a `beforeLaunch` hook is supplied
- **WHEN** `bootHarness` runs to launch
- **THEN** `beforeLaunch` MUST run after `assembleCoreRuntime` registers the workflow cohort and before `launchDbos`

### Requirement: Legacy ephemeral rows are cancelled before recovery

The runtime SHALL retain an executor-scoped pre-launch migration
sweep that marks pending legacy ephemeral workflows cancelled before DBOS
recovery while upgrades from binaries that created `ephemeral:*` rows remain
supported. No registered tool or workflow in the new runtime SHALL create an
`ephemeral:*` row.

#### Scenario: Upgrade encounters a pending legacy row

- **GIVEN** a pending `ephemeral:*` workflow owned by the runtime's stable executor id
- **WHEN** the new runtime performs its pre-launch migration hooks
- **THEN** it cancels that row before DBOS recovery starts
- **AND** no ephemeral workflow registration is required to execute it

### Requirement: The DAG snapshot names each step by its plan name

`DagStepState.name` SHALL carry the plan step's human-readable name, not its identifier.
The parent workflow's input already holds the validated plan steps, each of which carries
both an id and a name, so the value requires no new threading.

A step's name is the only field in the snapshot that says what the step is *for* in
language a reader understands; its id is a slug chosen for dependency wiring. Emitting the
id under a field the contract documents as a name leaves every consumer — the durable event
stream's readers and the run-observation seam alike — rendering slugs while believing they
render names.

The `id` field SHALL continue to carry the identifier, so a consumer that needs to join
against ledger rows or dependency lists is unaffected.

#### Scenario: A snapshot step carries its plan name

- **GIVEN** a plan step whose id is a slug and whose name is a human phrase
- **WHEN** a DAG snapshot is emitted for a run of that plan
- **THEN** the step's `name` is the human phrase and its `id` is the slug

#### Scenario: Dependency wiring still uses ids

- **WHEN** a consumer resolves a step's dependencies from a snapshot
- **THEN** the dependency entries and the step `id` values match the plan's identifiers, unchanged by the name correction

### Requirement: Absent snapshot fields stay absent rather than invented

`DagStepState` fields the parent workflow does not hold SHALL be left unpopulated rather
than filled with a substitute. Specifically, the per-step artifact count and summary SHALL
remain absent: the parent has neither at snapshot time, and supplying a placeholder would
make a consumer's rendering confidently wrong rather than honestly incomplete.

#### Scenario: Unheld fields are omitted

- **WHEN** a DAG snapshot is emitted
- **THEN** per-step artifact count and summary are omitted from steps for which the workflow holds no value, rather than defaulted

### Requirement: A `Result` survives a DBOS checkpoint

The harness MUST register the neverthrow classes `Ok` and `Err` with `DBOS.registerSerialization` one time, before
DBOS launches. DBOS saves each workflow input, step output, workflow output, and message with SuperJSON. Without this
registration, SuperJSON does not keep the class of an `Ok` or an `Err`. In that case, a replay gives a plain object that
has no methods of a `Result`.

After the registration, a step and a workflow can return a `Result` as a value. An `err` that a step returns is a
value, not a failure of the step. DBOS records the step as a success. A replay returns the same `err`, and it does not
run the step again. The body MUST use that `err`.

#### Scenario: A replay returns the same err of a step

- **GIVEN** a workflow whose step returned `err(e)`, and a host that stopped after the checkpoint of that step
- **WHEN** DBOS recovers the workflow, and the body runs again
- **THEN** the step does not run again, and the body gets an `Err` whose `isErr()` is `true` and whose `error` is `e`

#### Scenario: The output of a workflow keeps the class of its Result

- **GIVEN** a workflow that returns `err({ kind: "suspended", reason: "payment_required" })`
- **WHEN** the caller reads the output with `getResult`
- **THEN** the caller gets an `Err` whose `isErr()` is `true`, not a plain object

#### Scenario: The registration comes before the launch

- **WHEN** DBOS launches
- **THEN** DBOS already has the serialization recipes of `Ok` and `Err`, and the harness registered each recipe one time

### Requirement: The harness throws only at a DBOS boundary or at the tool dispatch

The harness MUST throw an exception only at these places:

- A step or a workflow that must fail.
- A step that DBOS must retry, because DBOS retries a step only on a throw.
- A tool `execute` body. The tool adapter of the loop changes the throw into an error tool result.
- A model call that fails after its retries. The retry envelope of the provider throws the classified `ProviderError`, and the loop throws it out of the run.

`unwrapOrThrow` MUST be the one bridge from a `Result` to a throw. A failure that must fail a step MUST cross the
DBOS boundary as a throw, as the workspace-root-resolution spec also states. Then DBOS records the step as failed.

The harness MUST catch an exception only at a DBOS boundary, an API boundary, a client boundary, or the tool
adapter of the loop. A DBOS boundary is a workflow body that gets the throw of a failed step or a failed child workflow.
Then the body runs its failure path. An API boundary is an entry point
where a caller outside the harness gets the outcome of a call. A client boundary is a thin wrapper around a call to
code outside the harness, for example the `pg` driver or a third-party SDK. The wrapper changes the throw into an
`err`.

An exception from DBOS, for example `DBOSWorkflowCancelledError`, MUST reach DBOS with no change. The harness MUST NOT
change such an exception into an `err`. A call to a host hook has no `try` and no `catch` around it (see the
host-hooks spec). Thus `executeAnalysis` MUST NOT put a `try` or a `catch` around a hook call.

#### Scenario: A cancel from DBOS reaches DBOS with no change

- **GIVEN** a workflow that an operator cancels while a step body runs
- **WHEN** the next DBOS call of the body throws `DBOSWorkflowCancelledError`
- **THEN** the exception reaches DBOS with no change, and no harness code changes it into an `err`

#### Scenario: A failure that must fail a step crosses as a throw

- **GIVEN** a step body whose workspace root does not resolve
- **WHEN** the step runs
- **THEN** the failure crosses the DBOS boundary as a throw through `unwrapOrThrow`, and DBOS records the step as failed

#### Scenario: A client boundary changes a throw into an err

- **GIVEN** a query that the `pg` driver refuses with an exception
- **WHEN** the wrapper of the query catches the exception
- **THEN** the caller of the wrapper gets an `err`, and it gets no exception

### Requirement: The runtime assembles one shared CitationResolver

`assembleCoreRuntime` SHALL construct one host-agnostic `CitationResolver` from injected configuration and source clients and SHALL thread that same service to every tool and workflow surface that uses citation resolution. Resolver source enablement, timeouts, pacing, cache bounds, and optional Crossref contact identity SHALL be construction-time dependencies and SHALL NOT be read from ambient environment variables. A durable workflow SHALL call the service inside its own named durable step and SHALL NOT construct a `ToolContext` to invoke the agent-facing tool. The API keys of the sources MUST NOT be construction-time dependencies. Each call MUST give the keys that the catalog of its owner gives at the time of the call.

#### Scenario: Agent surfaces share pacing state

- **WHEN** the conversation agent and the run synthesizer resolve citations in the same runtime
- **THEN** both tool instances close over the same resolver service and per-source limiter state

#### Scenario: Workflow uses the service boundary

- **WHEN** a deterministic workflow performs a citation-resolution batch
- **THEN** it invokes `CitationResolver.resolveMany` inside a named durable step
- **AND** it does not call `resolve_citation` or synthesize a tool session

#### Scenario: Crossref identity is injected

- **WHEN** an embedder supplies no Crossref contact identity
- **THEN** the resolver uses public Crossref access without reading an environment variable or hardcoded maintainer address

#### Scenario: Two owners give two NCBI keys

- **GIVEN** a catalog of `u1` that gives the `ncbi` value `k1`, and a catalog of an analysis that gives `k2`
- **WHEN** the chat agent of `u1` and a step of the analysis each resolve a PubMed citation
- **THEN** the PubMed request of the chat agent carries `k1`, and the request of the step carries `k2`

#### Scenario: A new key applies with no restart

- **GIVEN** a runtime that booted with no `ncbi` value
- **WHEN** the host sets the `ncbi` value, and an agent then resolves a PubMed citation
- **THEN** the request carries the new value

### Requirement: The composition root gives one tool output store to each loop

`assembleCoreRuntime` MUST make one tool output store, `createToolOutputStore(pool)`, over the application pool of its conversation deps. It MUST give that store to these consumers:

- the conversation agent, which gives it to its loop-driving tools
- the report agent
- the deps of the sandbox step
- the deps of `executeAnalysis`, which gives it to the run synthesis
- the deps of the data profile

`CoreWorkflowDeps` and `ConversationAssemblyDeps` MUST omit the field, the same as `usageRecorder`. Thus an embedder cannot wire a store that only a part of the agent tree uses.

The sandbox step MUST give the store to `SandboxAgentBuildContext` and to each loop that it runs. These loops are the task and the two post-step continuations. When the step has a store and the agent of `buildAgent` does not declare `read_tool_output`, the step MUST log one warn.

The chat turn MUST give its root loop a store over the pool of its deps. `prepareChatTurn` makes the thread history over that pool in the same way. The realization holds no state apart from its table. Thus two instances over one pool read and write the same rows.

#### Scenario: The loops of a run share one table

- **GIVEN** a runtime that `assembleCoreRuntime` built
- **WHEN** a sandbox step and the run synthesis each cut a long result
- **THEN** each kept text lands in `cortex_tool_outputs` of the application pool, under the analysis of the run

#### Scenario: An embedder cannot give a store to one bag

- **WHEN** an embedder types a literal of `CoreWorkflowDeps` with a `toolOutputStore` field
- **THEN** the typecheck fails

#### Scenario: An agent that lacks the read tool is reported

- **GIVEN** an embedder whose `buildAgent` gives the store to no agent
- **WHEN** a sandbox step runs
- **THEN** the step logs one warn, and its loop keeps no text

#### Scenario: A chat turn keeps the text of its root loop

- **GIVEN** a chat turn whose tool gives a result of 50,000 characters
- **WHEN** the turn runs
- **THEN** the stored round holds the excerpt, and `cortex_tool_outputs` holds the whole text under the reference of the excerpt

### Requirement: Step scheduling is dependency-gated, failure-isolated, and free of a budget

`executeAnalysis` MUST start each step's child workflow when all of its
`depends_on` steps have completed, with no wave barrier. The scheduler admits
no step against a resource budget. The step agent acquires its sandbox, and the
sandbox-leases capability admits each lease against the budget. A computed
topological level can be persisted and emitted for UI layout, but it MUST NOT
gate execution.

A step can settle as `failed` or as `blocked`, or its child can throw for a cause that is not a suspension. Such a
settlement MUST NOT cancel the in-flight siblings, and it MUST NOT stop the scheduler. The parent MUST record the step
as failed. It MUST continue to await the in-flight children, and it MUST dispatch each step that becomes
dependency-satisfied.

Only the failed step's transitive dependents are affected — they can never become
dependency-satisfied (a failed step never enters the completed set) and MUST
never be dispatched. The parent MUST run a dispatch round after every child
settlement, not only after completions. The run-level `failureReason` MUST
record the first failure in checkpointed settlement order. The per-step errors ride
on the step ledger and the DAG snapshot.

The halt cascade cancels each in-flight child with an explicit `DBOS.cancelWorkflow`, and it stops the scheduler. The
parent MUST start the halt cascade only on these paths:

- A child settles as a suspension, as a result or as a throw. The parent knows this from the typed suspension message
  of the child (see the workflow-suspension spec).
- An external cancel stops the run.

#### Scenario: A ready step starts without waiting for an unrelated sibling

- **GIVEN** a step whose single dependency has just completed
- **WHEN** the scheduler recomputes the ready set
- **THEN** that step starts immediately even if an unrelated step is still running

#### Scenario: A ready step starts while the leases hold the budget

- **GIVEN** a budget of `{ cpu: 4, memoryGb: 8 }`, and two in-flight steps whose leases hold the full budget
- **WHEN** a third step becomes dependency-satisfied
- **THEN** the scheduler starts the third step at once
- **AND** the `acquire_sandbox` call of the step waits for a grant until a lease frees capacity

#### Scenario: A failure dooms only its transitive dependents

- **GIVEN** a plan `A → B → D` and `A → C → E` where B and C run concurrently after A completes
- **WHEN** B settles as `failed` while C is still running
- **THEN** C keeps running, E is dispatched when C completes, and D is never dispatched
- **AND** the run finalizes `partial` with per-step errors on the ledger and `failureReason` recording B's failure

#### Scenario: A thrown child is treated exactly like a failed step

- **GIVEN** two independent in-flight steps
- **WHEN** one child workflow throws for a cause that is not a suspension
- **THEN** its step is recorded failed with the thrown error, the sibling is not canceled, and scheduling continues

#### Scenario: A blocker is treated exactly like a failed step

- **GIVEN** a plan with a blocked step and an independent ready sibling
- **WHEN** the step settles `blocked`
- **THEN** only the blocked step's transitive dependents are never dispatched and the independent sibling still runs

#### Scenario: A suspension still halts the run

- **GIVEN** three in-flight children
- **WHEN** one child settles as a suspension
- **THEN** the parent cancels the other in-flight children with `DBOS.cancelWorkflow`, and it dispatches no more steps

#### Scenario: A suspension that comes as a throw halts the run

- **GIVEN** a child that sent a typed suspension message and then canceled itself
- **WHEN** `getResult` of that child throws `DBOSWorkflowCancelledError`
- **THEN** the parent identifies the settlement as a suspension, and it starts the halt cascade

### Requirement: The DAG snapshot gives the start of each step and the synthesis

`DagStepState` MUST give an optional `startedAt`, an ISO 8601 time. The parent MUST read a checkpointed clock when it dispatches a step. Each later `data-dag-state` snapshot MUST carry that time for the step. A step that was never dispatched MUST have no `startedAt`. A replay MUST give the same `startedAt`.

A run whose input enables synthesis MUST have one more entry in `steps` of each snapshot, after the plan steps. The entry MUST have these values:

- `id`: `synthesis`, the reserved step id of the synthesis ledger row
- `name`: `Synthesis`
- `agent`: `run-synthesizer`
- `level`: the wave of the synthesis ledger row
- `dependsOn`: the id of each plan step
- `status`: `pending` while the scheduler runs

The parent MUST write one snapshot when the synthesis starts, with the entry `running` and its `startedAt`. It MUST write one snapshot when the synthesis ends, with `durationMs`. The end status MUST come from the synthesis outcome:

- `produced` gives `completed`.
- `skipped_no_summaries` and `skipped_blocker` give `skipped`.
- `failed` gives `failed`, with the `error` of the outcome.

When the synthesis does not run, because no step completed, the parent MUST write one snapshot with the entry `skipped`. A run whose input disables synthesis MUST have no synthesis entry.

The new clock reads and the new snapshot writes are operations of the body. Thus they MUST go behind one `DBOS.patch`. A run that started before the patch MUST replay its recorded operations. Its snapshots then carry no `startedAt` and no synthesis entry.

#### Scenario: A dispatched step carries its start

- **GIVEN** a run whose step A is dispatched
- **WHEN** the parent writes the next snapshot
- **THEN** the entry of A has a `startedAt`, and a step that waits for A has none

#### Scenario: The synthesis entry follows the synthesis

- **GIVEN** a run with synthesis enabled, whose steps complete
- **WHEN** the synthesis starts and then produces its result
- **THEN** a snapshot holds the `synthesis` entry as `running` with a `startedAt`
- **AND** a later snapshot holds it as `completed` with a `durationMs`

#### Scenario: A run with no completed step skips the synthesis

- **GIVEN** a run with synthesis enabled, whose one step fails
- **WHEN** the scheduler ends
- **THEN** the last snapshot holds the `synthesis` entry as `skipped`

#### Scenario: An ad hoc run has no synthesis entry

- **WHEN** a run whose input disables synthesis writes a snapshot
- **THEN** the snapshot holds no `synthesis` entry

#### Scenario: A run from before the patch replays

- **GIVEN** a run that started before the patch, and that the host recovers after the upgrade
- **WHEN** the body replays
- **THEN** the replay meets its recorded operations, and the run continues with no `startedAt` and no synthesis entry
