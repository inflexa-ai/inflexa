# analysis-service Specification

## Purpose
The analysis lifecycle — create (writable anchor + unique slug + inputs), rename (moves the workspace), add inputs, list, and resolve by id-or-name (with collision surfacing) — composed over the anchor, path-resolution, and DB layers as library-pure functions.

## Requirements

### Requirement: List analyses for a directory's anchor

The system SHALL provide `listAnalysesForAnchorAt(dir)` returning `ResultAsync<Analysis[], DbError>` that finds the nearest marker at or above `dir` and lists the analyses anchored there, returning an empty list when no marker is found.

#### Scenario: Lists analyses anchored at the directory

- **WHEN** `listAnalysesForAnchorAt(dir)` is called where `dir` (or an ancestor) has a marker
- **THEN** it returns the analyses homed at that anchor

#### Scenario: No marker yields an empty list

- **WHEN** no marker exists at or above `dir`
- **THEN** it returns an empty array

### Requirement: List recent analyses

The system SHALL provide `listRecentAnalyses(opts?)` returning `Result<Analysis[], DbError>` that returns analyses for `opts.projectId` when given, otherwise all analyses ordered most-recent-first.

#### Scenario: All recent analyses

- **WHEN** `listRecentAnalyses()` is called with no project
- **THEN** it returns analyses ordered by `createdAt` descending

#### Scenario: Scoped to a project

- **WHEN** `listRecentAnalyses({ projectId })` is called
- **THEN** it returns the analyses for that project

### Requirement: Resolve an analysis by id or name

The system SHALL provide `findAnalysis(ref: IdOrName)` returning `Result<Analysis | null, DbError>` (the single best match: exact id first, else most-recent name/slug), and `matchAnalysis(ref: IdOrName)` returning `Result<AnalysisMatch | null, DbError>` that reshapes the candidate set into `{ analysis, others }` so a caller can surface a name/slug collision. Both resolve through the single id-priority query `findAnalysesByRef`; neither does a read-by-id-then-by-name round trip.

#### Scenario: Find returns the best single match

- **WHEN** `findAnalysis(ref)` matches an id, or a unique name/slug
- **THEN** it returns that analysis, else `null`

#### Scenario: Match surfaces a collision

- **WHEN** `matchAnalysis(ref)` resolves a name that several analyses share (none by id)
- **THEN** it returns `{ analysis, others }` with `others` non-empty so the caller can report the ambiguity

### Requirement: Library purity

The analysis service SHALL NOT print, call `process.exit`, or render any TUI; it returns `Result`s for the CLI/presentation layer to present. There is no archive operation (the data model carries no `archivedAt`).

#### Scenario: No user-facing output

- **WHEN** any analysis-service function is called
- **THEN** it produces no console output and returns a `Result`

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

### Requirement: A rename keeps the analysis workspace

A rename of an analysis SHALL change only its `name`, in one targeted `UPDATE`. Its slug and its workspace folder `.inflexa/analyses/<slug>/` SHALL stay, because the output location of an analysis is fixed at its creation (the harness spec `analysis-output-location`), and a sibling sandbox can mount the folder. A rename SHALL move no folder and SHALL wait for no work.

#### Scenario: A rename keeps the folder

- **GIVEN** an analysis with slug `batch-42` and a workspace with run artifacts
- **WHEN** the analysis is renamed to "Batch 43"
- **THEN** its name is "Batch 43", its slug is `batch-42`, and the artifacts stay at `.inflexa/analyses/batch-42/`

#### Scenario: A rename during a turn

- **GIVEN** an analysis with a running chat turn
- **WHEN** a client sends the rename
- **THEN** the server renames the analysis, and the turn continues in the same folder

### Requirement: Create an analysis in a project

