# sandbox-leases Specification

## Purpose
Define the sandbox module of the harness. A consumer holds a sandbox through a lease. The module owns the admission, the spawn, the replacement, the idle removal, and the teardown.

## Requirements

### Requirement: A consumer reaches a sandbox only through a lease

The harness MUST give a sandbox module with three operations: `acquire(session, leaseKey, size)`, `release(leaseKey)`, and `exec(leaseKey, request, emit)`. A consumer MUST NOT call the `SandboxClient`. The consumer gives the lease key. One lease key MUST hold at most one active lease.

#### Scenario: A tool gives the id of its workflow as the key

- **GIVEN** a sandbox step that runs as the workflow `run-1-2`
- **WHEN** its agent calls `acquire_sandbox`
- **THEN** the module gets the lease key `run-1-2`

#### Scenario: A second acquire with the same size gives the same lease

- **GIVEN** a key that holds a granted lease of `{ cpu: 2, memoryGb: 8 }`
- **WHEN** a consumer acquires `{ cpu: 2, memoryGb: 8 }` for the same key
- **THEN** the module gives the same lease, and it makes no new lease

### Requirement: Acquire returns when the machine is ready

`acquire` MUST return only after the grant, when a machine of the lease answers `/health`. It MUST give the granted size. While it waits, it MUST read the status of the workflow of the consumer at most one time in each 10 s. On `CANCELLED`, it MUST throw `DBOSWorkflowCancelledError`.

#### Scenario: A granted lease gives its size

- **GIVEN** a budget with free capacity
- **WHEN** a consumer acquires `{ cpu: 2, memoryGb: 8 }`
- **THEN** `acquire` gives the granted size `{ cpu: 2, memoryGb: 8 }` after the machine answers `/health`

#### Scenario: A cancel ends the wait

- **GIVEN** a consumer whose `acquire` waits in the queue
- **WHEN** an operator cancels the workflow of the consumer
- **THEN** `acquire` throws `DBOSWorkflowCancelledError` within 10 s

### Requirement: An acquire with a different size replaces the lease

When a key holds an active lease and a consumer acquires a different size, the module MUST release the active lease. Then it MUST make the next generation of the lease with the new size. The new request MUST wait in the queue as each other request.

#### Scenario: A larger size after an out-of-memory kill

- **GIVEN** a key with a granted lease of `{ cpu: 2, memoryGb: 8 }`
- **WHEN** the consumer acquires `{ cpu: 2, memoryGb: 16 }`
- **THEN** the machine of the first lease goes away, and the next generation gets `{ cpu: 2, memoryGb: 16 }`

### Requirement: Acquire and release are idempotent

A rerun of `acquire` MUST find the active lease of its key, and it MUST make no second lease. A rerun of `release` for a key with no active lease MUST do nothing. An `acquire` after a release MUST make the next generation of the lease.

#### Scenario: A recovered tool step finds its lease

- **GIVEN** an `acquire_sandbox` call whose lease the module granted, and then the host stopped before the checkpoint of the step
- **WHEN** the step runs again on recovery
- **THEN** `acquire` gives the same lease, and no second machine starts

#### Scenario: An acquire after a release

- **GIVEN** a key whose lease of the generation 1 was released
- **WHEN** the consumer acquires again
- **THEN** the module makes the lease of the generation 2

### Requirement: The grant admits a lease against one budget

When the `ResourcePolicy` has a budget, a lease MUST get its grant only when the granted leases and the request fit the budget. The budget MUST cover each lease of each consumer. The module MUST grant in the order of the request time. With no budget, the module MUST grant each request at once.

#### Scenario: Two runs share the budget

- **GIVEN** a budget of `{ cpu: 4, memoryGb: 16 }`, and a lease of `{ cpu: 4, memoryGb: 16 }` that a step of the run A holds
- **WHEN** a step of the run B acquires `{ cpu: 1, memoryGb: 2 }`
- **THEN** the request of the run B waits until the lease of the run A ends

