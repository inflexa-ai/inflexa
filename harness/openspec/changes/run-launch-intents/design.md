# Design

## Context

PR #1095 built launch intents before main had a dispatch token. Main now has these facts, and the design rests on them:

- Each reservation of a plan run writes a `dispatch_token` on the run row (`src/state/runs.ts`, `renewDispatchToken`), and the workflow input carries it.
- The first step of the workflow claims the run under that token (`claimRun`). A second claim with the same token holds again.
- After a claim, a renewal, a reopen, a fail of a dispatch, and the boot repair refuse the run (`run-retry`, "A claimed run takes no dispatch write").
- The workflow id is the run id, thus DBOS starts at most one workflow for a run.

Two dispatchers of one run can meet at a boot. DBOS recovers the chat turn that launched the run, the launch call runs again, and it renews the token and authorizes again. At the same time, the boot resolves the intent of the first dispatch. PR #1095 did not handle this pair.

## Goals / Non-Goals

**Goals:** one owner for each launch, one place that writes and deletes the intent of a launch, and no new state machine beside the token.

**Non-Goals:**
- The `approve-plan` provenance event and the approval record of a launch that a crash stops. Main loses both in the same window today, after the start and before the emit (`src/app/approve-plan.ts:102-107`). The event belongs to #1106 (the event table and the replay of the recorder).
- The takeover of an intent whose executor never boots again. DBOS leaves the workflows of such an executor too. After a scale-down, a person cancels such a run.

## Decisions

1. **The launcher keeps the intent.** `createDbosRunLauncher` stores the intent, starts the workflow, and deletes the intent. It is the one module that knows the engine and the executor id (`DBOS.executorID`), and each launch of a plan run goes through it: plan mode, ad hoc mode, retry, approval, and the CLI replay. `harness-durable-runtime` forbids the engine import in a tool, which PR #1095 needed. A throw of the store is a throw of the launch, thus the present failure path of each caller fails the run and revokes the session. `LaunchOptions.dispatchToken` says that the launch is of a run row. Alternative: calls in each caller, as in PR #1095. Two callers then hold the same four-branch protocol.

2. **The boot claims, then starts.** One `UPDATE` sets `claimed_token` to the token of the intent when the run is `running`, holds that token, has no other claim, and has no workflow row. Then the boot launches with the same run id. The rerun of a launch call then either comes first (new token, the claim takes no row) or comes second (the renewal refuses, and the call gives the run). The claim is on behalf of the workflow: its own first step holds again under the same token. A process that stops between the claim and the start leaves the intent, and the next boot claims and starts again. Alternative: launch with no claim. A rerun can then renew the token between the read and the start, the workflow finds itself superseded, and the run fails although nothing was wrong.

3. **A start that fails at the boot fails the run.** It fails only while the run holds this claim and no workflow exists. The session is then revoked. The failure also releases the claim, because no workflow holds the run: a retry attempt reads a claim as proof of a start, and it would answer each replay with a run that never started. There is no attempt counter, no expiry, and no lease. DBOS recovers a workflow of any age, and an intent obeys the same rule.

4. **The intent is a row of its own table**, keyed by `run_id`, with a cascade from `cortex_runs`. The input is large and lives for milliseconds, and an update of a wide run row would keep it in dead tuples of a hot table. The input column is `JSON`, not `JSONB`: it gives back each value of a JSON-safe input, and it accepts the `\u0000` escape that `JSONB` refuses. A field that is `undefined` is absent after the read, and the workflow treats the two in the same way. No query reads inside it.

5. **The input is not validated again at the boot.** Our own code wrote the row, and DBOS recovers the same value from its own table with no validation. A schema copy of `ExecuteAnalysisInput` would be a second definition that must stay in step.

6. **A refused store is a launch that started nothing.** The repair now runs beside each live launch, thus it can fail a run whose authorization takes longer than the grace. The store then takes no row, because the run is not `running`, and the launcher throws `LaunchRefusedError`. The caller cannot fail the run again, and today it reads that as "a workflow can exist" and keeps the session. The error says that this dispatch started no workflow and never will, thus the caller revokes the session.

7. **The repair locks, then decides.** The repair locks its candidates in one statement and tests the intent and the workflow row in the next one, in one transaction. One statement alone tests the other tables in a snapshot from before the lock wait. A store that commits during that wait would then lose its run after the start.

   The boot sets the claim before the workflow exists, thus a claim alone no longer proves that the workflow did work. The proof is the recorded `dispatch-fence` step of the workflow. A run whose workflow ended without that step fails, with or without a claim.

8. **The orphan repair spares a current intent while no workflow exists, and runs on the sweep timer.** Once the workflow exists, the intent has no purpose. Without the timer, a process that stops before the intent and boots again inside the 5 minutes leaves the run `running` until some later boot. The repair is already safe beside live launches, because the boot of a sibling replica runs it beside them today.

