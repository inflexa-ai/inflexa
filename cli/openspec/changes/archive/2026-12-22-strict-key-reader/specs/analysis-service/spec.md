## MODIFIED Requirements

### Requirement: Deleting an analysis retires its workspace

Deleting the analysis row SHALL NOT be the whole of deleting an analysis. The slug keys the workspace directory and `uniqueSlugForAnchor` hands a freed slug to the next analysis of the same name under the same anchor, so a tree left at `.inflexa/analyses/<slug>/` would be inherited by that successor — its `runs/`, `previews/`, `reports/`, and signed provenance exports appearing under an analysis that never produced them. The system SHALL therefore move the tree out of `analyses/` as part of the deletion.

The system SHALL provide `disposeWorkspace(analysis, mode)` in `src/modules/analysis/output.ts` returning `Result<WorkspaceDisposal, WorkspaceError>`, where `mode` is `"archive"` or `"delete"`, and `WorkspaceDisposal` is `{ kind: "archived"; path }`, `{ kind: "deleted"; path }`, or `{ kind: "absent" }`. `"archive"` SHALL move the tree to `archivedOutputSubdir(slug)` (`.inflexa/analyses_archived/<slug>`), suffixing `-2`, `-3`, … when that destination is taken, so archiving a reused slug never clobbers an earlier archive. `"delete"` SHALL remove the tree. A tree that does not exist — never created, already removed, or living inside an anchor folder that can no longer be located — SHALL be `absent`, not an error.

The delete flow SHALL ask the user which mode to use, defaulting to keeping the files, and SHALL run the disposal BEFORE deleting the row: the filesystem operation is the one that realistically fails, and attempting it first means such a failure leaves both the row and the tree untouched. A failed disposal SHALL abort the deletion and say so. A delete that keeps the files and asks for a provenance export SHALL refuse before it changes anything when a workspace folder is on disk and the signing key file is damaged or cannot be read (`prov-signing`), because the row holds the only copy of the signed history. The refusal SHALL give the message of the damaged key, and SHALL say that the person can delete the analysis anyway if they delete its files too. Deletion SHALL be gated on the same workspace-quiescence predicate as rename.

#### Scenario: Archiving keeps the artifacts and frees the slug

- **GIVEN** an analysis with slug `trial` whose workspace contains `runs/run-1/result.csv`
- **WHEN** it is deleted with the files kept
- **THEN** `.inflexa/analyses/trial/` no longer exists
- **AND** `.inflexa/analyses_archived/trial/runs/run-1/result.csv` does

#### Scenario: A recreated analysis of the same name gets a clean tree

- **GIVEN** analysis "Trial" was deleted (files kept or deleted) in a folder
- **WHEN** a new analysis "Trial" is created in that folder
- **THEN** its slug is `trial`, it resolves to the same workspace root, and that root contains none of the previous analysis's artifacts

#### Scenario: Archiving the same slug twice does not clobber

- **GIVEN** `.inflexa/analyses_archived/trial/` already exists
- **WHEN** another analysis with slug `trial` is deleted with the files kept
- **THEN** its tree is archived at `.inflexa/analyses_archived/trial-2/` and the first archive is untouched

#### Scenario: Permanent deletion removes the tree

- **WHEN** an analysis is deleted with the files deleted
- **THEN** neither `.inflexa/analyses/<slug>/` nor an archive of it exists

#### Scenario: A failed disposal aborts the deletion

- **WHEN** the workspace tree cannot be moved or removed
- **THEN** the analysis row is NOT deleted, and the user is told nothing was lost

#### Scenario: A never-created workspace deletes cleanly

- **WHEN** an analysis that was never opened is deleted
- **THEN** the disposal reports `absent` and the row is deleted

#### Scenario: A damaged signing key refuses a delete that exports

- **GIVEN** an analysis with a workspace folder on disk, and a damaged or unreadable `prov_key.json`
- **WHEN** a client deletes it with the files kept and with a PROV-JSON or a PROV-N export
- **THEN** the server refuses with 409 `conflict`, with the path of the key file and the remedy
- **AND** the row, the stored conversations, and the workspace folder stay

#### Scenario: A delete with no export ignores the key

- **WHEN** the same analysis is deleted with its files, or a client of the API deletes it with no export
- **THEN** the delete continues
