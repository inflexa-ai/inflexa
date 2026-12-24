## 1. The state

- [ ] 1.1 The end of a paused run in a transaction, with its lock and the test of the pause
- [ ] 1.2 The lock of a run for a resume
- [ ] 1.3 `retriedBy` in each read of a run row

## 2. The resume

- [ ] 2.1 The cause and the person of a refusal, and the person of each wait
- [ ] 2.2 The messages of a resume of a run under the lock

## 3. The retry

- [ ] 3.1 The retry of a paused run in the transaction of the launch
- [ ] 3.2 `endRetriedRun` of the canceler, and the cancel of a run that did not start
- [ ] 3.3 The first step of the new run
- [ ] 3.4 `cli/src/server/routes/runs.ts`, the sentence of `run_not_failed`: "Only a failed, partial, canceled, or paused run is retried."