The system SHALL provide `createAnalysis(opts)` returning `Result<Analysis, WorkspaceError>` (the `DbError` union widened by the actionable `workspace_unavailable` variant) in `src/modules/analysis/analysis.ts` that: ensures `opts.cwd` is a tracked anchor; requires the anchor folder to be writable — a non-writable folder SHALL fail creation with an actionable error before any row is inserted; generates a slug from `opts.name` (kebab-case, lowercased) or a generated handle, unique within the anchor, where a slug is also taken when its workspace folder exists on disk with no row; refuses a folder that is a copy of a tracked folder with `workspace_unavailable` and a message that tells the user to give the copy a new identity; selects the project by the rule of `projects`, "The project of a folder"; checks each path of `opts.sourcePaths` against the source rules (`project-sources`) before any row is written; and, in one `IMMEDIATE` transaction, makes a new folder project when the selection needs one, mints and inserts the `Analysis` with `id = randomUUIDv7()` (inline), `anchorId` = the anchor id, `projectId` = the selected project, `name` the validated `Str256`, and `createdAt`/`updatedAt` timestamps, and adds the paths of `opts.sourcePaths` as items of the Local files source of that project, which it makes at the first add (`project-sources`). The anchor and its marker are made before that transaction. It SHALL NOT add an item by default: an omitted or empty `opts.sourcePaths` adds nothing. There SHALL be no output override and no persisted output path — the workspace root is always derived from anchor + slug. The `Analysis` SHALL carry no `goals`, `syncedAnalysisId`, or `archivedAt` field.

#### Scenario: Create with a name yields a kebab slug, an anchor, and a project

- **WHEN** `createAnalysis({ cwd, name: "Batch 42" })` runs in a fresh directory
- **THEN** the analysis slug is `batch-42`
- **AND** the directory has a marker and an anchors row
- **AND** the analysis is in the new project of that directory, and the project has no source

#### Scenario: Duplicate name within an anchor gets a numeric suffix

- **WHEN** a second `createAnalysis({ cwd, name: "Batch 42" })` runs in the same directory
- **THEN** its slug is `batch-42-2`

#### Scenario: A workspace folder on disk takes its slug

- **GIVEN** a folder that holds `.inflexa/analyses/batch-42/` from an analysis of a database that the user deleted
- **WHEN** `createAnalysis({ cwd, name: "Batch 42" })` runs there
- **THEN** its slug is `batch-42-2`, and it does not take the old `data/` and `runs/`

#### Scenario: Symbol-only name yields a generated handle

- **WHEN** `createAnalysis` is given a name that slugifies to empty
- **THEN** the slug is a generated handle (for example `analysis-<short>`)

#### Scenario: Non-writable folder fails creation with an actionable error

- **WHEN** `createAnalysis` runs in a folder the process cannot write to
- **THEN** it returns an err whose message names the folder and suggests choosing a writable one
- **AND** no analysis row, project row, marker, or directory was created

#### Scenario: Paths become items of the Local files of the project

- **WHEN** `createAnalysis({ cwd, name: "QC", sourcePaths: ["counts.csv"] })` runs
- **THEN** the Local files source of the project of the analysis has the item `counts.csv`, and the analysis has no input list of its own

### Requirement: A new analysis needs no name and no folder

`POST /api/v1/analyses` MUST accept a request with no `name` and a request with no `folder`.

With no `name`, the analysis MUST get the first free name of `Untitled analysis`, `Untitled analysis 2`, `Untitled analysis 3`, and so on. A name is taken when an analysis of the project has it, with no regard to case. The read of the names and the insert MUST be one transaction. The slug of such an analysis MUST come from `Untitled analysis` by the slug rule of the folder, and MUST be picked under a lock of the folder. The lock MUST also cover the identity of a new folder. A blank `name` MUST get 400 `validation_error`.

With no `folder`, the folder MUST be the home folder of the named project, else the folder of the newest analysis of that project. For a project with neither, the server MUST make a new folder in `Inflexa` in the home folder of the person, and that folder MUST become the home folder of the project. The server MUST answer 400 `validation_error` with an error on `folder` when the request names no project, when the folder is not on the disk, and when the new folder cannot be made. Such a refusal MUST write no row, no marker, and no folder. A folder that is on the disk and is not writable MUST get the same 400.

#### Scenario: Only a project

- **GIVEN** a project with the home folder `/data/trial`
- **WHEN** a client creates an analysis with only the project
- **THEN** its name is `Untitled analysis`, and its workspace is in `/data/trial/.inflexa/analyses/`

