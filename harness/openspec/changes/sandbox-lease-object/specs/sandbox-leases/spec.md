# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: A refused spawn pauses the lease workflow`
- TO: `### Requirement: A refused spawn pauses the start of the machine`
- FROM: `### Requirement: A reconciler removes each machine that no live lease owns`
- TO: `### Requirement: A sweep ends each lease and removes each machine that no consumer holds`

## MODIFIED Requirements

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

### Requirement: A refused spawn pauses the start of the machine

The module MUST call the label gate before each spawn. A refusal with the suspend flag MUST pause the start of the machine under the work of the consumer, and a release MUST end that pause. `acquire` MUST continue to wait, and it MUST write the pause part to the stream of the consumer. A refusal with no suspend flag MUST end the lease, and `acquire` MUST give `refused` with the reason of the host.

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

#### Scenario: A release during the pause

- **GIVEN** a lease that waits at the label gate
- **WHEN** a host cancels the run
- **THEN** the pause ends, no row of the pause stays, and the lease is released

#### Scenario: A release after the row of the pause went

- **GIVEN** a lease that waits at the label gate, and a cancel of the run that deleted the row of its pause
- **WHEN** the lease is released
- **THEN** the start ends, and the lease holds no capacity

### Requirement: Acquire takes only a session that can go into a workflow input

`acquire` MUST take the spawn session of a run step or of a data profile. The input of the method that starts a machine MUST carry that session, because the label gate reads it at each spawn. A request session MUST NOT go into the input.

#### Scenario: A data profile acquires

- **WHEN** the data-profile body acquires its lease
- **THEN** the input of the method carries the run session of the profile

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

## ADDED Requirements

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

`hasLiveSandbox` MUST answer for an analysis, or for one lease of it, whether a machine can still exist: a machine that starts, a machine that runs, or a machine that the backend still has. It MUST NOT give `false` while such a machine exists. The core runtime MUST give the answer to a host.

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

## REMOVED Requirements

### Requirement: Each lease has one detached lease workflow

**Reason**: A workflow that lives as long as a lease adds a checkpoint at each tick, and an upgrade strands it.
**Migration**: The changes of a lease are short methods of a durable object. See "The changes of one lease occur one at a time".
