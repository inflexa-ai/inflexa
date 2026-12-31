## MODIFIED Requirements

### Requirement: Prune dead anchors

The system SHALL register `inflexa prune` as a client of `POST /api/v1/anchors/prune`. The server SHALL select each anchor with `markerWritten: true` whose `cachedPath` no longer exists and which `resolveAnchor` cannot re-find. The command SHALL send the absolute folder of the client as `cwd`, and the search for a moved folder SHALL start there, never in the folder of the server. It SHALL NOT select an anchor that the search finds again. The command SHALL first send a dry run, list each selected anchor with its analysis count, and ask for confirmation. On confirmation it SHALL send the ids of the listed anchors, so an anchor whose folder goes after the preview is not taken.

The server SHALL keep an anchor when the busy gate of the local server reports work for one of its analyses, and SHALL report that anchor as skipped with the analysis and the reasons. For each other anchor, it SHALL reclaim the Postgres footprint of each analysis through the pool of its booted runtime, then delete the analyses, each with its erase from the provenance log (`prov-log`), and then the anchor. The purge SHALL precede each SQLite delete, because the SQLite rows carry the only copy of the analysis ids. When the runtime is not ready and a selected anchor holds an analysis, the server SHALL refuse with 503 `unavailable` and prune nothing.

A failed purge SHALL stop the prune before the first SQLite delete, and the message SHALL say that nothing was lost. The server SHALL ask the provenance log for each analysis if it takes the erase (`prov-log`), before the first purge. When one answer is an error, for example because of a damaged signing key, the server SHALL refuse the prune with 409 `conflict`, the analysis, and the reason, and it SHALL change nothing. Because the purge is idempotent, a second `inflexa prune` after the cause is fixed SHALL complete the prune.

The server MUST run the busy gate of each analysis again directly before its purge. A turn, a run, or a profile can start on an analysis while the purges before it run. When the gate reports work, the server MUST stop the prune with 409 `busy`. The answer MUST name the analysis and the work, and the server MUST delete no SQLite row. A second `inflexa prune` then keeps the anchor of that analysis.

#### Scenario: Prune offers to drop a gone folder's records

- **WHEN** an anchor's folder has been deleted and cannot be re-found
- **THEN** `inflexa prune` lists it with its analysis count and, on confirmation, deletes them

#### Scenario: Re-findable anchors are not pruned

- **WHEN** an anchor's folder moved but is still re-findable via reconciliation
- **THEN** `inflexa prune` does not list or delete it

#### Scenario: Pruning reclaims each analysis's Postgres footprint first

- **GIVEN** a dead anchor with two analyses that have conversations and runs
- **WHEN** `inflexa prune` is confirmed
- **THEN** the purge runs for both analysis ids before either SQLite row is deleted

#### Scenario: An analysis with work keeps its anchor

- **GIVEN** a dead anchor whose analysis has a chat turn that runs in the server
- **WHEN** `inflexa prune` is confirmed
- **THEN** that anchor and its analyses stay, and the command names the analysis and the work that holds it

#### Scenario: A server with no runtime prunes no analysis

- **GIVEN** a server whose runtime is not ready, and a dead anchor that holds an analysis
- **WHEN** `inflexa prune` is confirmed
- **THEN** the server refuses with 503 `unavailable`, and no anchor and no analysis row is deleted

#### Scenario: A failed purge leaves the prune retryable

- **GIVEN** a confirmed prune whose purge fails on one analysis
- **WHEN** the failure is reported
- **THEN** every SQLite row remains, and a second `inflexa prune` after the cause is fixed completes

#### Scenario: A damaged key and a prune

- **GIVEN** two dead anchors, an analysis of the second one that has an entry in the provenance log, and a damaged key file
- **WHEN** `inflexa prune` is confirmed
- **THEN** the server answers 409 `conflict` with that analysis and the message of the damaged key, no analysis is purged, and the two anchors stay

#### Scenario: Work that starts during the prune stops it before the purge of its analysis

- **GIVEN** a dead anchor with two analyses, and a chat turn that starts on the second analysis while the server purges the first one
- **WHEN** the prune reaches the second analysis
- **THEN** the server answers 409 `busy` with the analysis and the work, it does not purge the second analysis, and every SQLite row remains

### Requirement: A prune deletes only what it read under the locks

A prune MUST delete only the analyses that it read under the locks of their projects. The purge of an anchor MUST stop when the anchor gets a new folder. An anchor with a new folder, or with another analysis, MUST stay at the end, and `pruned` MUST NOT name it. The delete of each analysis MUST be one transaction with its erase. The delete of the anchors comes last. A stop between two deletes leaves the other analyses and their anchor, and the next prune goes on. The message of a prune that stops at a delete SHALL have the analysis, the reason, and the count of the deleted analyses.

#### Scenario: A new analysis during the purge

- **GIVEN** a prune that purges the analysis of an anchor
- **WHEN** a person makes another analysis at that anchor before the purge ends
- **THEN** the new analysis and the anchor stay, and `pruned` does not name the anchor

#### Scenario: A repair during the purge

- **GIVEN** a prune that purges the first of two analyses of an anchor
- **WHEN** a repair gives the anchor a new folder
- **THEN** the second analysis and the anchor stay, and `pruned` does not name the anchor
