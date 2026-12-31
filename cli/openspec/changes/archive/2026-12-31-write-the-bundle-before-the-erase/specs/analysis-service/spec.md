## ADDED Requirements

### Requirement: A delete that keeps the files writes the bundle first
A delete with `workspace=keep` of an analysis with an entry in the provenance log SHALL write the bundle of the analysis (`prov-bundle`) before the first step that changes something, whatever export the request names. It SHALL write no other export. With a workspace folder, the bundle SHALL be `provenance-bundle` in it, thus it goes to the archive with the files. With no folder there, and with a lost folder, it SHALL be `<slug>-<id>.<random id>` in the folder `deleted-analyses` of the data folder, and the answer SHALL give its path as `exportPath`. `exportPath` SHALL be a path that `inflexa prov verify-file` reads: the folder of a bundle, or the file `provenance.json` of an old document. When the bundle has a gap (`prov-bundle`), the answer SHALL have the export `written_with_gaps`, and the message of the terminal UI SHALL say it.

The check of a long history takes time. When the delete has no answer after 3 seconds, the terminal UI SHALL say one time that it still works.

The delete SHALL refuse with 409 `conflict` when a record of the analysis waits in memory and does not come to the disk, or when the bundle does not exist after the write. The message SHALL say that the analysis was NOT deleted, SHALL have the reason, and SHALL say that the person can delete the files too. Nothing SHALL change then. When another process deleted the analysis before its history is written, the answer SHALL be 404 `not_found`, and no step SHALL run. After the move of the workspace folder, its new place SHALL be on the disk before the purge.

The erase SHALL compare the newest leaf and the old document with the exported ones (`prov-log`). When the analysis got an entry or a newer document in between, or a record of it waits in memory, the answer SHALL be an error of the last step: it says that the analysis stays, and it names the place of the archived files. The delete SHALL then remove the history that it wrote to the data folder, and a new delete writes a new one. After each other error of the last step, that history SHALL stay, because the row can be gone, and the message SHALL name it.

An analysis with no entry in the log and with a workspace folder SHALL keep the export of "Deleting an analysis retires its workspace". With no workspace folder, its old signed document SHALL go to `deleted-analyses` ("The old document of an analysis with no folder goes to the data folder", `prov-bundle`), and the answer SHALL give the path of the document as `exportPath`.

#### Scenario: Files kept
- **GIVEN** an analysis with a workspace folder and entries in the log
- **WHEN** a client deletes it with the files kept, with each value of `export`
- **THEN** the archived folder has `provenance-bundle`, the verifier of the kernel gives `pass` for inclusion and freshness, and the entries are erased from the log

#### Scenario: Files kept, and no folder
- **GIVEN** an analysis with entries in the log, whose home folder the disk does not show, or whose drive is lost
- **WHEN** a client deletes it with the files kept
- **THEN** the bundle is in `deleted-analyses`, only the owner can read that folder, and the answer has the path

#### Scenario: The bundle cannot be written
- **WHEN** the disk refuses the bundle, or a stored entry is damaged
- **THEN** the answer is 409 `conflict` with the reason, and the folder, the conversations, the log, and the row are unchanged

#### Scenario: An entry after the bundle
- **WHEN** the log gets an entry of the analysis between the bundle and the erase
- **THEN** the answer is an error that names the archived files, the row and the entries stay
- **AND** the same delete again writes a bundle with that entry, and it is a success

#### Scenario: An analysis that is gone before its history
- **WHEN** another process deletes the analysis after the request came and before its history is written
- **THEN** the answer is 404 `not_found`, and the workspace folder and the conversations are unchanged

#### Scenario: An analysis with no entry
- **WHEN** a client deletes an analysis with a workspace folder and with no entry in the log
- **THEN** no bundle exists, and the export is the one that the request names

#### Scenario: An old document and no folder
- **GIVEN** an analysis with a signed document from before the log and with no entry, whose home folder the disk does not show
- **WHEN** a client deletes it with the files kept, with each value of `export`
- **THEN** the document and its attestation are in `deleted-analyses`, and `inflexa prov verify-file` accepts the path of the answer

#### Scenario: A history with a gap
- **WHEN** a client deletes an analysis with the files kept, and the recorder left a hole in its history
- **THEN** the delete is a success with the export `written_with_gaps`

#### Scenario: A slow delete
- **WHEN** a delete has no answer after 3 seconds
- **THEN** the person gets one line that it still works, and then the outcome