#### Scenario: An older request goes first

- **GIVEN** a full budget, a waiting request R1 of `{ cpu: 4, memoryGb: 16 }`, and a later waiting request R2 of `{ cpu: 1, memoryGb: 2 }`
- **WHEN** a release frees `{ cpu: 2, memoryGb: 8 }`
- **THEN** R2 does not get a grant before R1

#### Scenario: No budget grants at once

- **GIVEN** no `ResourcePolicy`
- **WHEN** five consumers acquire at the same time
- **THEN** each lease gets its grant with no wait

### Requirement: A release removes the machine and frees the capacity

A release MUST mark the lease `released`, which frees its capacity for the oldest waiting request. It MUST remove the machine of the lease and delete the exec records of the lease. A release MUST first cancel each start of a machine of the lease that did not end, also when the row of its pause is gone. A start whose lease was released MUST remove its machine, and MUST give `refused`. No consumer MUST get such a machine, thus no command runs on it. Late work of a lease that ended MUST NOT change a later lease of the same key. The row of a released lease MUST stay while the backend has a machine of the lease, and then it MUST go.

#### Scenario: A release during a spawn

- **GIVEN** a start whose backend call still runs
- **WHEN** a purge releases the lease
- **THEN** the acquire gives `refused`, and the machine of the start goes away

#### Scenario: A release that a crash interrupted

- **GIVEN** a release whose host stopped after the row became `released`, and a consumer that requested the lease again
- **WHEN** the release continues
- **THEN** the new request stays

#### Scenario: A release wakes the queue

- **GIVEN** a full budget, and a waiting request
- **WHEN** a consumer releases its lease
- **THEN** the machine of the released lease goes away, and the waiting request gets its grant

#### Scenario: A teardown that does not finish

- **GIVEN** a released lease whose teardown failed
- **WHEN** the next sweep runs
- **THEN** the module removes the machine again, and the row of the lease goes after the backend has no machine of the lease

#### Scenario: A new request after a teardown that failed

- **GIVEN** a lease whose release could not remove the machine
- **WHEN** the consumer acquires the lease again before the next sweep
- **THEN** the start removes the old machine before it starts a new one

#### Scenario: An old machine that cannot be removed

- **GIVEN** a released lease whose machine the backend cannot remove, or whose machine does not end within one minute
- **WHEN** the consumer acquires the lease again
- **THEN** `acquire` gives `failed` with the name of the old machine, and no second machine starts

#### Scenario: A late end of a canceled spawn

- **GIVEN** a start that a release canceled during its spawn, and a later lease of the same key with its own machine
- **WHEN** the spawn ends
- **THEN** its machine goes away, and the later lease and its machine do not change

### Requirement: The lease ends when its owner ends

A sweep MUST read the status of the owner workflow of each open lease one time in each minute. When the status is terminal, or the owner workflow does not exist, the module MUST release the lease. A lease that waits in a pause MUST also end when its owner ends. A run cancel and a profile stop MUST end the leases of the stopped workflows at once, without a wait for the next tick.

#### Scenario: A run cancel removes the machines at once

- **GIVEN** a run whose step holds a lease with a machine that runs a command
- **WHEN** a host cancels the run
- **THEN** the canceler ends the lease of the step before the cancel returns, and the machine and its command go away without a wait for a tick

#### Scenario: A step that fails without a release

- **GIVEN** a step whose workflow ends with `ERROR` while it holds a lease
- **WHEN** the next sweep runs
- **THEN** the module releases the lease, and the machine goes away

### Requirement: An idle lease loses its machine and its grant

A lease is idle when no exec runs on its machine, and no exec used the lease for the idle period. The idle period is a configuration value. In one transaction, the idle removal MUST clear the machine and move the lease to the state `idle`. An `idle` lease MUST hold no capacity, and it MUST have no place in the queue of the requests. The oldest waiting request can then take the capacity. An idle lease and a quiet granted lease MUST write no row to the ledger of the workflows.

