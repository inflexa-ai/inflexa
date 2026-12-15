## MODIFIED Requirements

### Requirement: The ledger is readable at the session, run, and step grains

The CLI SHALL provide read paths reporting an analysis's recorded consumption grouped by session, by run, and — within one run — by step. Each SHALL return per-quantity sums and a call count per group, and SHALL preserve the absent-means-not-reported rule: a quantity no row in a group reported SHALL read back as absent, never as zero.

The CLI SHALL additionally provide read paths for: ONE session's totals INCLUDING the runs it launched; one session's consumption grouped by served model and by agent; and per-analysis totals across several analyses in one read, so a picker listing them does not issue a query per row.

These read paths SHALL require no schema change. Every grouping column is already stored, and every query SHALL be constrained to one analysis so the existing scope index remains the selective one.

#### Scenario: An analysis's sessions are reported separately

- **GIVEN** an analysis whose calls span two conversation threads
- **WHEN** the session grain is read
- **THEN** each thread appears as its own group with its own figures and call count

#### Scenario: A run's steps are reported within that run

- **GIVEN** a run whose calls span three steps
- **WHEN** the step grain is read for that run
- **THEN** each step appears as its own group, and steps of other runs do not appear

#### Scenario: A group that reported nothing is not reported as zero

- **GIVEN** a run whose provider reported no usage on any call
- **WHEN** the run grain is read
- **THEN** the run appears with its call count and absent figures, distinguishable from a run that reported zero

#### Scenario: A session's totals can be read with its runs folded in

- **GIVEN** a conversation that launched a run, both stamped with the same thread
- **WHEN** the session's inclusive totals are read
- **THEN** they cover the conversation's calls and the run's together

#### Scenario: Several analyses' totals are read at once

- **GIVEN** a list of analyses to display side by side
- **WHEN** their totals are read
- **THEN** one query returns a total per analysis rather than one query per analysis

### Requirement: The grains partition the analysis total by where the work ran

A call SHALL be attributed to exactly one grain, following the frame it ran in: a chat turn's calls belong to its session, a run's calls belong to that run, a run step's calls additionally belong to that step, and the calls of an earlier analysis profile belong to the unattributed group rather than to any run. The profile of a source records its calls under the scope of the source (`scope_kind = 'source'`), not under an analysis, and the source list shows its cost. A session's figures SHALL NOT include the runs it launched.

An earlier analysis profile SHALL be excluded from the run grouping wherever runs are grouped. It is not a run: the id it is recorded under is a synthetic literal with no run-ledger row, no run listing shows it, and the sidebar has always treated the data profile and runs as separate entities — only the ledger's single run-id column conflates them, and a profile appearing among runs is a row a reader cannot cross-reference against anything.

The analysis headline SHALL remain the total over every call, so that the grains below it partition that total rather than overlapping it.

A call carrying neither a thread nor a run is possible — background and boot-time work runs under an analysis scope without either — so the grains SHALL account for it explicitly as an unattributed group rather than letting it fall out of the breakdown. Recorded consumption SHALL NOT be visible in the headline and absent from every grain beneath it: a figure that appears in a total but nowhere in its parts reads as a defect in the ledger, and hiding it is worse than naming it.

This partition is the reading the grain REPORTS use. A surface answering "what has this conversation cost" — the sidebar's session figure — folds a session's runs into it instead, and SHALL say which reading it shows. Both are legitimate and they differ by the whole of a run; the hazard is not that both exist but that both are called "session usage" without saying so.

#### Scenario: A run launched from a chat is not counted twice

- **GIVEN** a conversation that launched a run, and both grains displayed together
- **WHEN** the session and run figures are read
- **THEN** the run's tokens appear under the run and not also under the session

#### Scenario: The data profile does not appear among the runs

- **GIVEN** an analysis with one run and the usage rows of an earlier analysis profile
- **WHEN** the run grain renders
- **THEN** only the run appears, and the profile's figures count in the unattributed group

#### Scenario: The grains reconcile with the headline

- **GIVEN** an analysis with chat turns, runs, the usage rows of an earlier analysis profile, and calls carrying neither a thread nor a run
- **WHEN** the session, run, and unattributed figures are summed per quantity
- **THEN** they equal the analysis headline

#### Scenario: Work belonging to no session or run is still shown

- **GIVEN** an analysis whose only calls carry neither a thread nor a run
- **WHEN** the grains render
- **THEN** an unattributed group carries those figures rather than the breakdown appearing empty
