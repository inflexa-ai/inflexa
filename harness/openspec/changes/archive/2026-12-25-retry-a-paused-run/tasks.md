## 1. The state

- [x] 1.1 The end of a paused run in a transaction, with its lock and the test of the pause
- [x] 1.2 The lock of a run for a resume
- [x] 1.3 `retriedBy` in each read of a run row

## 2. The resume

- [x] 2.1 The cause and the person of a refusal, and the person of each wait
- [x] 2.2 The messages of a resume of a run under the lock

## 3. The retry

- [x] 3.1 The retry of a paused run in the transaction of the launch
- [x] 3.2 The workflow `endRetriedRun`, its enqueue in the transaction of the launch, and its place in the purge
- [x] 3.3 The wait of the new run for that end
- [x] 3.4 `cli/src/server/routes/runs.ts`, the sentence of `run_not_failed`: "Only a failed, partial, canceled, or paused run is retried."
