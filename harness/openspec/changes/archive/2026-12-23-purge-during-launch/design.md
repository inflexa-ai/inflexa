# Design

## Context

`purgeAnalysis` collects the workflow ids, cancels and deletes the workflows, and then deletes the rows in one transaction. `lockForLaunch` locks the thread and then the plan. The purge deletes the threads and later locks the plans, in the same order.

## Decisions

1. **One lock, on the row of the analysis, as the first data access of each of the two transactions.** The launch takes `FOR SHARE`, thus launches do not wait for each other here. The purge takes `FOR NO KEY UPDATE`. A lock of the plans is not enough: an ad hoc launch inserts a new plan, which no earlier lock covers.
   The row can be absent, for example for an analysis with chats and no plan. Thus the purge makes the row and locks it in one statement, and it deletes the row at its end. A first launch makes the row before its transaction, thus it waits for the purge there, and it then starts after the purge.
2. **The purge does not take `FOR UPDATE`.** That mode also stops each insert with a foreign key to the analysis, for example of a report version. Such a transaction can hold a row that the purge deletes, and the two then deadlock.
3. **The purge is `READ COMMITTED`,** the same as the launch. With a stricter default of a host, the second read would use a snapshot from before the wait.
4. **The purge fails for a run that it did not collect.** It cannot delete that workflow inside its transaction, because the engine owns the workflow rows. A loop would run for as long as a host starts work. No `cortex_*` row is gone, thus a second call finds the run.
5. **A launch that waited finds no plan.** The lock says that the plan is gone, and the launch gives `plan_not_found` and revokes its authorization. A retry finds no thread, and it gives `thread_not_found`. A launch that got an active run gives that run with no subscription. A launch whose commit gave no answer reads no run, thus it revokes its authorization and fails. The first plan of an analysis waits where it makes the row of the analysis. Each of these lock waits, and each lock wait of the purge, ends after 10 s with an error, and the caller tries again.
6. **Only a run is found.** Other work, for example a chat turn, does not take this lock at its start. The precondition for the host stays for it.
7. **A subscription to a run that is active already is under the same lock.** A launch that gets an active run subscribes its thread after its reads. Without the lock, that write could come after the deletes, and no row would name it.
8. **A subscription needs the row of its run and the row of its thread, both of one analysis.** A first launch that waited for the purge starts after it, and the purge deleted its chat thread. A subscription of that thread, and each inbox item that the run then puts there, would have no row that names them, thus no later purge would find them. The run starts with no subscriber.

## Risks / Trade-offs

- [The workflows of the collected runs are gone when the purge fails] → The rows stay, and the next purge deletes them. The same is true for each failure of that stage today.
- [A write of the row of the analysis waits for a launch] → The transaction of a launch takes about 100 ms, and it calls no service.
