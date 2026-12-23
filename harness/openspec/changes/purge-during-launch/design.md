# Design

## Context

`purgeAnalysis` collects the workflow ids, cancels and deletes the workflows, and then deletes the rows in one transaction. `lockForLaunch` locks the thread and then the plan. The purge deletes the threads and later locks the plans, in the same order.

## Decisions

1. **One lock, on the row of the analysis, as the first data access of each of the two transactions.** The launch takes `FOR SHARE`, thus launches do not wait for each other here. The purge takes `FOR NO KEY UPDATE`. A lock of the plans is not enough: an ad hoc launch inserts a new plan, which no earlier lock covers.
   The row can be absent, for example for an analysis with chats and no plan. Thus the purge makes the row and locks it in one statement, and it deletes the row at its end. A first launch makes the row before its transaction, thus it waits for the purge there, and it then starts after the purge.
2. **The purge does not take `FOR UPDATE`.** That mode also stops each insert with a foreign key to the analysis, for example of a report version. Such a transaction can hold a row that the purge deletes, and the two then deadlock.
3. **The purge is `READ COMMITTED`,** the same as the launch. With a stricter default of a host, the second read would use a snapshot from before the wait.
4. **The purge fails for a run that it did not collect.** It cannot delete that workflow inside its transaction, because the engine owns the workflow rows. A loop would run for as long as a host starts work. No `cortex_*` row is gone, thus a second call finds the run.
5. **A launch that waited finds no plan.** The key of `cortex_runs` to the plan refuses its insert, the launch gives its failure of today, and it revokes its authorization. A retry finds no thread, and it gives `thread_not_found`. Each lock wait of a launch and of a purge ends after 10 s with an error, and the caller tries again.
6. **Only a run is found.** A chat turn or a data profile does not take this lock at its start. The precondition for the host stays for them.
7. **A subscription to a run that is active already is under the same lock.** A launch that gets an active run subscribes its thread after its reads. Without the lock, that write could come after the deletes, and no row would name it.

## Risks / Trade-offs

- [The workflows of the collected runs are gone when the purge fails] → The rows stay, and the next purge deletes them. The same is true for each failure of that stage today.
- [A write of the row of the analysis waits for a launch] → The transaction of a launch takes about 100 ms, and it calls no service.
