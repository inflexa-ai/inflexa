## REMOVED Requirements

### Requirement: A purge is not serialized against work still starting on the analysis

**Reason**: The row of a run and its workflow commit together, and a launch locks the row of its analysis. Thus the purge can find a run that starts during it.

**Migration**: A host still stops the work of an analysis before it purges it. A purge that overlaps a launch can give an error, and the host calls it again.

## ADDED Requirements

### Requirement: A run that starts during a purge stays reachable

The transaction that deletes the `cortex_*` rows MUST be `READ COMMITTED`, and it MUST lock the row of the analysis before each other data access. That lock MUST exclude the transaction of a launch. Then it MUST read the runs of the analysis again. When it finds a run that the collection of the workflow ids did not find, it MUST fail before it deletes a row, and the purge MUST give an error. A second purge MUST find that run, and it MUST remove its workflow and its rows.

#### Scenario: A launch commits after the purge collected the workflows

- **GIVEN** a purge that collected the workflow ids of an analysis
- **WHEN** a launch commits a run of that analysis before the purge deletes the rows
- **THEN** the purge gives an error, and each `cortex_*` row of the analysis stays

#### Scenario: A launch with a new plan

- **GIVEN** a purge that collected the workflow ids of an analysis
- **WHEN** an ad hoc launch inserts its plan and commits its run before the purge deletes the rows
- **THEN** the purge gives an error, the same as for a plan that existed

#### Scenario: The first launch of an analysis with no row

- **GIVEN** an analysis with a chat, no plan, and no row in `cortex_analysis_state`
- **WHEN** its first launch overlaps the deletes of a purge
- **THEN** the launch waits for the purge, and no workflow of a run stays without the row of its run
- **AND** the run has no subscription of the chat thread that the purge deleted

#### Scenario: The second purge

- **GIVEN** a purge that failed because of a run that started during it
- **WHEN** the host purges the analysis again
- **THEN** the workflow of that run, its row, the thread of its run agent, and its subscription are gone

#### Scenario: A launch waits for the purge

- **GIVEN** a purge that holds the lock of the analysis
- **WHEN** a launch of a plan of the analysis starts
- **THEN** the launch waits, finds no plan after the purge, and fails. It leaves no run, no thread, and no subscription, and it revokes its authorization

### Requirement: A host stops the other work before a purge

The purge finds a run that starts after the collection of the workflow ids, and no other workflow, for example a chat turn. Thus the contract of `purgeAnalysis` MUST tell the host to stop the work of the analysis first. The operation MUST NOT enforce it, because it cannot see the work of a host.

#### Scenario: Other work that starts during a purge

- **GIVEN** a workflow that is no run, and that starts after the purge collected the workflow ids
- **WHEN** the purge ends
- **THEN** the contract does not claim that the purge removed that workflow
