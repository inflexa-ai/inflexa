# Spec Delta

## MODIFIED Requirements

### Requirement: The thread type is a closed set the store validates

`thread_type` SHALL hold one value from a closed set the harness defines: `conversation`, `report`, `planner`, and `analogy`. `conversation` is the default and describes the analysis conversation the product has always had. `report` describes a report session spawned from one. `planner` and `analogy` describe an agent instance of a thread (see the agent-instances capability).

The set SHALL be expressed as a type in the store's public surface, so `Thread.threadType` and `CreateThreadInput.type` both carry it and a caller cannot name a value outside it at compile time. `createThread` SHALL also reject an out-of-set value at run time, because a value read from a database row or crossing a package boundary is not covered by the compile-time type.

The set is closed rather than free-form because the thread's type selects the agent that runs it. That resolution is a separate capability, and it can only be exhaustive over a set with a known membership — a free-form column would push an unmatched value into a run-time fallback that no reader could enumerate.

#### Scenario: A thread created with no type defaults to conversation

- **WHEN** `createThread` is called with no `type`
- **THEN** the row's `thread_type` reads `conversation`

#### Scenario: Each member of the set round-trips

- **WHEN** a thread is created with each member of the set
- **THEN** each row reads back the type it was created with

#### Scenario: A type outside the set is rejected

- **WHEN** `createThread` is called with a `type` that is in no member of the set
- **THEN** the create fails and no row is written
