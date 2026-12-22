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

The conflict check of a launch compares the analysis, the plan, the person, the source run, and the thread, which the row holds. The row of a source run goes only with its analysis, thus the link of a retry stays. The organization and the project are not on the row. The analysis fixes them, and the host checks the access before each request.

### D5. The row of the plan orders the launches

`idx_cortex_runs_active_plan` refuses a second active run of a plan. The index does not see a run that starts and ends between the read of the newest run and the insert, and a stale approval would then start the plan again. Thus the transaction locks the row of the plan first (`FOR NO KEY UPDATE`). The lock lasts for the transaction only, and a local limit of 10 s bounds the wait.

The same lock settles a launch whose commit gave no answer. Each other failure rolled back for certain, thus the launch revokes at once. The read of the run takes the lock first, thus it waits for the end of the lost transaction, and it never revokes the authorization of a run that commits late.

A retry first locks its thread (`FOR SHARE`), because a person can archive the thread during the authorization. The thread comes before the plan, the same order as in the purge of an analysis.

### D6. The launch and the body emit the approval event

The launch emits it directly after the commit, and the body emits it again before any other work. The first emit covers a run that a person cancels before its body starts. The second covers a crash after the commit. A recovery emits it again too, and the consumer drops each copy by its deterministic ids. `emitSessionEvent` gets the session of the run as its second argument for this event, because the body can run in a different process than the request.

### D7. A check of the database at the boot

The boot reads the start time of the server and the oid of the database through the pool, and through one connection with the DBOS configuration. It does this before the migrations, thus a wrong database stays unchanged. Different values stop the boot. A comparison of the names would pass for two servers with the same database name.

### D8. The migration

It fails each `running` run with no active workflow, because the boot repair goes. Then it drops `cortex_retry_attempts`, `dispatch_token`, and `claimed_token`.

## Risks / Trade-offs

- An approval starts after one poll of the queue, and not at once. A shorter poll reduces the delay. The cost of the poll is measured, and the number goes into the pull request.
- A run can start in a different process of the host than the request. A launch from a chat does this today.