The next exec of an `idle` lease MUST move the lease to `requested`, and keep its first request time. Thus the lease goes to the front of the queue. Then the exec MUST wait for the grant and for a new machine, and it MUST submit after that. The agent sees no change but the time of its call. The consumer MUST show the same wait for a sandbox as the first `acquire`. A release, the end of the owner, and the reconciler MUST end an `idle` lease the same as a granted lease.

#### Scenario: A paused step holds no capacity

- **GIVEN** a step that holds a lease and waits in a pause for longer than the idle period
- **WHEN** the sweep finds the lease idle
- **THEN** the machine goes away, the lease is `idle`, and a waiting request of a different run gets the capacity

#### Scenario: The next exec of an idle lease goes first

- **GIVEN** an `idle` lease, a full budget, and a later waiting request
- **WHEN** the step of the idle lease runs a command, and the holder of the budget releases
- **THEN** the idle lease gets its grant before the later request, and the command runs on a new machine

#### Scenario: A command that runs keeps the machine

- **GIVEN** a command that runs for longer than the idle period, while the host is down
- **WHEN** the module tests the lease
- **THEN** sandbox-server counts one running exec, and the machine stays

### Requirement: An exec gets a machine of its lease

`exec` with no active lease MUST give the error `no_lease`, and it MUST submit nothing. The exec id MUST be the SHA-256 of the lease id and the step key (the workflow id and the function id of the step). Thus a recovered step gives the same id, and a command in the sandbox cannot find the id of a later exec. When the lease has no live machine, `exec` MUST get a new machine of the lease before it submits. The consumer does not see the new machine.

#### Scenario: An exec with no lease

- **WHEN** a sandbox agent calls `execute_command` before `acquire_sandbox`
- **THEN** the tool gives an error result that names `acquire_sandbox`, and no command runs

#### Scenario: A command cannot find the id of a later exec

- **GIVEN** a command that reads the exec records of its lease
- **WHEN** it computes an id from the ids in the records
- **THEN** the id is not the id of a later exec of the lease, because the host derives each id from the id of the lease, which no machine receives

#### Scenario: An exec after a pause

- **GIVEN** a lease whose machine went away during a pause
- **WHEN** the agent calls `execute_command` after the resume
- **THEN** a new machine starts, the command runs on it, and the result holds no note of the replacement

### Requirement: A death during an exec reaches the agent

When the machine dies during an exec, that exec MUST give a synthetic failure with the cause and the memory limit of the grant. The module MUST NOT run the exec again. The next exec of the lease MUST get a new machine. The files of the analysis stay.

#### Scenario: An out-of-memory kill

- **GIVEN** a lease of `{ cpu: 2, memoryGb: 8 }` whose command exceeds the memory limit
- **WHEN** the exec ends
- **THEN** the result carries the reason `sandbox-oom-killed` and the limit of 8 GB
- **AND** the next exec runs on a new machine of the same size

### Requirement: The exec records of a lease survive a replacement

The module MUST give each lease one directory of exec records, outside each write tree of the workspace. It MUST mount the directory read-write into each machine of the lease. The workspace tools and the artifact walk MUST NOT show the directory. The release MUST delete it.

#### Scenario: A new machine gives the first result

- **GIVEN** a command that completed after the host stopped, and a machine that went away before the host started again
- **WHEN** the recovered exec submits the same exec id on the new machine
- **THEN** the new machine gives the result of the first command, and the command does not run again

#### Scenario: The workspace tools do not show the records

- **WHEN** an agent lists the root of the analysis
- **THEN** the list holds no directory of exec records

### Requirement: A refused spawn pauses the start of the machine