### Requirement: A delete with the files keeps no history
A delete with `workspace=delete` SHALL write no export, also for a lost folder, because the person gave the history up with the files. It SHALL also remove each export and each bundle of that analysis from `deleted-analyses`, which an earlier try with the files kept can have made, by the rules of "The removal of the exports takes only what the CLI wrote" (`prov-bundle`). It SHALL do this after the purge and before the last step, thus a delete that stops earlier takes no export. A failure SHALL be the error of a failed step: the row stays, and the message has the reason. When `deleted-analyses` is a link that the removal does not go through, the delete SHALL refuse with 409 `conflict` before its first step. The question before a delete with the files SHALL name this removal.

#### Scenario: A lost folder and its files
- **WHEN** a client deletes an analysis with `workspace=delete` and `folder=lost`
- **THEN** no file of it is in the data folder, and the answer has the export `none`

#### Scenario: The person changes the decision
- **GIVEN** a delete with the files kept that stopped at its last step after it wrote its export to `deleted-analyses`
- **WHEN** the person deletes the analysis again with its files
- **THEN** that export and its temporary folder are gone, and the exports of each other analysis stay

#### Scenario: The folder of the exports is a link
- **GIVEN** a `deleted-analyses` that is a link to a folder with an export of the analysis
- **WHEN** the person deletes the analysis with its files
- **THEN** the answer is 409 `conflict` with the names, and the folder, the conversations, and the row are unchanged

## MODIFIED Requirements

### Requirement: Deleting an analysis retires its workspace

Deleting the analysis row SHALL NOT be the whole of deleting an analysis. The slug keys the workspace directory and `uniqueSlugForAnchor` hands a freed slug to the next analysis of the same name under the same anchor, so a tree left at `.inflexa/analyses/<slug>/` would be inherited by that successor — its `runs/`, `previews/`, `reports/`, and signed provenance exports appearing under an analysis that never produced them. The system SHALL therefore move the tree out of `analyses/` as part of the deletion.

The system SHALL provide `workspaceToRetire(analysis)`, which gives the workspace folder of a delete, or `null` for an absent one, and `disposeWorkspace(analysis, found, mode)` in `src/modules/analysis/output.ts` returning `ResultAsync<WorkspaceDisposal, DbError>`, where `found` is that answer, and `mode` is `"archive"` or `"delete"`, and `WorkspaceDisposal` is `{ kind: "archived"; path }`, `{ kind: "deleted"; path }`, or `{ kind: "absent" }`. `"archive"` SHALL move the tree to `archivedOutputSubdir(slug)` (`.inflexa/analyses_archived/<slug>`), suffixing `-2`, `-3`, … when that destination is taken, so archiving a reused slug never clobbers an earlier archive. `"delete"` SHALL remove the tree. A tree that does not exist — never created, already removed, or living inside an anchor folder that the disk does not show — SHALL be `absent`, not an error.

A folder SHALL count as absent only when the disk answers that nothing is there. A folder SHALL count as one that cannot be reached when the anchor folder or the workspace folder gives no answer in 2 seconds, when it gives another error, or when it belongs on a drive that is not connected. A drive that is not connected gives the same answer as a deleted folder, thus the server SHALL look at the nearest place above that is there: a folder of drives (`move-backstop`), or a link to nothing, means a missing drive. An empty folder there SHALL NOT refuse the delete, because a person who deletes their only project leaves one, unless it is in a folder of drives, where it is a mount point. The search for the folder SHALL end after 10 seconds, because the delete holds the lock of its project.

For a folder that cannot be reached, the delete SHALL refuse with 409 `conflict`, the message "The folder of this analysis cannot be reached now. Connect the drive, then delete it again.", and `details.reason` `folder_unreachable`, in each mode and with each export. A workspace at the recorded folder with no marker SHALL refuse in the same way, with a message that names the marker. The refusal SHALL come before any step, thus the folder, the row, the conversations, and the signed history stay.

A person can lose a drive. A delete with `folder=lost` SHALL then delete the analysis without its folder, with `workspace` `{ kind: "left" }`. With the files kept, the server SHALL first write the history to `deleted-analyses` in the data folder, whatever export the request names, and give its path as `exportPath`. For an analysis with an entry in the provenance log, it is the bundle ("A delete that keeps the files writes the bundle first"). For each other one, it is the folder `<slug>-<id>.<random id>` with the signed PROV-JSON export, when a document is stored. The folder SHALL be for the owner only, and the files SHALL be on the disk before the purge. A failed export SHALL refuse the delete. For a folder that can be reached again, `folder=lost` SHALL refuse with 409 `conflict` and delete nothing, because the person was told that the files stay. The terminal UI SHALL send it only after the refusal, and only after the person confirms a second question whose default is to cancel.

