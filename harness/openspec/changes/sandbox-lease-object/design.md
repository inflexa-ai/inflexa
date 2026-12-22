# Design

## Context

The harness models each process as a DBOS workflow. An entity that also needs "one change at a time" and lasting state had claim rows, advisory locks, grace windows, and repairs at boot. DBOS gives durable objects since SDK 5.8: an entity has an address, durable methods, and state.

An object has no lock. "One change at a time" comes from a queue with one partition for each object id and `partitionConcurrency: 1`. A direct call of a method skips the queue.

Measured on SDK 5.9.0 and a real Postgres: 5 concurrent calls on one object ran one at a time, and 5 objects ran in parallel. One call takes a median of 979 ms from the enqueue to the result with the default poll of a queue (1000 ms), and 117 ms with a poll of 100 ms.

## Which shape an entity gets

| Shape | Use it for | Examples |
| --- | --- | --- |
| Durable object | An entity whose changes must occur one at a time | A sandbox lease |
| Workflow | A process with a start and an end | A run, a chat turn, a wait for a person |
| SQL table | Data that a person or a host lists, joins, or deletes together | Transcripts, runs, files, leases |

An analysis is a namespace, not one object. One object for an analysis would make its chats, runs, and reports wait for each other.

Not objects: a run (a process whose stream and status a host reads by id), a pause (a `recv` in a body), a transcript and the memory (relational data), a sweep across entities, an abort controller or a credential (they stay in the process), and the conversation (its inbox works, and a queue delay on each turn is not measured in use).

## Decisions

### D1. One module owns the mailbox

`runtime/mailbox.ts` registers an object class with its queue and gives a `Mailbox`: `call` enqueues a method and waits for its result, and `send` enqueues it and returns. The class is not exported by its module, and a lint rule refuses `registerDurableObject`, an import of `DurableObject` from the SDK, and `.ref()` outside the module.

- `call` and `send` refuse the body of a workflow, because an enqueue there makes the method a child of the caller. A cancel of the caller would then cancel the method. They run in a step or outside a workflow.
- `call` reads the cancel state of the calling workflow each 10 s, because a cancel does not reach a step that runs.
- The queue polls each 200 ms.

### D2. The object guards the row, and the row holds the lease

The admission compares each lease against one budget under one advisory lock, and an exec reads its machine and writes its use without a queue delay. Both need the row in SQL. A copy of the row in the state of the object would be a second truth. An object can guard a row, it does not have to hold it. Thus the lease object has no state of its own: its mailbox gives the order of the changes, and `cortex_sandbox_leases` holds one row for each lease.

The name of the object is `sandboxlease`, and its id is `{analysisId}:{leaseKey}:{uuid}`, or `index-root/{indexRootId}:{leaseKey}:{uuid}` for an index root. Each request has a new id and a new row. DBOS frees the mailbox at a cancel, while a step of the canceled method can still run. Such late work has the id of the ended lease, thus it cannot reach the next one. The unique index on the active key gives one winner for two requests at the same time. The random part also makes the exec ids secret, because no machine receives the id. Thus the id goes into no prompt and no answer of a tool. The workflow id of each method starts with the name and the id. Thus the purge of an analysis finds the methods of its leases by the prefix `sandboxlease:{analysisId}:`, also after a row is gone. The lease workflows of the earlier releases have the same prefix, thus a purge still finds their history. A `/` cannot occur in the id of an analysis that a purge accepts.

### D3. Three methods

- `start` gives the lease a machine: the label gate, and the spawn. First it removes each machine that a row of the key still names, and it waits until the backend has none of them. When one cannot go, or does not end within one minute, the start fails, because two machines must not share the same files. It does nothing when the lease has a machine, thus two execs that find no machine start one.
- `release` marks the row `released`, removes the machine, and removes the exec records.
- `tick` tests one lease that no exec used for the idle period. It keeps the machine of a command that runs, and it moves an idle lease to `idle`.

An exec that finds its machine dead clears it from the row with one guarded statement, and the next `start` removes that machine before it makes a new one. Thus no method for a lost machine exists.

