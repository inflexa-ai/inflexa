## MODIFIED Requirements

### Requirement: Prune dead anchors

The system SHALL register `inflexa prune` as a client of `POST /api/v1/anchors/prune`. The server SHALL select each anchor with `markerWritten: true` whose `cachedPath` no longer exists and which `resolveAnchor` cannot re-find. The command SHALL send the absolute folder of the client as `cwd`, and the search for a moved folder SHALL start there, never in the folder of the server. It SHALL NOT select an anchor that the search finds again. The command SHALL first send a dry run, list each selected anchor with its analysis count, and ask for confirmation. On confirmation it SHALL send the ids of the listed anchors, so an anchor whose folder goes after the preview is not taken.

The server SHALL keep an anchor when the busy gate of the local server reports work for one of its analyses, and SHALL report that anchor as skipped with the analysis and the reasons. For each other anchor, it SHALL reclaim the Postgres footprint of each analysis through the pool of its booted runtime, then delete the analyses, each with its erase from the provenance log (`prov-log`), and then the anchor. The purge SHALL precede each SQLite delete, because the SQLite rows carry the only copy of the analysis ids. When the runtime is not ready and a selected anchor holds an analysis, the server SHALL refuse with 503 `unavailable` and prune nothing.

A failed purge SHALL stop the prune before the first SQLite delete, and the message SHALL say that nothing was lost. The server SHALL ask the provenance log for each analysis if it takes the erase (`prov-log`), before the first purge. When one answer is an error, for example because of a damaged signing key, the server SHALL refuse the prune with 409 `conflict`, the analysis, and the reason, and it SHALL change nothing. Then the server SHALL empty the recorder and write the history of each analysis to `deleted-analyses` (`prov-bundle`), also before the first purge, because a prune is no decision against the history: the bundle of an analysis with an entry in the log, and the old signed document of each other one that has it. When one history cannot be written, the server SHALL refuse in the same way, and each analysis and each anchor stays. The message SHALL have the reason, and SHALL say that the person can delete that analysis with its files when the cause cannot be repaired. An analysis that another process deleted has no history: the prune SHALL purge nothing for it and continue. A history whose record still waits in memory, or whose signing key is damaged, cannot be written. An analysis with no history needs no key.

A prune SHALL remove each history that it wrote for an analysis that stays, because the analysis still has it: one whose delete did not start, and one whose delete stopped because the export is not its newest history. After each other error of a delete, the history SHALL stay, because the row can be gone. The answer SHALL give the place of each history that stays, and if it has a gap, also when the prune stops after a delete. The message SHALL NOT say that the analysis of such a history is deleted. The command SHALL print the folder of the histories and each analysis whose history has a gap. When the prune has no answer after 3 seconds, the command SHALL print one line that it still works.

The delete of each analysis SHALL compare the newest leaf with the last leaf of its bundle, or with "no entry" for an analysis that had none, and the old document with the exported one. Because the purge is idempotent, a second `inflexa prune` after the cause is fixed SHALL complete the prune.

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

#### Scenario: A prune keeps the history

- **GIVEN** a dead anchor with an analysis that has entries in the log, with one that has only an old signed document, and with one that has no history
- **WHEN** `inflexa prune` is confirmed
- **THEN** `deleted-analyses` has the bundle of the first analysis, the document of the second one, and nothing of the third one, and the analyses are gone
- **AND** the command prints the folder of the histories

#### Scenario: A first entry during a prune

- **GIVEN** a prune of an analysis that has no entry in the log
- **WHEN** its first entry comes after the check of the bundles
- **THEN** the prune stops at that analysis with the reason, and the analysis, its entry, and the anchor stay
- **AND** `deleted-analyses` has no history of it, also after a second try, and the message names no history

#### Scenario: A stopped prune and the history of another process

- **GIVEN** a prune that wrote the history of an analysis
- **WHEN** another process removes the exports of that analysis and writes its own history of it, and the prune then stops before the delete
- **THEN** the history of the other process stays, also after that process erases the analysis

#### Scenario: Another process deletes an analysis during a prune

- **GIVEN** a dead anchor with two analyses
- **WHEN** another process deletes one of them before its history is written
- **THEN** the prune deletes the other one and the anchor, and it purges and names only that one

#### Scenario: A history of a prune cannot be written

- **GIVEN** a dead anchor with two analyses that have entries, and a damaged entry of the second one
- **WHEN** `inflexa prune` is confirmed
- **THEN** the server answers 409 `conflict` with the second analysis and the reason, and no analysis is purged or deleted
- **AND** `deleted-analyses` has no history of this prune, also after a second try

#### Scenario: A prune that stops at a delete

- **GIVEN** a dead anchor with two analyses that have entries
- **WHEN** the delete of the first one is good, and the delete of the second one fails
- **THEN** the message names the folder of the histories, and the analyses whose history has a gap

#### Scenario: A folder that comes back during a prune

- **WHEN** an anchor of a prune gets a new path before the purge of its analyses
- **THEN** its analyses stay, and `deleted-analyses` and the answer have no history of them

#### Scenario: A damaged key and an old document

- **GIVEN** a dead anchor with an analysis that has an old signed document and no entry in the log, and a damaged key file
- **WHEN** `inflexa prune` is confirmed
- **THEN** the server answers 409 `conflict` with that analysis and the message of the damaged key, and the anchor stays
