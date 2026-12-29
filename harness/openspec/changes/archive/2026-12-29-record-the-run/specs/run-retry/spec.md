## MODIFIED Requirements

### Requirement: A retry of a paused run ends it in the transaction of the launch

A retry MUST let each person whom the host admits continue a paused run as a new run, under the identity and the credential of that person. It MUST do these acts in this order:

1. The checks, the snapshot, the packages, and the authorization of the new run. A refusal MUST leave the source run paused.
2. In the one transaction of the launch: lock the row of the source run, make sure that the run is still paused, set its status to `canceled` with the reason of a cancel, end its open steps and keep the facts of its end (see the `provenance-recorder` capability), read its completed steps, insert the new run, and enqueue its workflow. A failure MUST roll back each of these writes, thus the source run stays paused.

The completed steps of the new run MUST be the ones that the transaction read.

#### Scenario: A second person continues a paused run

- **GIVEN** a run `r-1` of `u1` where `s1` completed and `s2` waits in `paused`
- **WHEN** `u2` calls `retryRun` on `r-1`
- **THEN** a new run of `u2` starts with `reusedStepRunById === { s1: "r-1" }`, and runs only `s2`
- **AND** `r-1` is `canceled` with `s2`, and the authorization of the new run is the one of `u2`

#### Scenario: The host refuses the second person

- **GIVEN** a paused run `r-1` of `u1`, and a host that refuses to authorize `u2`
- **WHEN** `u2` calls `retryRun` on `r-1`
- **THEN** the retry gives the refusal, and `r-1` stays paused
- **AND** a resume by `u1` continues `r-1`

#### Scenario: The launch of the new run fails

- **GIVEN** a paused run `r-1`, and a launch whose transaction fails after the end of `r-1`
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** `r-1` is `running` and paused, and no new run exists

#### Scenario: A step ends during the authorization

- **GIVEN** a paused run whose step `s3` still runs
- **WHEN** `s3` completes after the start of the retry and before its transaction
- **THEN** the new run reuses `s3`

### Requirement: The new run starts after the end of the paused run

The input of the new run MUST name the paused run that it ended, as `endsRunId`. The body MUST wait for the workflow that ends the work of that run before it opens its charge and before it starts a step (see the `run-cancellation` capability). Thus the two runs never work at the same time. The end commits with the new run, thus a crash after the commit leaves no workflow, no machine, no charge, and no authorization of the earlier run. A failed end MUST go to the log, and the new run MUST go on. A wait that fails for another reason MUST do the same.

#### Scenario: A crash directly after the commit

- **GIVEN** a retry that committed, and a host that stops before the body of the new run starts
- **WHEN** a host starts again
- **THEN** the workflows of the earlier run are canceled, its authorization is revoked, and the new run works to its end

#### Scenario: The threads of the earlier run get its end

- **GIVEN** a paused run of `u1` whose thread subscribes to it
- **WHEN** `u2` retries the run
- **THEN** the inbox of that thread gets one `run.failed` item, the same as for a stop

#### Scenario: The end of the paused run gives up

- **GIVEN** a retry that committed, and an end of the paused run that fails at each try, or a wait for it that fails
- **WHEN** the body of the new run goes on
- **THEN** the new run runs its plan to its end
- **AND** no step of the earlier run is open