### D4. The consumer waits for the capacity

The grant compares all leases, thus the mailbox of one lease cannot order it. Its order comes from the advisory lock and the time of the request, in one SQL statement. The consumer asks for the grant each second until it has it, and then it calls `start`. An `acquire` and an exec of an idle lease take the same path. This removes the `capacity` message and the wake of the next lease. A consumer that is down holds its place, the same as before.

*Alternative:* a method that waits. It would block a release of the same lease.

### D5. A pause at the label gate waits in `start`

A refusal with the suspend flag waits in the body of `start`, with the same pause as each other workflow. It holds the mailbox of its lease only. A release first cancels each `start` of the lease that did not end, and then it goes into the mailbox. It finds the `start` in the ledger of the workflows and not through the row of the pause, because a cancel of the work deletes that row. A canceled `start` can still be in its spawn. It then finds its row released, and it removes its own machine. This machine can stand for a short time beside the machine of the next lease. No consumer gets its address or its token, thus it runs no command and writes no file. The consumer mirrors the pause into its own stream while it waits for `start`.

*Alternative:* a workflow for the pause alone. It needs a registration, an id in the state of the object, and an answer `paused` of each method. The cancel of a waiting `start` needs none of them.

### D6. The backend is the truth about the machines

Each `start` gives its machine a new name and writes the name into the row before the spawn. The label of a machine names its lease. Thus one list of the backend and the rows give the answer for each machine: a machine is current when its lease is `granted` and the row has its name. Each other machine of a known lease goes.

The sweep reads the list before it reads the rows. A name never comes back, thus a machine that is not current in a later read of the rows is not current at any later time. A teardown that failed needs no record: the machine is in the next list.

On Kubernetes the list holds Jobs, and a teardown deletes with the propagation `Foreground`. Thus a Job is in the list before its pod exists, and until its pod is gone.

`hasLiveSandbox({ analysisId, leaseKey? })` reads the rows and then the list. It gives `true` when a lease is `granted`, because a machine can start at any time, or when the list has a machine of a lease of the analysis. A host stops new work before it asks, because a later acquire can start a machine after the answer.

A released row stays while the list has a machine of its lease. The sweep deletes the row when the row is released for 5 minutes and no machine of its lease is in the list. The purge of an analysis marks the rows `released` and does not delete them, because it can run in a process with no backend, and only a row lets the sweep remove a machine that lives.

*Alternative:* a column with each machine that can exist. It is a second truth beside the backend, and its first content would miss the machines whose teardown failed.

### D7. One sweep starts the work

The sweep `sandbox-reconciler` runs each minute as one step. It reads the machines, the rows, and the status of the owners with one query each. It removes the machines that are not current, sends `release` for a lease whose owner ended, and sends `tick` for a lease that no exec used for the idle period. A message that waits in the mailbox is not sent again. A quiet lease costs no row.

### D8. The session of a spawn travels with the call

A spawn needs the run session of the consumer, because the label gate reads it. The consumer gives it to `start`, and it is then in the input of that method, the same as in the input of the step workflow. The exec token of a machine is only in the lease table: no method gives the machine to its caller.

## Risks

- **A queue delay on the start and the release of a machine:** about 200 ms at the median. A machine start takes seconds.
- **A dead executor holds the partition of its running method** until it recovers. A lease has one consumer, thus only its own lease waits.
- **`hasLiveSandbox` can be late:** a granted lease with a lost machine gives `true` until its next exec, its idle removal, or its release. It is never `false` for a machine that lives.
- **The sweep writes one row each minute** to the ledger of the workflows. Before, each lease wrote more than that.

## Migration

One migration renames `lease_workflow_id` to `lease_id`, adds `sandbox_id`, marks each row `released`, and drops `exec_salt`, `generation`, `machine_generation`, `granted_at`, `release_reason`, and `released_at`. The rows keep their ids, and a machine of the earlier release has such an id in its label. Thus the first sweep removes each machine that outlived the earlier release.