The module MUST pass the label gate before each spawn, and the gates `resolveReadVolume` and `confirmStart` when the host gives them (see the sandbox-read-volume spec). A refusal of one of them with the suspend flag MUST pause the start of the machine under the work of the consumer, and a release MUST end that pause. `acquire` MUST continue to wait, and it MUST write the pause part to the stream of the consumer: each state of the wait, and its end. A refusal of one of them with the transient flag MUST pause that start in `retrying` with the cause `host` and the code of the outage, and the timer of the pause MUST ask the host again. No machine MUST run a command without the answer of the host. No person resumes the work of an index root, thus a refusal with the suspend flag MUST end its lease, and a transient refusal MUST wait as for an analysis. The wait for an outage has no end of its own (see the work-pause spec). When a host gives an empty schedule, an analysis waits in `paused` for a person, and the lease of an index root MUST end: `acquire` MUST give `refused` with the reason `a service of the host does not answer`, and not with the reason of the host. Each other refusal MUST end the lease, and `acquire` MUST give `refused` with the reason of the host. A start that fails or throws MUST also end the lease, and `acquire` MUST give `failed`.

#### Scenario: A resume of the run reaches the pause of the lease

- **GIVEN** a label hook that gives `err({ reason: "account_frozen", suspend: true })` and then `ok`
- **WHEN** a step acquires a lease, and the user resumes the run
- **THEN** the start of the machine waits under the run before the first spawn, and after the resume the machine starts

#### Scenario: The stream of the consumer shows the pause

- **GIVEN** a lease that meets a refusal with the suspend flag at the label gate
- **WHEN** the `acquire_sandbox` call of the step waits
- **THEN** the stream of the step holds a `data-pause` part of the start of the machine, and the part reads `running` after the resume

#### Scenario: A refusal with no suspend flag

- **GIVEN** a label hook that gives `err({ reason: "no_quota", suspend: false })`
- **WHEN** a step acquires a lease
- **THEN** `acquire` gives `refused` with the reason `no_quota`, and no machine starts

#### Scenario: A start that throws

- **GIVEN** a hook of the host with a defect, which throws in the start of the machine
- **WHEN** a step acquires a lease
- **THEN** `acquire` gives `failed`, and the lease holds no capacity

#### Scenario: A release during the pause

- **GIVEN** a lease that waits at the label gate
- **WHEN** a host cancels the run
- **THEN** the pause ends, no row of the pause stays, and the lease is released

#### Scenario: A release after the row of the pause went

- **GIVEN** a lease that waits at the label gate, and a cancel of the run that deleted the row of its pause
- **WHEN** the lease is released
- **THEN** the start ends, and the lease holds no capacity

#### Scenario: An outage at a gate of the machine

- **GIVEN** a label hook, or a gate `resolveReadVolume`, that gives `err({ reason: "r", suspend: false, transient: true })` and then `ok`
- **WHEN** a step of a run acquires a lease
- **THEN** the start of the machine waits in `retrying` under the run with the cause `{ kind: "host", reason: "service_unavailable" }`
- **AND** the timer asks the host again, and the machine starts with no person

#### Scenario: An outage at the start of the machine of a profile

- **GIVEN** the profile of an index root, and a label hook that gives `err({ reason: "r", suspend: false, transient: true })` and then `ok`
- **WHEN** the profile acquires its lease
- **THEN** the start waits in `retrying`, and the machine starts after the timer

#### Scenario: An outage with an empty schedule at the machine of an index root

- **GIVEN** a host with an empty schedule for an outage, and a label hook that gives a transient refusal
- **WHEN** the profile of an index root acquires its lease
- **THEN** `acquire` gives `refused` with the reason `a service of the host does not answer`, and the lease is released

#### Scenario: A release during an outage

- **GIVEN** a start of a machine that waits for the end of an outage
- **WHEN** the lease is released
- **THEN** `acquire` gives `refused`, no pause row of the start stays, and no machine starts
- **AND** the stream of the consumer shows the wait as `running` with the end `abort`

#### Scenario: A person holds a start that waits for an outage

- **GIVEN** a start of a machine that waits in `retrying`
- **WHEN** a person holds the run, and later resumes it
- **THEN** the stream of the step shows the pause as `paused`, and then as `running` with the end `resume`