A delete that keeps the files SHALL refuse with 409 `conflict` when a record of the analysis waits in memory after the flush, also with the export `none`, and when a history that it must write is not complete in its folder, for each reason. Each file of it gets an `fsync`. A bundle, and each export in the data folder, also get the full flush of their folders. The message SHALL have the reason, and SHALL say that the person can delete the files too. The delete SHALL look for the folder one time, before the export, and the disposal SHALL use that answer. A folder that goes away between the look and its removal SHALL fail the disposal.

The delete flow SHALL ask the user which mode to use, defaulting to keeping the files, and SHALL run the disposal BEFORE deleting the row: the filesystem operation is the one that realistically fails, and attempting it first means such a failure leaves both the row and the tree untouched. A failed disposal SHALL abort the deletion and say so. A delete that keeps the files SHALL refuse before it changes anything when it must write a history and the signing key file is damaged or cannot be read (`prov-signing`), because the row holds the only copy of the signed history. When the purge fails, the delete SHALL remove the history that it wrote to the data folder, because the analysis still has it. An analysis with no entry in the log has no history to write in two cases: it has a workspace folder and the request names the export `none`, or it has no workspace folder and no stored document. The refusal SHALL give the message of the damaged key, and SHALL say that the person can delete the analysis anyway if they delete its files too. Deletion SHALL be gated on the same workspace-quiescence predicate as rename.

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

#### Scenario: A folder that cannot be reached refuses the delete

- **GIVEN** an analysis whose home folder gives an error, answers only after 3 seconds, or is on a drive that is not connected
- **WHEN** a client deletes the analysis
- **THEN** the server refuses with 409 `conflict` and the message above, and nothing is deleted
- **AND** a delete after the folder answers again continues as usual

#### Scenario: A lost drive takes two steps

- **GIVEN** an analysis on a drive that is lost
- **WHEN** a client deletes the analysis, and then deletes it again with `folder=lost`
- **THEN** the first delete is refused and changes nothing
- **AND** the second delete writes the signed history to the data folder, and deletes the row and the conversations

#### Scenario: A drive that comes back between the two steps

- **GIVEN** a refused delete of an analysis on a drive that is not connected
- **WHEN** the drive connects, and a client then sends the delete with `folder=lost`
- **THEN** the server refuses with 409 `conflict`, and nothing is deleted

#### Scenario: A folder that is gone lets the delete continue

- **GIVEN** an analysis whose home folder the disk does not show
- **WHEN** a client deletes the analysis
- **THEN** the disposal reports `absent` and the row is deleted
- **AND** with the files kept, the signed history of the analysis is in the data folder first

#### Scenario: A damaged signing key refuses a delete that exports

- **GIVEN** an analysis with a workspace folder on disk, and a damaged or unreadable `prov_key.json`
- **WHEN** a client deletes it with the files kept and with a PROV-JSON or a PROV-N export
- **THEN** the server refuses with 409 `conflict`, with the path of the key file and the remedy
- **AND** the row, the stored conversations, and the workspace folder stay

#### Scenario: An export that cannot be signed refuses the delete

- **GIVEN** an analysis with a workspace folder on disk, and no key file
- **WHEN** a client deletes it with the files kept and with a PROV-JSON export, and the disk does not take the new key
- **THEN** the server refuses with 409 `conflict`, and the log of the server has the reason
- **AND** the row, the stored conversations, and the workspace folder stay

#### Scenario: A record that is only in memory refuses the delete

- **GIVEN** an analysis with a workspace folder on disk, and a record that the flush could not sign
- **WHEN** a client deletes it with the files kept and with an export, and the key signs again after that flush
- **THEN** the server refuses with 409 `conflict` and writes no export
- **AND** the row, the stored conversations, and the workspace folder stay

#### Scenario: A stored document that does not read refuses the delete

- **GIVEN** an analysis with a workspace folder on disk, and a stored document that is damaged
- **WHEN** a client deletes it with the files kept and with a PROV-N export, also after a new event of the analysis
- **THEN** the server refuses with 409 `conflict`, and the row, its stored text, and the workspace folder stay
- **AND** the same delete with a PROV-JSON export completes, and the export has the exact stored text

#### Scenario: A delete with no export ignores the key

- **WHEN** the same analysis has no entry in the log, and it is deleted with its files, or a client of the API deletes it with no export
- **THEN** the delete continues
