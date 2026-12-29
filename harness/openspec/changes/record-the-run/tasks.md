# Tasks

## 1. The rows of the steps (E5, E14)

- [ ] 1.1 Let `updateStepExecution` and the upsert of `insertStepExecution` change only a row with no `completed_at`, and let `updateStepExecution` give whether the row changed. Verify with the scenarios of "A step row ends one time" against a real database, red first
- [ ] 1.2 Replace `sweepPendingStepExecutions` and `cancelRunningStepExecutions` with `endOpenSteps`. Verify its scenarios, and a first write of a step at the same time in two sessions
- [ ] 1.3 Count the outcome of a step only where its row ended. Verify with a cancel before the last write of a step, and with a last write between the read of the canceler and its transaction: one outcome each

## 2. The facts of a run

- [ ] 2.1 Give `run_started` a person that can be absent, and the gap `no-person`. Verify with `entryOf`
- [ ] 2.2 Write `runEndFacts` in `src/execution/run-facts.ts`. Verify each row of E4 against a real database
- [ ] 2.3 Make the recorder before the assembly in `bootHarness`, and give it to the launch, the body, and the canceler. Verify with the typecheck and the boot test

## 3. The places

- [ ] 3.1 Keep `plan_approved` in the transaction of the launch (E1). Verify the three launches
- [ ] 3.2 Keep `run_started` before the first step, with the folders of the view (E2, E9). Verify two folders, a port that fails, a port with no answer, a database that is away, and a summary with a lone surrogate
- [ ] 3.3 End the open steps and keep the facts in the transaction of `persist-final-status` (E3, E4, E5). Verify a run with a completed, a blocked, a reused, a never started, and a dead step
- [ ] 3.4 Keep the end on the failed path (E6). Verify a status write that always fails, a later cancel, and a failed read
- [ ] 3.5 Make one transaction of the end of the canceler (E3, E7, E12, E13). Verify a cancel while a step runs, before the body starts, at the same time as the end of the body, with a failed `recordIn`, of a row with no person, and of a paused run that a retry continues
- [ ] 3.6 Keep the end of the old run in the body of the retry when the workflow of the end gave up (E13). Verify with a workflow that failed at each try
- [ ] 3.7 Let `work.stop` reject when the run did not end, and say in the terminal app that the person can abort again (E11). Verify the first and the second stop

## 4. The recorder

- [ ] 4.1 Set the time of a snapshot after the mark, and not for a gap that the log has with another content (N4). Verify the two, red first

## 5. The durability

- [ ] 5.1 Stop a real process while the body waits for the store, and start a second one (E8). Verify the state `PENDING` after the stop, and one entry for the start and one for the end in the requests to the log
- [ ] 5.2 Compare the operations of a run with a log and with none (E10)