### Requirement: Acquire takes only a session that can go into a workflow input

`acquire` MUST take the spawn session of a run step or of a data profile. The input of the method that starts a machine MUST carry that session, because the label gate reads it at each spawn. A request session MUST NOT go into the input.

#### Scenario: A data profile acquires

- **WHEN** the data-profile body acquires its lease
- **THEN** the input of the method carries the run session of the profile

### Requirement: A sweep ends each lease and removes each machine that no consumer holds

The harness MUST register one scheduled sweep that runs each minute. It MUST start a change only for a lease whose owner ended or that no exec used for the idle period. A machine is current when its lease is `granted` and the row of the lease has its name. The sweep MUST keep each current machine, and it MUST remove each other machine whose lease has a row. A managed machine whose lease has no row MUST be removed only past a grace, and only when a liveness probe finds it dead.

#### Scenario: A machine that outlived its removal

- **GIVEN** a lease whose earlier machine still lives after its teardown failed
- **WHEN** the sweep runs
- **THEN** the module removes that machine, and the current machine of the lease stays

#### Scenario: A quiet lease

- **GIVEN** a granted lease that an exec used one minute ago, and whose owner runs
- **WHEN** the sweep runs
- **THEN** it starts no change of the lease

#### Scenario: A live machine with no resolved owner stays

- **GIVEN** a managed machine whose lease has no row, and a liveness probe that finds it alive
- **WHEN** the reconciler runs
- **THEN** the machine stays, and the summary of the sweep counts it

### Requirement: The lease table records each lease

The table `cortex_sandbox_leases` MUST hold one row for each lease that is not released, and for each released lease whose machine the backend still has. The row MUST hold the lease key, the analysis or the index root, the owner workflow, and the work of the owner. It MUST hold the requested size, the granted size, the state, the name of the current machine from before its spawn, and the machine. It MUST hold no exec id. Each request MUST make a new row with a new lease id, and a released row MUST NOT become active again. The lease id MUST have a random part, and no machine MUST receive the lease id. A prompt and an answer of a tool MUST NOT hold a lease id, because an agent that has it could derive a later exec id.

#### Scenario: One active lease for each key

- **GIVEN** a key with a lease in the state `granted`
- **WHEN** a second row with the same key and the state `requested` is written
- **THEN** the database refuses the row

#### Scenario: Two requests at the same time

- **GIVEN** a key with no active lease
- **WHEN** two callers request a lease of the key at the same time
- **THEN** one row is active, and the two callers use it

#### Scenario: A row names its machine from before the spawn

- **GIVEN** a spawn whose host stops after the backend made the machine and before the module recorded it
- **WHEN** a consumer releases the lease
- **THEN** the machine goes away, because the row named it before the spawn

#### Scenario: No exec token in the ledger of the workflows

- **WHEN** a lease starts a machine
- **THEN** no input, no result, and no step of a workflow holds the exec token of the machine

#### Scenario: A failure that names the lease

- **GIVEN** a backend whose error text holds the lease id
- **WHEN** an agent acquires a lease, and the start fails
- **THEN** the answer of the tool has the reason, and it has no lease id

### Requirement: The module measures the cold start

For each backend, the module MUST record the wait from a request to its grant. It MUST also record the time from a spawn to the health of the machine. It MUST count each machine replacement by its cause.

#### Scenario: A spawn records its duration

- **WHEN** a machine of a lease answers `/health`
- **THEN** the module records the duration from the spawn, with the backend as an attribute

### Requirement: A sandbox agent acquires and releases its sandbox with two tools

A sandbox agent MUST get `acquire_sandbox` and `release_sandbox`. `acquire_sandbox` takes `cpu`, `memoryGb`, and an optional `gpuCount`, and it gives the granted size. `release_sandbox` takes no input. Each tool MUST give the id of its workflow as the lease key, and it MUST hold no other lifecycle logic.

#### Scenario: The grant gives the clamped size

