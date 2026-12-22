## Context

The pool of the harness and DBOS use one database today: the purge, the canceler, and the boot repair read `dbos.workflow_status` through the pool. A probe on SDK 5.9.0 and a real Postgres gave these facts:

- After the commit, the row and the workflow exist, and the body of the workflow sees the row. After an error before the commit, none exists.
- A second launch with the same run id gives a violation of `cortex_runs_pkey`.
- 8 concurrent launches of one plan give one run and one workflow. The others get the violation of `idx_cortex_runs_active_plan`.
- An enqueue in a step makes no child of the caller.

## Goals / Non-Goals

**Goals:** no window between a run and its workflow, and no code that repairs one.

**Non-Goals:** the launch of a data profile and of an index root profile. They keep `RunLauncher.launch` until their own change. The pause, the cancel, and the body of a run after its start stay.

## Decisions

### D1. One transaction, and no durable object

An object `PlanLauncher` would order the launches of one plan, and its method would continue after a crash. It needs a second queue and a copy of the input of each run. One transaction gives the same guarantees with neither. The rule for the next entity: first ask if one transaction can hold the change, and then consider an object.

### D2. The launcher owns the transaction

`RunLauncher` gets `launchWith(workflow, { workflowId }, write)`. It registers the queue, opens the transaction, calls `write(client)`, which inserts the rows and gives the input of the workflow, enqueues the workflow, and commits. An `err` of `write` rolls back. A caller thus cannot commit the rows without the workflow. The registration of the queue comes before `BEGIN`, because it uses a different connection, and a pool with one connection would wait for itself.

### D3. The authorization comes first

`authorize` needs the live credential of the person, and no credential goes into the database. Thus it runs in the process of the caller, before the transaction. It gives the mandate id, and the transaction writes it to the row. When the transaction commits nothing, the caller revokes the authorization with the `RunSession` that it holds. A crash between the authorization and the commit leaves a mandate that no run uses. The same gap is there today, between the mint and the write of its id.

### D4. The run id is the identity of the request

The attempt id of a retry becomes the run id. A tool call already derives its run id. Before the authorization, the launch reads the run with that id, and gives it when it matches. When two equal requests pass that read together, the primary key refuses the second one, and it reads the run of the first.

The conflict check of a retry compares the analysis, the person, the source run, and the thread, which the row holds. The organization and the project are not on the row. The analysis fixes them, and the host checks the access before each request.

### D5. The unique index replaces the lock

`idx_cortex_runs_active_plan` refuses a second active run of a plan. The insert waits for a concurrent insert of the same key to commit, thus the loser always finds the active run. The read of the newest run for a stale view is in the same transaction. A run that starts and ends between that read and the insert is not possible in practice, because the insert follows directly.

### D6. The approval event moves into the body

The body emits it directly before `run_started`, and not in a step, as each other event of the run. A recovery emits it again, and the consumer drops the copy by its deterministic ids. `emitSessionEvent` gets the session of the run as its second argument for this event, because the body can run in a different process than the request.

### D7. A check of the database at the boot

The boot reads the start time of the server and the oid of the database through the pool, and through one connection with the DBOS configuration. Different values stop the boot. A comparison of the names would pass for two servers with the same database name.

### D8. The migration

It fails each `running` run with no active workflow, because the boot repair goes. Then it drops `cortex_retry_attempts`, `dispatch_token`, and `claimed_token`.

## Risks / Trade-offs

- An approval starts after one poll of the queue, and not at once. A shorter poll reduces the delay. The cost of the poll is measured, and the number goes into the pull request.
- A run can start in a different process of the host than the request. A launch from a chat does this today.
