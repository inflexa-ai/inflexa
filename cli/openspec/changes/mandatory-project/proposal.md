# Proposal

## Why

The harness makes the project a runtime boundary (`harness/openspec/changes/archive/2026-12-16-project-runtime-boundary`):
`Scope` of an analysis requires `projectId`, the embedder realizes `ResolveProjectView`, stages each
source once, and triggers the profile of a source. The CLI has no such project. `analyses.project_id`
can be null (`cli/src/db/primary_migrations.ts:40`), a project delete sets it to null
(`cli/src/db/primary_mutation.ts:157-172`), and the data that a person names belongs to one analysis
(`analysis_inputs`, staged into `data/inputs/` of that analysis). The CLI, the TUI, and Flamme must
use the model of the harness, in the same release.

## What Changes

- **BREAKING** Each analysis belongs to exactly one project. A new analysis with no named project
  joins the project of its folder, and the CLI makes that project when the folder has none. A project
  gains an optional home folder.
- **BREAKING** `inflexa analysis set-project` and `PATCH {A}` no longer clear the project, and they
  refuse a change while the analysis has active or paused work. A project delete refuses while the
  project holds an analysis. A rename changes only the name and keeps the workspace folder.
- **BREAKING** The data that a person names belongs to the project, not to one analysis. Each project
  has one Local files source (a decision of the user): each folder or file that a person or the agent
  adds, in any analysis of the project, is an item of that source, with an entry in its staged tree
  that never changes. One source gives one mount and one profile. Two projects never share a source.
  The CLI mounts no folder by default: not the folder of the analysis, not the home folder. It refuses
  an item that exposes the machine, the data of the CLI, or an analysis output. The per-analysis input list, its staging into `data/inputs/`, the
  analysis profile drives, and `inflexa profile` are removed. The existing `data/inputs/` trees move
  out of each workspace root, and no byte is deleted.
- The CLI stages each source once, under the sources dir of its channel, as hard links to the files
  of the person: it copies no file that it can link (a decision of the user). A file on another file
  system, or one that cannot be linked, is copied from its open descriptor. The person sees a warning
  before the add of an item on another device; a file that a pass copies for a reason that the add
  cannot see shows the warning after that pass. A check of the change time of the source before and after the hash refuses a file
  that changed during its stage. An edit in place of a linked file changes what an analysis reads
  until the next pass, the same as the inputs before. Each staged file has its record in
  `cortex_source_files`, and a pass reads the records in pages.
- The CLI works on native Windows and on WSL: a stored path has a POSIX form or a win32 form, the
  source rules, migration 14, and the relocate read each form, an agent path on win32 is relative
  only, a pass proves each opened file from its handle, and the opener of win32 calls `ShellExecuteW`
  with no shell.
- The CLI triggers the profile of a source after each change of its staged files, keeps a pending
  trigger across a stop, and removes the profile when it deletes a source. The harness absorbs again
  only the files that changed.
- The CLI realizes the ports and obligations of the harness: `projectId` in each `Scope`,
  `ResolveProjectView`, the source scope, `runs.answerAsk` with the session of the person,
  `ReadAccess` for each preview, the marker `fromAnalysis`, and the translation of project and sibling
  reads into PROV.
- The TUI and Flamme show the project of each analysis, the Local files of the project with the
  state of each item, and the outputs of other analyses apart. They offer no "no project" choice. The
  TUI hides the data profile, the same as the graphical clients (a decision of the user).
- **BREAKING** The SQLite migration makes the folder projects, moves each analysis without a project
  into the project of its folder, moves the inputs into items of the Local files source of each
  project, and makes `analyses.project_id`
  required through triggers, not through a table rebuild. A migration can run a code step.

## Capabilities

### New Capabilities

- `project-sources`: the Local files source of a project: what a person can add, the entry of an
  item, the add and the remove, the root of a source, the staging, the record of each staged file, the profile trigger, the sweep,
  the size alert, the routes, the commands, and the agent tool.