- **GIVEN** a per-step ceiling of 16 GB
- **WHEN** an agent calls `acquire_sandbox({ cpu: 2, memoryGb: 64 })`
- **THEN** the result gives the granted `memoryGb` of 16

#### Scenario: A release frees the lease before the step ends

- **WHEN** an agent calls `release_sandbox` and then continues to write files
- **THEN** the machine goes away, and a later `execute_command` gives the error result that names `acquire_sandbox`

### Requirement: The resource policy gives the per-step ceiling and the lease budget

The harness MUST define `ResourcePolicy` in `config/resource-limits.ts`:

```typescript
type ResourcePolicy = {
  perStep: ResourceLimits;
  budget: { cpu: number; memoryGb: number };
}
```

The policy is embedder-supplied at the composition root and optional. The `budget` is the budget of the lease grant, and it covers each lease of each consumer (see the sandbox-leases capability). An embedder that supplies no policy gets a grant at once for each lease, plus the historical per-step defaults.

When a policy is supplied, construction MUST reject one
where `perStep.maxCpu > budget.cpu` or
`perStep.maxMemoryGb > budget.memoryGb`. The module clamps each lease request to `perStep`, thus a clamped request always fits an empty budget. `budget.cpu` and `budget.memoryGb` MUST be positive
numbers. The policy MUST NOT contain an execution-mode-specific resource
field.

#### Scenario: Valid policy accepted

- **WHEN** a policy with `perStep: { maxCpu: 4, maxMemoryGb: 8, maxGpuCount: 0 }` and `budget: { cpu: 8, memoryGb: 16 }` is constructed
- **THEN** construction succeeds

#### Scenario: Per-step ceiling exceeding the budget is rejected

- **WHEN** a policy with `perStep.maxMemoryGb: 32` and `budget.memoryGb: 16` is constructed
- **THEN** construction throws a configuration error naming the violated invariant

#### Scenario: Resource policy has no ephemeral value

- **WHEN** configuration includes an `ephemeral` resource value
- **THEN** the resolved `ResourcePolicy` contains no `ephemeral` field and no special execution budget is supplied

#### Scenario: No policy grants each lease at once

- **GIVEN** an embedder that supplies no `ResourcePolicy`
- **WHEN** some consumers acquire a lease at the same time
- **THEN** each lease gets its grant with no wait for capacity

### Requirement: The changes of one lease occur one at a time

A lease MUST be a durable object (see the durable-objects spec). The start and the removal of its machine and the end of the lease MUST go through its mailbox. The grant compares each lease with the budget, thus one lock over all leases MUST order it. No workflow MUST live as long as a lease. A wait for capacity MUST be in the consumer, and not in the mailbox.

#### Scenario: Concurrent acquires and a release

- **WHEN** some callers acquire and release the same key at the same time
- **THEN** the changes occur one after the other, and at most one machine of the key is current

#### Scenario: A cancel of a run leaves the lease

- **GIVEN** a run whose step holds a granted lease
- **WHEN** the run canceler cancels the run with each child
- **THEN** no change of the lease is canceled, and the lease is released

#### Scenario: A release while the lease waits for capacity

- **GIVEN** a lease that waits in the queue of the budget
- **WHEN** a consumer releases it
- **THEN** the release does not wait for the capacity

### Requirement: The module answers whether a sandbox still lives

`hasLiveSandbox` MUST answer for an analysis or for an index root, or for one lease of either, whether a machine can still exist: a machine that starts, a machine that runs, or a machine that the backend still has. It MUST NOT give `false` while such a machine exists. The core runtime MUST give the answer to a host.

#### Scenario: The old sandbox of a step is gone

- **GIVEN** a lease whose machine went away at an idle removal, and a backend that has no machine of the lease
- **WHEN** a consumer asks for the lease key
- **THEN** the answer is `false`

#### Scenario: A machine that still stops

