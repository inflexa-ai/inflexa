## ADDED Requirements

### Requirement: A purge leaves no content of a refused fact

`purgeAnalysis` MUST empty the content of each provenance fact of the analysis that is a gap, in the transaction that removes the rows of the analysis. The row MUST keep its name, its number, and its reason. After the purge, a fact of the analysis that becomes a gap MUST keep no content, also when it came after the purge, and also when the refusal and the purge run at the same time. The purge MUST change no content of another analysis. An `ANALYZE` of the server MUST copy no content of a fact into the statistics.

The purge MUST remember the id of the analysis in the same transaction, and no code removes that id. A second purge MUST pass.

#### Scenario: A purge after a refusal

- **GIVEN** an analysis with a fact that the log refused
- **WHEN** the analysis is purged
- **THEN** the row of the fact has its name, its number, and its reason, and no content

#### Scenario: A refusal after the purge

- **GIVEN** a purged analysis with a fact that waits for the log
- **WHEN** the log refuses the fact
- **THEN** the log gets a gap, and the row has no content

#### Scenario: A refusal at the same time

- **GIVEN** a purge and a refusal of one analysis that run at the same time
- **WHEN** the two end, in each order
- **THEN** the row of the fact has no content

#### Scenario: A mark of sent facts at the same time

- **GIVEN** a purge and a mark of the same gaps that run at the same time, on a host with a stricter default isolation level
- **WHEN** the two end, in each order
- **THEN** neither one fails, and each row has no content

#### Scenario: A host that is lost during the purge

- **WHEN** the host of a purge sends no message for 30 s after the last statement of the purge ended, and the purge has its lock
- **THEN** the server ends the session, the purge has no effect, and the caller can run it again

#### Scenario: An analysis with no facts and an id that is no UUID

- **WHEN** such an analysis is purged
- **THEN** the purge completes

## MODIFIED Requirements

### Requirement: Purge names what it does not reach

`purgeAnalysis` MUST NOT remove state that it cannot attribute to an analysis.
Its contract MUST state those exclusions, thus nobody mistakes an absent
coverage for a delivered coverage. It MUST NOT remove these items:

- the scheduled operational workflows (the sandbox reconciler and the
  notification sweep). They belong to no analysis, and they accumulate
  independently of each purge.
- the `messages` rows whose thread row is gone already. They carry no analysis
  attribution, and by construction nothing can reach them.
- the workspace files on disk, with the exec records of the sandboxes. The
  embedder owns their disposal.
- the provenance facts (`cortex_prov_events`). The log of the host is permanent,
  and these rows are the only memory of the numbers and of the event ids that it
  has. A fact that waits for the log keeps its content until the log has it. The
  purge empties the content of a fact that is a gap, and keeps its row.
- the id of the analysis (`cortex_purged_analyses`). The log can refuse a fact at
  any later time, and the refusal finds the id and keeps no content.
- the sandbox machines. The purge can run in a process with no sandbox
  backend. Thus it MUST mark each lease `released` and keep its row,
  and the sandbox reconciler removes the machine and then the row.

#### Scenario: Scheduled workflows survive a purge

- **GIVEN** scheduled operational workflows in the ledger alongside an analysis's workflows
- **WHEN** `purgeAnalysis` completes for that analysis
- **THEN** the scheduled workflows' rows remain

#### Scenario: Another entity's state survives a purge

- **GIVEN** a second analysis
- **WHEN** one analysis is purged
- **THEN** the second analysis retains every row

#### Scenario: Workspace files are untouched

- **GIVEN** an analysis with files in its workspace tree
- **WHEN** `purgeAnalysis` completes
- **THEN** the files on disk are unchanged and the host remains responsible for their disposal

#### Scenario: The reconciler removes the machine of a purged lease

- **GIVEN** an analysis whose step holds a lease with a live machine
- **WHEN** `purgeAnalysis` completes, and the sandbox reconciler then runs
- **THEN** the machine goes away, and then the lease has no row

#### Scenario: The provenance facts survive a purge

- **GIVEN** an analysis with facts that the log has, and a fact that waits
- **WHEN** `purgeAnalysis` completes for that analysis
- **THEN** each row stays with its number, and the numbers of later facts continue from the highest one
