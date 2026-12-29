# Tasks

## 1. The rows of the steps (E5, E14)

- [x] 1.1 Let `updateStepExecution` and the upsert of `insertStepExecution` change only a row with no `completed_at`, and let `updateStepExecution` give whether the row changed. Verify with the scenarios of "A step row ends one time" against a real database, red first
- [x] 1.2 Replace `sweepPendingStepExecutions` and `cancelRunningStepExecutions` with `endOpenSteps`. Verify its scenarios, and a first write of a step at the same time in two sessions
- [x] 1.3 Count the outcome of a step only where its row ended. Verify with a cancel before the last write of a step, and with a last write between the read of the canceler and its transaction: one outcome each
- [x] 1.4 Let the purge lock the runs of the analysis before it deletes a step. Verify with a purge and a cancel at the same time, red first

## 2. The facts of a run

- [x] 2.1 Give `run_started` a person that can be absent, and the gap `no-person`. Verify with `entryOf`
- [x] 2.2 Write `runEndFacts` in `src/execution/run-facts.ts`. Verify each row of E4 against a real database
- [x] 2.3 Make the recorder before the assembly in `bootHarness`, and give it to the launch, the body, and the canceler. Verify with the typecheck and the boot test

## 3. The places

- [x] 3.1 Keep `plan_approved` in the transaction of the launch (E1). Verify the three launches
- [x] 3.2 Keep `run_started` before the first step, with the folders of the view (E2, E9). Verify two folders, a port that fails, a port with no answer, a database that is away, and a summary with a lone surrogate
- [x] 3.3 End the open steps and keep the facts in the transaction of `persist-final-status` (E3, E4, E5). Verify a run with a completed, a blocked, a reused, a never started, and a dead step
- [x] 3.4 Let `persist-final-status` wait for the database, and let the failed path keep nothing (E6). Verify more refusals than a fixed limit, a cancel during the wait, and a refusal for good with a later cancel
- [x] 3.5 Make one transaction of the end of the canceler (E3, E7, E12). Verify a cancel while a step runs, before the body starts, at the same time as the end of the body, with a failed `recordIn`, and of a row with no person
- [x] 3.6 End the open steps of a paused run and keep its end in the transaction of the launch of its retry (E3). Verify a launch whose facts are refused, the next one, an end of the old work that gives up, and a wait for it that fails
- [x] 3.7 Let `work.stop` reject when the run did not end, and say in the terminal app that the person can abort again (E11). Verify the first and the second stop

## 4. The recorder

- [x] 4.1 Set the time of a snapshot after the mark, and not for a gap that the log has with another content (N4). Verify the two, red first

## 5. The durability

- [x] 5.1 Stop a real process while the body waits for the store, and start a second one (E8). Verify the state `PENDING` after the stop, and one entry for the start and one for the end in the requests to the log
- [x] 5.2 Compare the operations of a run with a log and with none (E10)

## 6. The ends that a first review found

- [x] 6.1 Let the seed and the first write of a step insert only for a run that is `running`, and let `recordStepModels` change only a row with no end (E5, E15). Verify each one against the end of the run in the two orders, red first
- [x] 6.2 Lock the row of the run as the first statement of each transaction that ends a run or its steps, with its level and its limits (E16). Verify a cancel on a host with REPEATABLE READ, and the limits of each holder of that lock
- [x] 6.3 End steps in the canceler only with the row of the run (E3). Verify a transaction that fails one time, and the events and the acts of the second try
- [x] 6.4 Keep each end of a run with one function, in the transaction that ended the row (E3). Verify each writer with a refused fact
- [x] 6.5 Let a step row that no parse accepts cost only the ends of the steps (E4). Verify with a row of an unknown status
- [x] 6.6 Give the end of the steps the failed steps of the last states, also in a body that failed (E5). Verify with a first end of the steps that fails
- [x] 6.7 Let an empty user id be no person, for the start and for the approval of a run (E12). Verify with `entryOf`
- [x] 6.8 Give 5 tries to each error of the end of the body that no rule knows (E6). Verify one refused login with the engine, red first, and the waits