- **GIVEN** a released lease of an analysis, whose machine the backend still has
- **WHEN** a host asks for the analysis
- **THEN** the answer is `true`, and it is `false` after the backend has no machine of the analysis

#### Scenario: A sandbox of another analysis

- **GIVEN** a live machine of a different analysis only
- **WHEN** a host asks for the analysis
- **THEN** the answer is `false`

#### Scenario: A sandbox of an index root

- **GIVEN** a live machine of the profile of the index root `ir1`
- **WHEN** a host asks for the index root `ir1`, and then for the index root `ir2`
- **THEN** the answer is `true` for `ir1` and `false` for `ir2`, and it is `false` for `ir1` after the backend has no machine of it

### Requirement: A command runs only while the host confirms the access of its work

The sandbox part of `assembleCoreRuntime` MUST take an optional gate `confirmAccess: (session: SpawnSession) => ResultAsync<void, GateFailure>`. When it is absent, an exec asks nothing.

`exec` MUST ask the gate with the session of its lease before the submit of each command. When the submit is later than 30 s after the confirmation, for example after a wait for a machine, `exec` MUST ask again. While the command runs, the exec asks each 30 s (see the harness-sandbox-exec spec).

A transient failure is an outage of the host. Before the submit, `exec` MUST wait for the end of the outage, and it MUST start no command. A wait of `exec` for the host MUST be a wait in place of the work (see the work-pause spec), thus a person can see it, hold it, and stop it.

Each other failure is a refusal. A refusal MUST end the command as a cancel does: the module MUST release the lease, thus the machine goes away and the capacity is free. The release MUST repeat until it lands. Each other failure of an exec under the gate MUST release the lease too, because its command can still run and nothing asks the host for it. The next command needs a new acquire. The outputs of earlier commands stay. The files that the refused command wrote stay on the disk with no record. The refusal MUST NOT be a result of the tool. With `suspend: true`, the work MUST pause with the cause `host` and the reason. With `credential: true`, the work MUST pause with the cause `credential`. With no flag, the work MUST fail, and its text MUST NOT hold the reason of the host.

#### Scenario: The host refuses while a command runs

- **GIVEN** a command that runs, and a host that begins to refuse
- **WHEN** 30 s pass after the last confirmation
- **THEN** the exec ends with the refusal, the machine is gone, and the lease is released

#### Scenario: The host refuses before the submit

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false })`
- **WHEN** an agent runs a command
- **THEN** no command runs, the lease is released, and the work fails

#### Scenario: The answer to the submit is lost

- **GIVEN** a host with a gate, and a submit whose answer does not come back
- **WHEN** the exec fails
- **THEN** the lease is released, and the machine is gone

#### Scenario: The database does not answer at a refusal

- **GIVEN** a refused command, and a database that does not answer
- **WHEN** the database answers again
- **THEN** the lease is released, and then the refusal reaches the work

#### Scenario: An outage before the submit

- **GIVEN** a gate that gives a transient failure and then `ok`
- **WHEN** an agent runs a command
- **THEN** the command runs one time, after the `ok`, and the model sees no failure

#### Scenario: A wait for a machine outlasts the confirmation

- **GIVEN** a lease that waits for its machine for longer than 30 s
- **WHEN** the machine is ready, and the host refuses now
- **THEN** no command runs

#### Scenario: A refused credential pauses the work

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false, credential: true })` while a command of a step runs
- **WHEN** the exec asks the gate
- **THEN** the step pauses with the cause `credential`, and the machine is gone
- **AND** after the resume, the agent can acquire a sandbox and run the command on a new machine

#### Scenario: A refusal with the suspend flag

- **GIVEN** a gate that gives `err({ reason: "account_frozen", suspend: true })`
- **WHEN** the exec asks the gate
- **THEN** the work pauses with the cause `{ kind: "host", reason: "account_frozen" }`

#### Scenario: A host with no gate

- **GIVEN** a runtime with no `confirmAccess`
- **WHEN** an agent runs a command
- **THEN** the command runs, and its events go out as they arrive