## The boot pass

```
for each { runId, dispatchToken } of the intents of this executor, oldest first:
    input = claim(runId, dispatchToken)          // null: ended, replaced, or its workflow exists
    if input:
        launch(runId, input)  -- throws --> failed = fail the claimed run with no workflow
                                            failed: revoke(input.runSession)
    delete the intent (runId, dispatchToken)
    a store error at any point: log, keep the intent, next
```

The list reads the ids only, and each input is read alone, thus the memory is one input. The intents are those of the launches in flight at the stop and of the live starts that threw, thus the loop is sequential.

## Responsibility map

| # | Rule | Enforced by | Test | Findings |
| --- | --- | --- | --- | --- |
| M1 | No plan-run workflow starts before its intent is stored, and a failed store starts nothing | `dbos-run-launcher.ts` `withIntent` | `execution/test/launch-intents.test.ts` M1 | |
| M2 | Only the dispatch that holds the token stores an intent. A newer intent replaces an older one, never the reverse | `state/launch-intents.ts` `storeLaunchIntent` | `state/test/launch-intents.test.ts` store, `execution/test/launch-intents.test.ts` M2 | |
| M3 | An intent is deleted only by its token, and only after its workflow exists, its run ended, or a newer dispatch holds the run | `deleteLaunchIntent` | `state/test/launch-intents.test.ts` delete, `execution/test/launch-intents.test.ts` M3 | |
| M4 | The boot starts a run only after one atomic claim under the token of the intent, with no workflow row | `claimLaunchIntent`, `start-intended-runs.ts` | `state/test/launch-intents.test.ts` claim, `execution/test/launch-intents.test.ts` M4 | |
| M5 | One dispatch starts the workflow when a rerun of the launch call and the boot meet, in each order | `claimLaunchIntent`, `renewDispatchToken` | `execution/test/launch-intents.test.ts` M5 | |
| M6 | A claimed run with no workflow always has an intent, thus it never stays `running` past the next boot of its owner | `deleteLaunchIntent`, `startIntendedRuns` | `execution/test/launch-intents.test.ts` M6, `runtime/test/launch-window.test.ts` resume | |
| M7 | A start that fails at the boot fails the run and revokes its session, and never fails a run whose workflow exists. The failure releases the claim, thus a retry attempt can start the run | `failClaimedLaunch`, `startClaimedRun` | `execution/test/launch-intents.test.ts` M7, `runtime/test/launch-window.test.ts` fail, `state/test/launch-intents.test.ts` retry attempt | DB1, K5, X5 fixed. X6, K6, T3, DB9 rejected |
| M8 | Only the owner starts, fails, or deletes. The repair of another executor spares a current intent while no workflow of its run exists | `listLaunchIntents`, `claimLaunchIntent`, `reconcileOrphanedRuns` | `execution/test/launch-intents.test.ts` M8, `state/test/launch-intents.test.ts` | |
| M9 | A run that stops before its intent fails after the grace with no other boot | `runtime/boot.ts` sweep timer | `runtime/test/launch-window.test.ts` M9 | |
| M10 | One failed intent does not stop the others or the boot | `startIntendedRuns` catch of each intent | `execution/test/launch-intents.test.ts` M10 | |
| M11 | The migration only adds. An older image that runs continues beside it. An older image cannot boot after it, because the migrator refuses a migration that it does not know | `migrations/20261222150000_launch_intents.ts` | `state/test/launch-intents.test.ts` older image | DB2 fixed (text) |
| M12 | A launch whose store is refused starts no workflow and revokes its session, also when the repair failed its run during a slow authorization, and also when a newer dispatch started the workflow | `LaunchRefusedError`, `launchReservedRun`, cli `triggerAnalysisRun` | `tools/test/execute-analysis.test.ts` M12, cli `run.test.ts` | X4, K1, DB4 fixed |
| M13 | The repair and the store of one run are serial: exactly one of them takes the run | `reconcileOrphanedRuns`, `storeLaunchIntent` | `state/test/launch-intents.test.ts` races | |
| M14 | A run whose workflow ended without its recorded `dispatch-fence` step fails at the next repair, also when the boot claimed it or its intent stays | `reconcileOrphanedRuns` | `state/test/launch-intents.test.ts` ended workflow | K2, DB3 fixed |

### Access

