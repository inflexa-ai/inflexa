## 1. The failing tests

- [x] 1.1 `leases.test.ts`: a transient refusal of the labels and of the read volume, for an analysis and for an index root, waits in `retrying`, and the machine starts after the timer
- [x] 1.2 `leases.test.ts`: a release ends the wait, a hold shows as `paused` and a resume starts the machine, and the schedule grows with each outage in a row
- [x] 1.3 `create-sandbox.test.ts`: `labels_refused` carries `transient`
- [x] 1.4 `run-script.test.ts`: an outage after a write gives the card, the event, and the outage
- [x] 1.5 `pause.test.ts` (DBOS): the record of a script and of a sibling call folds before the wait, and a crash during the wait gives the same record and does not run the script again

## 2. The start of a machine

- [x] 2.1 `labels_refused` carries `transient`, and the two gates give the outcome `outage`
- [x] 2.2 `start` waits through `workPause`, with `resumable: false` for an index root
- [x] 2.3 The mirror compares the topic and the state, and it gives the true end

## 3. The record of a call that met a failure of the host

- [x] 3.1 The step records the failure of the host as an output
- [x] 3.2 The loop folds the records of a cut reply
- [x] 3.3 `run_script` gives its card and its record before the outage

## 4. The end

- [x] 4.1 The doc comments: `GateFailure.transient` (`src/lib/hooks.ts`) names the two gates that wait, and `foldCallRecord` (`src/tools/define-tool.ts`) says that a call that met a failure of the host can carry a record
- [x] 4.2 Typecheck, lint, format, and the tests of the changed files
