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

With no `folder`, the folder MUST be the home folder of the named project, else the folder of the newest analysis of that project. The server MUST answer 400 `validation_error` with an error on `folder` when the request names no project, when the project has no such folder, and when the folder is not on the disk. Such a refusal MUST write no row, no marker, and no folder.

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

#### Scenario: No folder is known

- **WHEN** a client creates an analysis with no folder in an empty project with no home folder, or with no project
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and makes no analysis

#### Scenario: The folder is not on the disk

- **GIVEN** a project whose home folder is gone
- **WHEN** a client creates an analysis with only the project
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and makes no folder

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
