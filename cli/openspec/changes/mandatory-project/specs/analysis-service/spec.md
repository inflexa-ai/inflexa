## ADDED Requirements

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

## REMOVED Requirements

### Requirement: Add inputs to an analysis

**Reason**: The data that a person names belongs to the project (`project-sources`).

**Migration**: SQLite migration 14 moves each input into an item of the Local files source of the project of its analysis.

### Requirement: Rename moves the analysis workspace

**Reason**: The output location of an analysis is fixed at its creation (the harness spec `analysis-output-location`), and a sibling sandbox can mount the folder. Requirement "A rename keeps the analysis workspace" replaces it.

**Migration**: None. An existing workspace stays at its slug.

### Requirement: Create an analysis

**Reason**: Requirement "Create an analysis in a project" replaces it.

**Migration**: See the design of the change `mandatory-project`.
