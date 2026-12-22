# durable-objects Specification

## Purpose
Define when an entity of the harness is a durable object, and the one way to call it, thus its changes occur one at a time without a hand-written lock.

## Requirements

### Requirement: The methods of one object run one at a time

Each durable object MUST have a mailbox: a queue with one partition for each object id that runs one method at a time in each partition. A caller MUST reach a method only through the mailbox. Different objects MUST run in parallel.

#### Scenario: Concurrent calls on one object

- **WHEN** five callers call a method of the same object at the same time
- **THEN** each method runs one time, and no two of them overlap

#### Scenario: Calls on different objects

- **WHEN** callers call a method of different objects at the same time
- **THEN** the methods overlap

### Requirement: No code reaches an object around its mailbox

A lint rule MUST refuse the registration of an object, a class of an object, and a direct reference to an object outside the mailbox module and the module that defines the object.

#### Scenario: A direct call

- **WHEN** a module of the harness calls a method through a reference to the object
- **THEN** the lint fails, and its message names the mailbox

### Requirement: A method is not a child of its caller

A call from the body of a workflow MUST fail before it enqueues a method, because the method would be a child of the caller. A call from a step or from outside a workflow MUST enqueue a method with no parent.

#### Scenario: A cancel of the caller

- **GIVEN** a step that called a method of an object
- **WHEN** a host cancels the workflow of the step with its children
- **THEN** the method runs to its end

#### Scenario: A call from a body

- **WHEN** the body of a workflow calls a method outside a step
- **THEN** the call throws, and no method is in the queue

### Requirement: A wait for a method ends at the cancel of the caller

A caller that waits for the result of a method MUST read the cancel state of its own workflow at most one time in each 10 s. On a cancel it MUST throw `DBOSWorkflowCancelledError`.

#### Scenario: A canceled caller

- **GIVEN** a step that waits for a method that runs for one minute
- **WHEN** a host cancels the workflow of the step
- **THEN** the wait throws `DBOSWorkflowCancelledError` before the method ends

### Requirement: A method continues after a crash

A method MUST be a durable workflow. After a crash, the method MUST continue from its last completed step, and the next method of the object MUST wait for its end.

#### Scenario: A crash between two steps

- **GIVEN** a method that completed its first step, and then its host stopped
- **WHEN** the host starts again
- **THEN** the method runs its second step, the first step does not run again, and a method that waited in the mailbox runs after it

### Requirement: An object holds only what no other part reads

Data that a query compares, lists, or joins MUST be in SQL, and an object can guard such a row. An object MUST NOT hold a copy of a row. An object MUST parse each value that it reads from its own state, and that state MUST hold no session and no credential. The purge of an analysis MUST remove the methods of each object of the analysis, and its state when it has one.

#### Scenario: A purge with no engine

- **GIVEN** a process with a Postgres pool and no launched engine, and a second analysis with a lease
- **WHEN** it purges an analysis whose lease started a machine
- **THEN** no method of the lease of the analysis remains in the ledger of the workflows, and the methods of the lease of the second analysis stay
