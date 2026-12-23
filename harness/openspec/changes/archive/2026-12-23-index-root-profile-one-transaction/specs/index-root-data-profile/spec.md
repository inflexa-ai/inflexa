# Spec Delta

## ADDED Requirements

### Requirement: The start of a profile is one transaction

A trigger SHALL authorize the profile, and SHALL make sure that the view of the index root scope holds the index root, before it changes a row. A refusal of either SHALL change nothing. Then one transaction SHALL lock the row of the index root. When a profile runs, the transaction SHALL set the request flag, and the trigger SHALL give `requested`. Else it SHALL claim the row and enqueue the workflow, and the trigger SHALL give `started`. No observer SHALL see a claimed row with no workflow. The trigger SHALL list no file. A trigger that did not start a profile SHALL revoke its authorization.

#### Scenario: Eight triggers at one time

- **GIVEN** an index root whose profile does not run
- **WHEN** 8 triggers of it run at the same time
- **THEN** one gives `started` and the others give `requested`, one workflow runs, and one more attempt runs after it

#### Scenario: A host dies directly after the commit

- **GIVEN** a host that gets SIGKILL directly after the commit of a start
- **WHEN** a host starts again
- **THEN** the profile runs to its end, with no repair and no second trigger

#### Scenario: A refused authorization

- **GIVEN** a `RunAuthorizer` whose `authorize` gives an `err`
- **WHEN** the embedder triggers a profile
- **THEN** the trigger gives the refusal of the host, no row changes, and no workflow starts

#### Scenario: The commit gives no answer

- **GIVEN** a start whose connection fails during the commit
- **WHEN** the server completed the commit
- **THEN** the trigger gives `started`, and it does not revoke the authorization

### Requirement: The end of a profile is one transaction

The end of a profile SHALL change the row only when the row is `running` under the workflow of that profile. One transaction SHALL write the result or the failure. When the request flag is set, the same transaction SHALL clear it, set the row to `running` for the next attempt, and enqueue that attempt with the run session and the priority of this one. Otherwise the profile SHALL revoke its run session. The id of the next attempt SHALL be a function of the id of the attempt before it, thus an end that runs again after a crash starts no second attempt.

#### Scenario: An upload during a profile gives one more attempt

- **GIVEN** a profile of `src1` that runs
- **WHEN** a person uploads two files to `src1`, the embedder triggers the profile, and the profile then completes
- **THEN** one more attempt of the profile of `src1` starts, and its input set holds both files

#### Scenario: A trigger at the time of the end

- **WHEN** a trigger of `src1` and the end of its profile run at the same time
- **THEN** the trigger sets the flag before the end and the end starts the next attempt, or the trigger starts a new profile after the end

#### Scenario: A crash after the commit of the end

- **GIVEN** a profile with a set flag, whose host stops after the commit of the end and before DBOS records the step
- **WHEN** the workflow recovers
- **THEN** one next attempt exists, and its run session is not revoked

#### Scenario: A profile that lost its row

- **GIVEN** a profile whose row a removal deleted
- **WHEN** the profile ends
- **THEN** it writes no row, starts no attempt, and revokes its run session

### Requirement: A dead workflow does not hold its index root

A start that finds a `running` row SHALL read the state of the workflow that the row names, in its transaction. When that workflow ended or does not exist, the start SHALL claim the row, and it SHALL revoke the run session that the input of the dead workflow holds. Each read of the ledger SHALL give such a row the status `failed`, with a reason that says that the workflow ended. A write of the facts of the index root SHALL NOT wait for such a row, and the row SHALL keep the dead workflow, thus the next start revokes its run session. A completion of an index root with no file SHALL revoke that session itself, because no start may follow. A start or a completion that cannot read that session SHALL give `store_failed` and SHALL keep the row. The harness SHALL need no repair at a boot.

#### Scenario: A trigger after DBOS gave a profile up

- **GIVEN** a `running` row of `src1` whose workflow has the status `MAX_RECOVERY_ATTEMPTS_EXCEEDED`
- **WHEN** the embedder triggers the profile of `src1`
- **THEN** the trigger gives `started`, a new profile runs, and the run session of the dead profile is revoked

