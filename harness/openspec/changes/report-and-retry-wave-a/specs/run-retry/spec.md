## ADDED Requirements

### Requirement: Each dispatch of a plan run holds a token
Each reservation of a plan run MUST write a new dispatch token on the run row: a new run, a rerun of the same launch call, an ad hoc redelivery, and a reopen of a retry. The authorization of the dispatch MUST carry that token. The mandate reference of a run MUST change only under the current token, and the write MUST tell the caller whether it changed the row.

#### Scenario: A late dispatcher with a stale token cannot write the mandate reference
- **GIVEN** a run whose first dispatcher holds token A, and a reopen that wrote token B
- **WHEN** the first dispatcher writes its mandate reference with token A
- **THEN** the write changes nothing, and it tells the caller so
- **AND** a write with token B changes the reference

### Requirement: A failed start frees the plan slot
When the workflow start of a dispatch fails and DBOS holds no workflow of the run, the dispatch MUST fail the run at once while it holds the current token, and revoke its mandate. Then a new attempt for the same plan MUST get a new run with no restart of the host. When DBOS holds the workflow, the run MUST stay as it is.

#### Scenario: A new attempt after a failed start gets a new run
- **GIVEN** a retry whose launcher throws before DBOS writes the workflow
- **WHEN** a person retries the same plan with a new attempt id
- **THEN** the new attempt starts a new run, and no restart and no boot repair runs between the two

#### Scenario: A start that DBOS holds keeps its run
- **GIVEN** a retry whose launcher throws after DBOS wrote the workflow
- **THEN** the run stays `running`, and a replay of the attempt gives `retry_attempt_pending` or the run

### Requirement: The workflow of a run works only under the current token
The workflow input of a plan run MUST carry the token of its dispatch. Before any work, the workflow MUST claim the run row in one statement under that token. When the run is no longer `running`, the workflow MUST end with no work, keep the row, and revoke its own mandate. When the run is `running` under a different token, or when the claim fails each attempt, the workflow MUST fail the run with no work and revoke its own mandate.

#### Scenario: A late start of a failed dispatch does no work
- **GIVEN** a dispatch that failed its run after a launcher throw
- **WHEN** DBOS starts the workflow of that dispatch later
- **THEN** the workflow opens no charge and writes no step row, and the run keeps its failure

#### Scenario: A start of a replaced dispatch ends the run
- **GIVEN** a run whose row holds token B, and a workflow whose input holds token A
- **WHEN** the workflow starts
- **THEN** the workflow opens no charge and writes no step row, the run is `failed`, and the mandate of each dispatch is revoked

### Requirement: A claimed run takes no dispatch write
After the claim, a renewal, a reopen, a fail of a dispatch, and the boot repair MUST refuse the run under the row lock.

#### Scenario: A dispatch write in flight decides the claim
- **GIVEN** a renewal, a fail, or a reopen of the run that holds the row lock and did not commit
- **WHEN** the workflow claims the run
- **THEN** the claim waits for the commit, and the workflow does no work

#### Scenario: A claimed run takes no dispatch write
- **GIVEN** a run that its workflow claimed
- **WHEN** a renewal, a fail, a reopen, or the boot repair meets the run
- **THEN** each one leaves the run as it is

### Requirement: A new dispatch revokes the mandate that it replaces
A renewal and a reopen MUST give the mandate reference of the earlier dispatch to the new dispatch, and the row MUST keep it until the new dispatch writes its own. The new dispatch MUST revoke it with its own credential after its reservation commits, and it MUST authorize and start only after that revoke succeeds. When the revoke fails, the dispatch MUST fail the run and keep the reference. A revoke of a mandate that is stopped already MUST succeed. The credential that a revoke by mandate id carries can be revoked already, thus a host MUST then stop the mandate under its own identity.

#### Scenario: A stalled dispatch loses its mandate
- **GIVEN** a dispatch that wrote its mandate and stalled before its start
- **WHEN** a replay of the attempt reopens the run
- **THEN** the replay revokes the mandate of the stalled dispatch, and the row names the mandate of the replay

#### Scenario: The revoke of a replaced mandate fails
- **GIVEN** a run row that names the mandate of an earlier dispatch
- **WHEN** the host cannot revoke that mandate for a new dispatch
- **THEN** the new dispatch authorizes nothing, the run is `failed`, and the row still names the mandate of the earlier dispatch

### Requirement: The boot repair ends a run whose workflow did no work
The boot repair MUST fail a `running` run that holds a dispatch token and no claim, when its workflow ended. A claimed run MUST stay.

#### Scenario: A workflow that ended before its claim
- **GIVEN** an unclaimed `running` run with a token, whose workflow ended with an error
- **WHEN** the host boots
- **THEN** the run is `failed`, and its plan slot is free
