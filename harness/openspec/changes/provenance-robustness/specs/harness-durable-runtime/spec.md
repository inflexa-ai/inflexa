# Spec Delta

## MODIFIED Requirements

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
7. `resumePendingRunLaunches(pool, runtime.workflows.executeAnalysis, deps.core.conversation.runLauncher, bootLog, { executorId: deps.dbos.executorId, provenance: deps.core.provenance })` —
   resumes each `running` run whose post-authorization launch intent survived a
   host crash before `DBOS.startWorkflow` persisted its workflow row, reusing
   existing `runtime.workflows.executeAnalysis`, `deps.core.conversation.runLauncher`,
   `deps.dbos.executorId`, and `deps.core.provenance` with no new `BootHarnessDeps` field,
8. `reconcileOrphanedRuns(pool)`.

The boot MUST NOT read the agent catalog and MUST NOT validate skills. A
defect of the built-in content fails a CI test, and custom content never
stops the boot (refer to the `agent-catalog` and `skill-store` capabilities).

Boot-step failures MUST propagate to the caller (the embedder's composition
root releases whatever it acquired). Only `shutdown` swallows per-step failures.
The post-launch repairs of steps 7 and 8 are the exception: a per-intent or
reconciliation failure MUST be logged and MUST NOT stop the boot.

`resumePendingRunLaunches` MUST prune terminal and already-launched intents in
one combined statement (idempotently emitting any persisted `approve-plan`
provenance event for already-launched workflows), atomically fail exhausted
(`attempts >= 5`) or expired (`age >= 10 min`) unlaunched intents so they cannot
wedge `idx_cortex_runs_active_plan`, and claim remaining pending intents in
bounded cursor-paginated batches (`LIMIT 50`, `FOR UPDATE OF li SKIP LOCKED`,
excluding existing `dbos.workflow_status` rows, honoring a 15-second grace for
intents owned by another live executor while recovering same-executor intents
immediately). Corrupt intents in a batch MUST be failed and deleted atomically
in one batch statement. Valid intents MUST launch through `runLauncher.launch`
under their exact original `runId` as `workflowId`, idempotently emit any
persisted `approve-plan` event, and delete the intent on launch success; a
transient launch error leaves the intent with incremented `attempts` for a later
boot without re-claiming it in the same boot pass.

`reconcileOrphanedRuns` MUST set `failed` on each `running` run that started
more than `ORPHANED_RUN_GRACE_MS` (5 minutes) ago and that has no
`dbos.workflow_status` row and no non-exhausted, non-expired
`cortex_run_launch_intents` row. Such a run reserved its row, but its workflow
never started (for example a crash before authorization completed). Thus nothing
will ever settle it, and it holds the active-plan slot of its plan. A run whose
workflow row or active launch intent exists MUST stay untouched by orphan
reconciliation. The grace keeps a launch that is between its reservation and its
workflow start from being failed.

#### Scenario: A post-authorization launch intent resumes under its original run id on boot

- **GIVEN** a `running` run with a valid `cortex_run_launch_intents` row and no `dbos.workflow_status` row
- **WHEN** `bootHarness` executes after `launchDbos`
- **THEN** `resumePendingRunLaunches` invokes `runLauncher.launch(runtime.executeAnalysis, { workflowId: runId }, input)` and removes the intent row
- **AND** the run is not marked failed by `reconcileOrphanedRuns`

#### Scenario: A corrupt launch intent fails only its own run without bricking boot

- **GIVEN** a `running` run whose `cortex_run_launch_intents.input_json` fails validation
- **WHEN** `bootHarness` runs `resumePendingRunLaunches`
- **THEN** that run is marked `failed`, its corrupt intent row is deleted, an error is logged, and `bootHarness` completes normally

#### Scenario: A run whose workflow never started is failed at boot

- **GIVEN** a `running` run that started 10 minutes ago and has neither a `dbos.workflow_status` row nor a `cortex_run_launch_intents` row
- **WHEN** the harness boots
- **THEN** the run is `failed`, and a new launch of its plan can reserve a run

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
