# Design

## Context

`cortex_index_root_profiles` has one row for each index root, with the status, the workflow of the attempt, and the flag `requested`. Many triggers can come at the same time, and a trigger can come at the same time as the end of a profile. `RunLauncher.launchWith` commits rows and an enqueue on one connection, because the application pool is on the system database of DBOS.

## Decisions

### D1. The lock of the row gives the order

The start and the end each take the lock of the row as their first statement. Thus they are serial for one index root, and no loop is necessary.

The start, after the authorization and the check of the view:
1. Make the row when it is absent, and lock it, in one statement. A removal can commit between two.
2. The row is `running`, and its workflow did not end: set the flag. The result is `requested`.
3. Else: write `running` with the id of the new workflow, and enqueue it. The result is `started`.

The start lists no file. The body lists, and it completes the profile of an index root with no files.

The end, in one step of the body:
1. Lock the row. When it is not `running` under this workflow, go to D2.
2. The flag is not set: write the end.
3. The flag is set: write the result, set the row to `running` with the id of the next attempt, and enqueue that attempt with the same run session and the same priority.

*Alternative:* a durable object for each index root. The row already gives the order, and one transaction already joins it with the start. An object adds a queue delay and a second truth.

### D2. A crash after the commit of the end

DBOS did not record the step, thus the step runs again and finds a row that is not its own. The id of the next attempt is a function of the id of this attempt. When a workflow with that id exists, the next attempt holds the run session, and this attempt does not revoke it. When none exists, this attempt revokes. Thus no column must remember the outcome.

### D3. A workflow that ended with no end

DBOS gives a workflow up after too many recoveries, and then no code of it runs. A workflow lives while its status is one of the active statuses of DBOS, `SUSPENDED` included. The row stays `running`. The start reads the state of the workflow in its transaction, thus the next trigger claims the row. It then revokes the run session of the dead attempt, from the input of its workflow. No repair runs at a boot.

Between the two, the row says `running` and nothing runs. A host that starts a profile only for an absent, a `pending`, or a `failed` one would then never start it again, and a person would read `running` for ever. Thus a read of the ledger gives `failed` for a `running` row whose workflow ended or does not exist, with a lookup of `dbos.workflow_status` by its key. One SQL expression in `state/index-root-profiles.ts` holds the rule, and each read of the ledger uses it. A read of many index roots is one statement with one join.

A profile that ends now never reads as `failed`. Its end commits the row in a step, and DBOS ends the workflow after that step. Thus a snapshot that holds the ended workflow also holds the new row. This is true only when one statement reads the row and the workflow. The start reads them under a lock, and a statement that waited for a lock sees the new row beside its old snapshot of the workflow. Thus the start locks the row with one statement, and reads the workflow with the next one. No grace is necessary, because the row and its workflow commit together. The write of the facts of an index root uses the same test. It writes the facts into such a row and keeps the dead workflow in it, thus the row still reads as `failed` and the next start finds the run session to revoke. A host writes the facts before most triggers, thus a write that dropped the workflow would lose the revoke in the normal case. An index root with no file completes, and that path revokes the session itself.

*Alternative:* a repair at the boot, as today. It holds only until the next workflow dies, and each host must call it.

### D4. A queue of its own

The queue `data-profile` limits the profiles that run at one time in all replicas (`globalConcurrency`), because the load is on the shared model and on the shared machines. The host owns the limit, thus the launcher writes the value of the host on each registration. The queue of the runs keeps the limits of an operator.

DBOS starts the lowest priority number first. The host changes its order, for example "the project that was opened last", into a number.

A profile that waits has the status `running`, the same as a run. `started_at` is the time when its body starts, thus the duration in the metrics does not hold the wait.

### D5. A canceled workflow that never ran

A cancel of a workflow in the queue runs no code of it, thus its body does not revoke. The removal revokes the run session of each workflow that it cancels, from the input of the workflow. A second revoke of one session gives `ok` (`RunAuthorizer`), thus the removal does not have to know if the body ran.

The end of a profile can enqueue a next attempt while a removal runs. Thus the removal is one transaction: it locks the rows in the order of their ids, cancels the workflow of each `running` row, deletes the pauses of these workflows, and deletes the rows. An end that comes first has its next attempt in the row, and the removal cancels that one. An end that comes later finds no row. A failed cancel rolls the delete back, thus the host can call the removal again with the same ids. The revokes and the leases come after the transaction.

DBOS takes no client for a cancel, thus the cancel commits on a connection of its own. When a later statement of the removal fails, the rows stay and name canceled workflows. They read as `failed`, and the second removal deletes them. The two pools are separate, and no statement of DBOS on its system database waits for the pool of the application, thus the wait under the row locks cannot deadlock.

Each path that takes a workflow out of its row (a removal, a claim of a dead row, an empty completion of one) reads the run session from the input of the workflow before its commit. A read that fails rolls the change back, thus the row still names the workflow and the next call finds the session. After the transaction the path revokes in each case, also when a statement failed or the commit gave no answer. The workflow ended before or by this path, thus its session has no more use, and a commit with no answer can hold and leave no id to find.

### D6. An uncertain commit

When the commit of the start gives no answer, the first transaction can still be open on the server. Thus the check starts with an `INSERT … ON CONFLICT DO NOTHING`, and then locks the row. The insert waits for the first transaction also when no row existed before it, and a plain locking read does not. The row and its workflow commit together. Thus when a workflow with the new id exists, the start took effect, and the result is `started`. Else the caller revokes and gets `store_failed`. The check always rolls back, thus its insert leaves no row.

## Risks

- **The lock of the row waits for a page of the notes.** A replace of the notes holds a share lock of the row for one page. A trigger waits for at most one page.
- **A limit of 4 is not measured on a large host.** It is a setting.
- **A crash between the claim of a dead row and its revoke loses that revoke.** The row names the new workflow then. A run has the same window (`run-launch`), and a durable queue of revokes is more than the case is worth: it needs a workflow that DBOS gave up, and then a crash in that moment.
- **A removal holds the locks of its rows while it cancels.** A trigger of one of these index roots waits. A removal names at most 500 index roots.