#### Scenario: The first free number

- **GIVEN** a project with the analyses `untitled analysis` and `Untitled analysis 3`
- **WHEN** a client creates an analysis with no name
- **THEN** its name is `Untitled analysis 2`

#### Scenario: Two creations at the same time

- **WHEN** two clients create an analysis with only the same project at the same time
- **THEN** each creation succeeds, with its own name and its own workspace folder

#### Scenario: Two projects that share a folder

- **WHEN** two clients create an analysis in the same folder for different projects at the same time
- **THEN** each creation succeeds, with its own workspace folder

#### Scenario: A project with no home folder

- **GIVEN** a project with no home folder, whose newest analysis is in `/data/b`
- **WHEN** a client creates an analysis with only the project
- **THEN** its workspace is in `/data/b/.inflexa/analyses/`

#### Scenario: The first analysis of a project with no folder

- **GIVEN** an empty project `Melanoma cohort` with no home folder
- **WHEN** a client creates an analysis with only the project
- **THEN** its workspace is in `~/Inflexa/Melanoma cohort/.inflexa/analyses/`, and that folder is the home folder of the project

#### Scenario: Two first analyses at the same time

- **WHEN** two clients create the first analysis of one project with no folder at the same time
- **THEN** each analysis is in the one new folder, and no second folder exists, also when `~/Inflexa` is new and a folder above it is a link

#### Scenario: Another creation gives the project its folder first

- **GIVEN** a creation with only an empty project, which made its new folder and did not write its analysis
- **WHEN** another creation writes an analysis of that project in `/data/b`
- **THEN** the workspace of the first creation is in `/data/b/.inflexa/analyses/`, and its new folder is gone, also when `/data/b` is on another file system

#### Scenario: No folder is known

- **WHEN** a client creates an analysis with no folder and no project
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and makes no analysis

#### Scenario: The new folder cannot be made

- **GIVEN** a file at `~/Inflexa`
- **WHEN** a client creates the first analysis of a project with no folder
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and the file stays

#### Scenario: The folder is not on the disk

- **GIVEN** a project whose home folder is gone
- **WHEN** a client creates an analysis with only the project
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and makes no folder

### Requirement: The folder of a project never takes a folder of the person

The server MUST NOT use a path in `~/Inflexa` that exists, also when it is an empty folder, a file, or a link. It MUST make the folder in one step that fails when the path exists. When the path exists, the server MUST try the name with ` 2`, ` 3`, and so on, up to 100. When each of them exists, the new folder cannot be made.

#### Scenario: A folder of that name exists

- **GIVEN** a folder `~/Inflexa/Melanoma cohort` with files of the person
- **WHEN** a client creates the first analysis of a new project `Melanoma cohort`
- **THEN** its workspace is in `~/Inflexa/Melanoma cohort 2`, and the first folder does not change

### Requirement: The name of a project gives the name of its folder

The folder name MUST come from the project name by one rule on each system:

- Control characters, bidi format characters, and byte order marks go.
- Each of `/ \ : * ? " < > |` becomes `-`.
- Dots and spaces at the two ends go, in any order.
- The name has at most 200 bytes of UTF-8, also with a prefix, and no character is cut.
- An empty result gives `Project`.
- A name that Windows reserves, also with an extension, gets `Project ` before it.

#### Scenario: A name that is no folder name

- **WHEN** the project is `IL6/IL8: a "pilot"`, `..`, `CON`, or `con.txt`
- **THEN** the folder is `IL6-IL8- a -pilot-`, `Project`, `Project CON`, or `Project con.txt`

### Requirement: A failed creation leaves no new folder

After a failed creation, the server MUST remove what it made: the anchor, the marker, and the folder. It MUST keep a folder that holds something else, and the anchor and the marker when an analysis uses them. When the project gets a folder from another creation and loses it before the server reads it, the server MUST answer 409 `conflict`.

#### Scenario: A failed creation

- **WHEN** a source rule refuses a path of the request
- **THEN** no folder is in `~/Inflexa`

#### Scenario: A failure after the folder is made