- `project-view`: how the CLI realizes the project boundary of the harness: the `Scope`, the view, the
  source scope, the stable project of an analysis with work, the entry into a run, the previews, the
  marker of another analysis, and PROV.

### Modified Capabilities

- `projects`: a project is mandatory, the project of a folder, no clear, the busy refusal, the
  refusal of a join on another file system, and the delete refusal.
- `analysis-service`: the creation of an analysis joins a project, and its paths become items.
- `sqlite-migrations`: a migration can run a code step in its transaction.
- `data-model-storage`, `data-model-db-access`: the tables `sources` and `source_items` replace
  `analysis_inputs`.
- `analysis-input-management`, `input-staging`: removed, replaced by `project-sources`. The change
  sets `retire_capabilities`, because each requirement of the two goes.
- `data-profile-launch`: the profile drives move from the analysis to the source.
- `local-server`: the input routes and the coordination move to the sources.
- `tui-harness-chat`: the chat-context ask runs the pass of the Local files of the project, and the
  manual re-profile becomes a refresh of the Local files, with no profile state.
- `analysis-lock`, `file-picker`, `path-resolution`, `launch-dir-listing`, `workspace-context`,
  `sidebar-live`: each requirement that names the inputs of an analysis moves to the sources of its
  project.
- `cli-core`, `dev-commands`, `analysis-run-launch`, `geo-input-download`, `usage-breakdown`: the
  commands name the Local files of the project in place of the inputs, and the usage of a source
  profile has its own scope.
- `activity-panel`, `tui-layout`, `sidebar-live`: the TUI shows no data profile: no DATA PROFILE
  section, no profile subject of the activity panel, and no profile dialog or key.
- `harness-runtime`, `write-boundary`, `move-backstop`, `data-model-types`, `event-bus`: the
  realizations of the harness, the write rules, `inflexa relocate`, the types, and the bus move from
  the inputs of an analysis to the sources of its project.
- `prov-harness-bridge`, `prov-run-events`, `prov-lineage`, `prov-verify`: PROV records the project
  files and the sibling reads, and the input events of the bus go.
- `artifact-open`, `auth-commands`, `unit-test-coverage`: no opener takes a shell (Windows calls
  `ShellExecuteW`, WSL runs `explorer.exe`), a preview opens only a document of the list and reveals
  each other item, and a reveal opens a folder that no agent can replace.

## Impact

- Code: `src/db/*`, `src/lib/env.ts`, `src/modules/analysis/*`, `src/modules/anchor/*`,
  `src/modules/staging/`, `src/modules/project/`, `src/modules/embedding/setup.ts`,
  `src/modules/harness/{runtime,turn,run_deps,inputs_tool,launch_dir_tool,prov_bridge,profile_trigger,usage_recorder}.ts`,
  `src/modules/harness/dev/run.ts`, `src/server/{busy_gate,profile_queue,sandbox_gate}.ts`,
  `src/server/routes/{analyses,projects,runs,artifacts,report_pages,conversation,usage}.ts`,
  `src/lib/open_external.ts`, `src/lib/paths.ts`, `src/modules/harness/artifact_open.ts`, `src/server/routes/machine.ts`,
  `src/client/*`, `src/tui/*`, and the commands of `src/cli/index.ts`.
- API: `projectId` is a required string on each analysis view; new routes under
  `/api/v1/projects/:projectId/sources`, with the items of a source; the routes under `{A}/inputs`
  go. Flamme consumes the same
  routes.
- Harness: the CLI consumes the change `project-runtime-boundary` (contracts H1 to H8, P1), and lands
  in one pull request with the harness part of that change. The harness stays unchanged by the Local
  files model: a source is a set of files at one root, and the harness states the limit of a linked
  file in `project-staging`, "A linked file can change between two passes". The pass needs batch accessors of H6 (a
  page read, a clear, and a write for one page of paths), and a read of the source ids of the ledger
  and of the records for the start sweep.
- Out of scope: the harness boundary itself, the cloud host, and the delete of the old
  `data/inputs/` trees.