#### Scenario: A facts write before the next trigger

- **GIVEN** a `running` row of `src1` whose workflow ended, and a facts write of `src1` after it
- **WHEN** the embedder triggers the profile of `src1`
- **THEN** the run session of the dead profile is revoked

#### Scenario: A read of a dead profile

- **GIVEN** a `running` row of `src1` with an earlier result, whose workflow has the status `MAX_RECOVERY_ATTEMPTS_EXCEEDED`
- **WHEN** a host or an agent reads the profile of `src1`
- **THEN** it reads `failed` with the earlier result, and no row changes

#### Scenario: A read at the time of the end

- **GIVEN** a profile of `src1` that writes its end
- **WHEN** a host reads the profile of `src1` again and again until its workflow ended
- **THEN** it reads `running` and then `completed`, and never `failed`

#### Scenario: A read of many index roots

- **WHEN** a host reads the profiles of 100 index roots
- **THEN** the harness sends one statement

#### Scenario: A read of a profile that waits in the queue

- **GIVEN** a `running` row of `src1` whose workflow waits in the queue
- **WHEN** a host reads the profile of `src1`
- **THEN** it reads `running`

### Requirement: The host limits the profiles that run at one time

The profiles SHALL run in a queue of their own. The host SHALL be able to give the count of profiles that run at one time in all of its replicas, and the default SHALL be 4. Each runtime SHALL write the value of its host. A trigger SHALL be able to give a priority, and the lowest number SHALL start first. A next attempt SHALL keep the priority of the attempt before it. A profile that waits in the queue SHALL have the status `running`, and its start time SHALL be the time when its body starts.

#### Scenario: Six profiles with a limit of 4

- **GIVEN** a limit of 4, and 6 triggers of different index roots
- **WHEN** the profiles start
- **THEN** 4 run at one time, and the other 2 start when a profile ends

#### Scenario: A lower number goes first

- **GIVEN** a full queue, and two profiles that wait with the priorities 5 and 1
- **WHEN** a profile ends
- **THEN** the profile with the priority 1 starts

### Requirement: A removal revokes each profile that it cancels

`removeIndexRootProfiles` SHALL revoke the run session of each workflow that it cancels, from the input of that workflow, because a workflow that waits in the queue runs no code after a cancel. A failed revoke SHALL go to the log, and it SHALL NOT stop the removal. The removal SHALL cancel the workflows and delete the rows under the locks of the rows, thus no next attempt escapes it. A failed cancel, or a failed read of the run sessions, SHALL keep the rows, and the removal SHALL give `store_failed`. After the cancel, the removal SHALL revoke the run sessions and end the leases, also when its commit gives no answer.

#### Scenario: A profile that waits in the queue

- **GIVEN** a profile of `src2` that waits in the queue
- **WHEN** the embedder calls `removeIndexRootProfiles` for `src2`
- **THEN** its workflow is canceled, its run session is revoked, and its row is gone

#### Scenario: A removal at the time of an end with a next attempt

- **GIVEN** a profile of `src2` with a set request flag
- **WHEN** its end and a removal of `src2` run at the same time
- **THEN** the row of `src2` is gone, and no attempt of `src2` stays active

#### Scenario: A cancel fails

- **GIVEN** a profile of `src2` that runs, and a cancel that fails
- **WHEN** the embedder calls `removeIndexRootProfiles` for `src2` two times, and the second cancel succeeds
- **THEN** the first call gives `store_failed` and keeps the row, and the second call cancels the workflow and deletes the row

## REMOVED Requirements

### Requirement: A request during a profile is not lost
**Reason**: One transaction replaces the loop of two statements.
**Migration**: See "The start of a profile is one transaction" and "The end of a profile is one transaction".

### Requirement: A trigger after the terminal write starts a profile
**Reason**: The lock of the row gives the order.
**Migration**: See "The end of a profile is one transaction".

### Requirement: A profile whose workflow died does not hold its source
**Reason**: No reconcile exists.
**Migration**: See "A dead workflow does not hold its index root".

### Requirement: A claim in flight is not an orphan
**Reason**: No claim exists before its workflow.
**Migration**: None.
