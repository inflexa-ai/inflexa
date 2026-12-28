# Spec Delta

## MODIFIED Requirements

### Requirement: Purge names what it does not reach

`purgeAnalysis` MUST NOT remove state that it cannot attribute to an analysis.
Its contract MUST state those exclusions, thus nobody mistakes an absent
coverage for a delivered coverage. It MUST NOT touch these items:

- the scheduled operational workflows (the sandbox reconciler and the
  notification sweep). They belong to no analysis, and they accumulate
  independently of each purge.
- the `messages` rows whose thread row is gone already. They carry no analysis
  attribution, and by construction nothing can reach them.
- the workspace files on disk, with the exec records of the sandboxes. The
  embedder owns their disposal.
- the provenance facts (`cortex_prov_events`). The log of the host is permanent,
  and these rows are the only memory of the numbers and of the event ids that it
  has. A fact that waits for the log keeps its content until the log has it. A
  fact that became a gap keeps its content for all time.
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
