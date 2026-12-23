# Spec Delta

## MODIFIED Requirements

### Requirement: A farm dies with its analysis behind a hardened gate

The analysis delete flow MUST remove the farm of the analysis. The delete
runs in the local server, behind the busy gate of the server. The gate
MUST hold while live work runs: a chat turn or a durable run.

The gate MUST read the liveness of a run from the
durable status of its workflow, not from the run row. Thus a stale
`running` row whose workflow is terminal does not block the delete. A
ledger or a status table that the gate cannot read MUST block. The
reclaim MUST reap a farm whose analysis the database no longer holds.

#### Scenario: A stale running row does not block

- **GIVEN** an analysis with a `running` run row whose host died, and whose workflow is terminal
- **WHEN** the user deletes the analysis
- **THEN** the gate reads the run as not live, and the delete proceeds with the farm removal

#### Scenario: A live run blocks the delete

- **GIVEN** an analysis with a run whose workflow is live
- **WHEN** the user deletes the analysis
- **THEN** the server refuses the delete as busy, and the farm stays