| Caller | Action | Owner of the data | Answer |
| --- | --- | --- | --- |
| The launcher of executor A | Store, delete | The dispatch of A | Yes, under its token |
| The boot of executor A | Claim, start, fail, delete | Executor A | Yes |
| The boot or the timer of executor B | Any change of an intent of A or of its run | Executor A | No |
| An older image that already runs, any executor | Nothing: it repairs at its boot only, and it cannot boot after the migration | The run | The next boot of a new image resolves the intent |
| An older image that boots after an operator removed the migration record | Fail the run after the grace | The run | Yes, it does not know intents. The boot of A then finds a `failed` run and deletes the intent |
| A person who cancels, an analysis purge | End or delete the run | The run | Yes. The boot starts nothing |
| A host route, an agent | Read an intent | Executor A | No surface gives it. The input holds the `RunSession`, as the DBOS input table does |

### Copies

| Copy | Key | Writer | Invalidation | Maximum staleness |
| --- | --- | --- | --- | --- |
| The workflow input in the intent | `run_id` + dispatch token | The launcher | The token of the run row differs, the run is not `running`, or the workflow row exists | One launch. After a stop, a failed start, or a cancel inside the launch: until the next boot of the owner, which deletes it |

### Concurrency

| Operation A | Operation B | Result |
| --- | --- | --- |
| The boot claims | A rerun of the call renews the token | The run row lock orders them. Claim first: the renewal refuses, the call gives the run. Renewal first: the claim takes no row |
| The boot starts | A live launch with the same token starts (a rerun that saved its intent before the list) | Same workflow id: DBOS runs one. Both delete the same intent |
| An older dispatch stores its intent | A newer dispatch renews | Store first: the newer intent replaces it. Renewal first: the store takes no row and the launch fails |
| An older dispatch deletes its intent | A newer dispatch stores | The delete names the older token, thus it takes no row |
| The boot claims | A person cancels | Cancel first: no row. Claim first: the run is `canceled`, and the workflow ends at its claim with no work |
| The boot claims | The repair of a sibling | A current intent and then the claim both refuse the repair |
| A slow authorization passes the grace | The repair on the timer | The run is `failed`. The host refuses at `setRunMandate`, or the store refuses: no workflow, and the session is revoked |
| The launch stores its intent | The repair fails the run | The run row lock orders them. Store first: the repair sees the intent and spares the run. Repair first: the store takes no row |
| The process stops between the claim and the start | The next boot | The claim holds again under the same token, and the workflow starts |
| The process stops between the start and the delete | DBOS recovers the workflow | The boot sees the workflow row and only deletes |
| Two processes with one executor id | Both boot | Not supported, as in DBOS. The workflow id still gives one workflow |

## Risks / Trade-offs

- [An executor id that never returns keeps its run `running` and its plan slot taken] → A person can cancel the run, which frees the slot. Cortex runs as a StatefulSet, thus only a scale-down removes an id.
- [A rollback to an older image in the milliseconds between the claim and the start leaves a claimed run that the older repair does not fail] → The next boot of a new image starts it, or a cancel ends it.
- [A stop between the failure of a run and the revoke leaves its session live] → No later step revokes it. The run is terminal, thus no workflow uses the session.
- [The repair runs between the two writes of a cancel, before the workflow recorded its claim] → The run is `failed` and not `canceled`, and its mandate is not revoked. No work ran. Main has the same race for an unclaimed run.
- [A start that throws in a live host while the failure write also fails] → The current intent spares the run from the timer, and the next boot of the owner starts it.
- [Two more statements for each launch] → One insert and one delete by primary key, beside an authorization call to the host.

## Migration Plan

Add the table with no backfill. The foreign key takes `SHARE ROW EXCLUSIVE` on `cortex_runs` until the migrator commits. In a test container, the measured time is 1.2 ms (p50) and 2.0 ms (maximum) beside 6 writers on 1,000,000 runs. With 1,000,000 runs, 526 of them `running`, and 3,156,000 steps, the repair takes 3.0 ms (p50) and 4.0 ms (p95). While one ended run with a recorded claim stays, it takes 4.9 ms and 5.9 ms. The read of the steps is a lookup by the run id, because a hashed plan reads the complete step index. The repair turns JIT off, because the cost estimate starts it on each pass. Without the two changes, the second case takes 191 ms. The repair runs one time each minute. Behind an open transaction that wrote to `cortex_runs`, the migration waits for a maximum of 5 seconds, and new writers wait behind it. Then the boot fails, and it is safe to run again. An older image that already runs never writes or reads the table.

An older image cannot boot after this migration, the same as after each earlier one: the migrator stops at a recorded migration that it does not know. A rollback, or a restart of an older replica, first needs `DELETE FROM cortex_migration WHERE name = '20261222150000_launch_intents'`. The table stays, and the next boot of a new image records the migration again.

## Questions for the user

All are answered (2026-12-22):

- **Q1. An executor that never boots again.** The owner-only rule of the issue stays. After a scale-down, a person cancels such a run.
- **Q2. The `approve-plan` event of a resumed launch.** It stays out of this change. It belongs to #1106.
- **Q3. The repair on the timer (M9).** It is in this change.