- **WHEN** the package farm of the analysis cannot be made
- **THEN** no folder is in `~/Inflexa`, the project has no home folder, and the next creation makes `~/Inflexa/<project>`

#### Scenario: The folder of the other creation is gone again

- **GIVEN** a creation that lost its new folder to another creation of the project
- **WHEN** the analysis of the other creation is deleted before the server reads the project again
- **THEN** the server answers 409 `conflict`, and no folder is in `~/Inflexa`

#### Scenario: The new folder holds something else

- **WHEN** a person puts a file in the new folder, and the creation then fails
- **THEN** the folder and the file stay

#### Scenario: The marker of the new folder is of another folder

- **WHEN** the new folder gets the marker of another folder, and the creation then fails
- **THEN** that marker and the anchor of the other folder stay

### Requirement: An analysis with no name takes the name of its goal one time

At the end of each chat turn, the server MUST name an analysis that still has the name that the server gave it. This includes a wake turn and a turn that a restart continues. If the analysis has an active goal, the server MUST rename the analysis to the name of that goal (the harness spec `memory-module`). The rename MUST be one conditional `UPDATE`, and MUST occur one time. After a rename by a person, the server MUST NOT change the name. The slug and the workspace folder MUST stay. A failure MUST go to the log, and MUST NOT change the end of the turn.

#### Scenario: The goal gives the name

- **GIVEN** an analysis that the server named `Untitled analysis`
- **WHEN** a chat turn ends and the analysis has the goal "IL16 in responders"
- **THEN** its name is "IL16 in responders", and its slug is the same as before

#### Scenario: The next goal changes nothing

- **GIVEN** an analysis that took the name of its goal
- **WHEN** the goal changes and a chat turn ends
- **THEN** the name stays

#### Scenario: A person renamed the analysis

- **GIVEN** an analysis that a person renamed, also to `Untitled analysis`
- **WHEN** a chat turn ends and the analysis has a goal
- **THEN** the name of the person stays

#### Scenario: A turn that no request started

- **GIVEN** an analysis that the server named
- **WHEN** a wake turn, or a turn that a restart of the server continues, ends and the analysis has a goal
- **THEN** the analysis has the name of the goal

#### Scenario: No goal yet

- **WHEN** a chat turn ends and the analysis has no active goal
- **THEN** the name stays, and the end of a later turn can still rename the analysis

### Requirement: A delete of an analysis asks the provenance log first
A delete of an analysis SHALL ask the provenance log if it takes the erase (`prov-log`), before the first step that changes something, in each mode and with each export. When the log takes no erase now, the delete SHALL refuse with 409 `conflict`. The message SHALL say that the analysis was NOT deleted, and it SHALL have the reason, for a damaged key the message of `prov-signing`. An analysis with no entry in the log SHALL keep the rule of "Deleting an analysis retires its workspace".

The delete of the row and its erase SHALL be the last step. When that step fails, the answer SHALL be 500 with the reason. When the delete is committed and not on the disk, the answer SHALL be 500 too. It SHALL say that the analysis is deleted and that a loss of power can bring it back. The two answers SHALL name the folder of the archived files, which has the export of that delete in it when one was made, and the file of the export of a lost folder, because no later request knows them. After a delete that is committed, the package farm and the lock of the analysis SHALL go as after a success. The cleanup of the old text SHALL start after the answer (`prov-log`), because the server gives no other answer during it. A last step that failed SHALL plan that cleanup too.

#### Scenario: A damaged key and a delete with the files
- **GIVEN** an analysis with an entry in the log, and a damaged key file
- **WHEN** a person deletes the analysis with its files
- **THEN** the answer is 409 `conflict`, and the folder, the conversations, the log, and the row are unchanged

#### Scenario: The cleanup comes after the answer
- **WHEN** a delete of an analysis is a success
- **THEN** the person has the answer before the cleanup of the old text starts

#### Scenario: A delete that is not on the disk
- **WHEN** the commit of a delete is good, and its flush to the disk fails
- **THEN** the answer is 500 with the two facts and the path of the archived files, and the package farm of the analysis is gone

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
