## ADDED Requirements

### Requirement: The server keeps the coordination of the sources that one process needs

The server MUST keep these items, because the harness does not enforce them and a client breaks without them:

- The passes of each source run one at a time, in a queue for each source. An arrival queues and does not drop.
- A pending profile of a source arms its trigger in the server (`project-sources`, "A pending profile survives a stop").
- The oldest pending package add starts the flush after 10 s, also with no client.

A source with a pending profile MUST arm a 500 ms timer. When the timer fires before the runtime is ready, it MUST arm again, thus the trigger runs at the first fire after the ready edge. When the sandbox gate refuses, the timer MUST arm again after 30 s, because no event tells the server that a download ended. The source view MUST give `workPending: true` while the server holds work of the source that the ledger of the harness does not show yet: a timer that waits, or a pass that is queued or runs. While a pass runs, the source view MUST give `state: "staging"` with `{ done, total }`, where `total` is the file count of the last pass or `null` (`project-sources`), and the TUI MUST show it on the line of the source.

The server MUST NOT keep a write queue for each thread, because the harness locks each write of a thread. It MUST NOT write a run outcome into the transcript, because no harness code writes that record.

#### Scenario: Two refreshes queue

- **GIVEN** a pass of source `s1` that runs
- **WHEN** a client asks for a refresh of `s1`
- **THEN** a second pass runs after the first, against the files on disk then

#### Scenario: A trigger waits for the sandbox

- **GIVEN** a source with files, and no sandbox image on the machine
- **WHEN** a pass of the source changes a file
- **THEN** no profile starts, the source view gives `workPending: true`, and the trigger asks the gate again after 30 s

### Requirement: Each profile trigger of a source asks the sandbox gate first

Before each trigger of the profile of a source, the server MUST ask why a sandbox of that source cannot start now. The drives are the chat open (`GET {A}/chat-context`, for the source of the project of the analysis), the refresh of a source (`POST /api/v1/projects/:projectId/sources/:sourceId/refresh`), and the timer that a pass arms after a change (`local-server`, "The server keeps the coordination of the sources that one process needs"). The gate MUST give one line for a person with the command that repairs the machine, or nothing:

- A catalog transfer in its `unpacking` phase MUST refuse, and name `inflexa sandbox status`. That phase merges into the store root.
- A live image transfer over an absent image MUST refuse, and name `inflexa sandbox status`. A live catalog transfer over an absent or incomplete store MUST refuse in the same way. Each other live transfer MUST NOT refuse.

A sandbox that starts in the download phase can run during the merge of the catalog. Thus the merge MUST change no entry that a running sandbox reads. The merge MUST only add `store/` directories, and it MUST keep each `store/` directory that exists. The directory name is the hash of the content. An update replaces only the catalog farm and the publisher records, and only a compose reads them. A sandbox reads its own farm, whose links name only `store/` directories.
- A container engine that does not answer MUST refuse with the message of the engine.
- An image that the engine cannot find MUST refuse, and name `inflexa sandbox pull`, or the build of a custom image.
- An absent or incomplete store MUST refuse, and name `inflexa store download`. A declined or canceled catalog transfer gives the reason.
- A recorded failure of the composition of the farm of the source (`source-{sourceId}`) MUST refuse with its reason. The gate of the chat open and of the refresh clears the record when it reads the machine, thus the next drive composes again. The gate of the timer of a pass MUST NOT clear the record, because no person sees its refusal. Thus that trigger waits until a drive of a person names the failure.

The gate MUST NOT count the staged files of the source. A source with no staged file completes its profile as empty (harness H2).

The engine and the filesystem decide usability, and a transfer row gives only the reason of a refusal. A refused refresh MUST give 409 `conflict` with the line. A refused chat open MUST give the outcome `failed` with the line for that source, and trigger no profile of it. A refused trigger MUST keep the pending mark of the source, and the timer of a pass MUST wait, per the coordination requirement. The gate guards the trigger only: a pass needs no sandbox (`project-sources`).

The read of the sandbox readiness (`GET {A}/sandbox-readiness`) MUST give a recorded failure of the composition of the farm of the analysis in `farm.failure`. That read MUST NOT clear the record.

#### Scenario: A refresh with no sandbox image

- **GIVEN** a source with files, and no sandbox image in the engine
- **WHEN** a client sends `POST /api/v1/projects/p1/sources/s1/refresh`
- **THEN** the server answers 409 `conflict` with the line that names `inflexa sandbox pull`, and no profile starts

#### Scenario: A chat open during a transfer

- **GIVEN** a live catalog transfer in its `unpacking` phase
- **WHEN** a client sends `GET {A}/chat-context` for an analysis whose project has a source with a pending profile
- **THEN** the profile outcome of that source is `failed` with the transfer line, and no profile starts

#### Scenario: A catalog update over a complete store

- **GIVEN** a live catalog transfer in its `download` phase, a sandbox image in the engine, and a complete store
- **WHEN** a client sends `POST /api/v1/projects/p1/sources/s1/refresh`
- **THEN** the gate does not refuse, and the profile of the source starts

#### Scenario: The gate clears the record that it read

- **GIVEN** a recorded failure of the composition of the farm of source `s1`
- **WHEN** a refresh of `s1` asks the gate, and the gate refuses with the failure
- **THEN** the record is cleared, and the next refresh of `s1` composes the farm again

#### Scenario: The timer of a pass leaves the record for a person

- **GIVEN** a recorded failure of the composition of the farm of source `s1`
- **WHEN** the timer of a pass of `s1` asks the gate two times, and then a client refreshes `s1`
- **THEN** each check of the timer refuses with the failure, and the refresh answers 409 `conflict` with the line that names the failure

### Requirement: A delete of an analysis waits for no live work of its project

A delete of an analysis retires its workspace folder, and a sandbox of each analysis of its project can mount that folder as a sibling (`project-view`). The server MUST take the lock of the project (`project-view`, "The project of an analysis is stable while it has work") for the delete, and MUST refuse the delete with 409 `busy` while any analysis of the project has work that can hold that folder, and `details.reasons` MUST name the work:

- `chat_turn`: a chat turn of an analysis of the project runs, or waits in a pause
- `run`: an active run of an analysis of the project has a live workflow
- `run_state_unreadable`: a ledger read failed

An unreadable state MUST read as busy. With no runtime, only a turn can hold the folder. A profile of a source mounts no analysis folder, thus it MUST NOT block the delete.

A rename changes only the name of the analysis and moves no folder (`analysis-service`, "A rename keeps the analysis workspace"). Thus the server MUST NOT refuse a rename for live work.

One query MUST count the live durable work, for one analysis, for the analyses of one project, or for each analysis. The busy gate and the activity of a stop MUST both read it. A workflow is live when its status is `PENDING`, `ENQUEUED`, or `DELAYED`. A run counts when its ledger status is `running`, and a live workflow stands behind it. That workflow is the run, or one of its `<runId>-N` children. A crashed host leaves a `running` row for ever, thus the status of the workflow is the record of liveness. A run with a paused step has a live workflow, thus it counts.

#### Scenario: A delete during a run of a sibling

- **GIVEN** analyses `a1` and `a2` of project `p1`, and a run of `a2` whose workflow is live
- **WHEN** a client deletes `a1`
- **THEN** the server answers 409 `busy` with the reason `run`, and `a1` stays

#### Scenario: A rename during a run

- **GIVEN** an analysis with a run whose workflow is live
- **WHEN** a client renames the analysis
- **THEN** the server renames it, and the workspace folder stays

#### Scenario: A stale run row does not block

- **GIVEN** an analysis with a `running` run row whose workflow is terminal
- **WHEN** a client deletes an analysis of the same project
- **THEN** the server does not give the reason `run`

#### Scenario: A paused run blocks

- **GIVEN** an analysis with a run whose step waits in `paused`
- **WHEN** a client deletes an analysis of the same project
- **THEN** the server answers 409 `busy` with the reason `run`

#### Scenario: A running source profile does not block

- **GIVEN** an idle analysis `a1` of project `p1`, and a source of `p1` whose profile runs
- **WHEN** a client deletes `a1`
- **THEN** the server deletes `a1`

### Requirement: The server raises the activity time of an analysis

The server MUST raise the activity time of an analysis at each activity. These are the activities and their times:

- A write that changes the analysis row: the insert, the rename, and the set of its project. The time is the time of the write.
- A chat turn of the analysis. The time is the open of the turn and the end of the turn.
- An answer of an ask that the gateway applied. The time is the time of the answer.
- A run start and a run end. A subscriber of `prov.run_started` takes the start time of the event. A subscriber of `prov.run_completed` takes the completion time of the event.

A raise MUST keep the later of the stored time and the new time, thus a raise never lowers the time. A run event fires again after a recovery with the same time from the durable clock, thus it changes nothing. A raise MUST NOT change `updated_at`. A raise for an id with no row MUST change nothing, and it is not an error. A raise that fails MUST go to the log, and it MUST NOT fail the action that caused it.

#### Scenario: A rename moves an analysis to the top

- **GIVEN** analyses `a1` and `a2`, where `a2` has the newer activity
- **WHEN** a client renames `a1`
- **THEN** `GET /api/v1/analyses?sort=activity` gives `a1` first

#### Scenario: A recovered run does not move the time

- **GIVEN** an analysis whose activity time is the completion time of its run
- **WHEN** the runtime recovers and fires `prov.run_completed` of that run again
- **THEN** the activity time does not change

#### Scenario: An old event time does not lower the time

- **GIVEN** an analysis whose activity time is later than the start time of a run event
- **WHEN** the subscriber gets that `prov.run_started`
- **THEN** the activity time does not change

### Requirement: A page opens a known folder of the server machine

`POST /api/v1/open-directory` MUST reveal a known folder of the server machine in the file manager of the OS user, with the reveal of `artifact-open`, which runs nothing. It MUST NOT open a folder with the opener of the OS, because the opener of macOS launches a package folder (a bundle), and a person can name a package folder as a source. A browser page cannot reveal a folder. The server listens on the loopback address only, thus the desktop of the server is the desktop of the page. The endpoint reveals directories only, and it MUST refuse a file. The server MUST apply this rule to the resolved path of every target before the reveal: a resolved path that names nothing on disk MUST give 404 `not_found`, and one that names a file MUST give 409 `conflict`.

The body MUST name the folder by a target, never by a path or a URL that the server opens outside a jail:

- `{ "target": "data_dir" }`: the data folder, the `dataDir` of the settings
- `{ "target": "output_dir", "analysisId": "<id>" }`: the output folder of the analysis that has the id
- `{ "target": "workspace", "analysisId": "<id>", "path": "<relative path>" }`: the folder at `path` inside the workspace of the analysis
- `{ "target": "logs_dir" }`: the log folder of the server
- `{ "target": "reference_store" }`: the folder of the reference datasets
- `{ "target": "package_store" }`: the folder of the packages
- `{ "target": "item", "projectId": "<id>", "itemId": "<id>" }`: the stored path of a folder item of the Local files source of the project, or the parent folder of a file item. An item that the source rules refuse MUST give 409 `conflict`, and an item that is not an item of the source of the project MUST give 404 `not_found`.

The server MUST NOT open a path or a URL that the body names outside these jails. A `workspace` path names a location only inside the workspace of the analysis the page already views. Thus a page cannot make the server open a folder that the viewed analysis does not already name in its workspace.

The server MUST resolve a `workspace` path with the same rule as the `workspace-file` kind of `POST {A}/artifacts/resolve`: the path MUST be relative, with no `..` segment, and the server tests the real path of the target, with each symbolic link resolved, against the real path of the workspace root. A path of `.` names the workspace root itself. A path whose form is not a valid relative path MUST give 400 `validation_error`. A path that resolves outside the workspace, also through a symbolic link, MUST give 404 `not_found`, and the server MUST open nothing. A path that resolves inside the workspace but names nothing on disk MUST give 404 `not_found`. A path that names a file MUST give 409 `conflict`, because the endpoint opens directories only. A `workspace` target whose workspace root cannot be resolved, for example an anchor folder that is gone, MUST give 409 `conflict` with the reason. On Linux, the reveal of a `workspace` or `output_dir` folder opens its pinned folder (`artifact-open`): the step folder at or above it, else the workspace root, thus a folder that an agent swaps for a link after the check cannot move the reveal. On Windows and WSL, the server opens no Explorer view of any target (`artifact-open`), because Explorer fetches the icon that an agent file names, and it answers `{ "opened": false }`, thus the page shows the path.

The server MUST refuse a body that names no known target with 400 `validation_error`, and open nothing. An `output_dir` or `workspace` body with no `analysisId` is such a body. A body that is not JSON gives the `invalid_json` answer of the server's error table. The server MUST match the `analysisId` exactly, the same way for every target that carries one: a name or a slug of an analysis is not the id. When no analysis has the `analysisId`, the server MUST answer 404 `not_found` and open nothing.

The server MUST resolve the output folder as `POST {A}/output-dir` does. It gives an existing folder as it is. It makes an absent folder, which needs a writable anchor folder. A failure MUST give the answer of `POST {A}/output-dir`, and the server MUST open nothing:

- The anchor folder of the analysis cannot be found, or it is not writable for a make: 409 `conflict` with the reason.
- Each other failure, for example a failed make of the folder: 500 `internal_error`.

The server MUST resolve `logs_dir` as it is, because the log of the server is in it while the server runs. An absent `logs_dir` MUST give 404 `not_found`, and a file at that path MUST give 409 `conflict`. The server MUST resolve `reference_store` and `package_store` as an existing folder as it is, and MUST make an absent folder before the open. A file where a store folder belongs MUST give 409 `conflict`. A failed make MUST give 500 `internal_error`. In each case the server MUST open nothing.

Each 409 `conflict` answer MUST carry a reason that names the case.

The answer MUST be 200 `{ "opened": boolean }`. `opened` is true when the server started the reveal of the OS. It is false when the server cannot start it, for example on a machine with no opener program. A failed open MUST NOT give an error status.

#### Scenario: A page opens the data folder

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "data_dir" }`
- **THEN** the server reveals the data folder in the file manager, and answers `{ "opened": true }`

#### Scenario: A page opens an output folder that does not exist yet

- **GIVEN** analysis `a1` in a writable folder, with no output folder
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "output_dir", "analysisId": "a1" }`
- **THEN** the server makes the output folder of `a1`, reveals it, and answers `{ "opened": true }`

#### Scenario: An output folder with no analysis id

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "output_dir" }`
- **THEN** the server answers 400 `validation_error`, and it opens nothing

#### Scenario: A path in place of a target

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "/etc" }`
- **THEN** the server answers 400 `validation_error`, and it opens nothing

#### Scenario: An unknown analysis

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "output_dir", "analysisId": "nope" }`, and no analysis has the id `nope`
- **THEN** the server answers 404 `not_found`, and it opens nothing

#### Scenario: An analysis whose folder is gone

- **GIVEN** analysis `a1` whose anchor folder was deleted
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "output_dir", "analysisId": "a1" }`
- **THEN** the server answers 409 `conflict` with the reason, and it opens nothing

#### Scenario: A machine with no opener

- **GIVEN** a server machine with no opener program
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "data_dir" }`
- **THEN** the server answers 200 with `{ "opened": false }`

#### Scenario: A page opens the folder of a run

- **GIVEN** analysis `a1` whose workspace holds the folder `runs/r1`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1" }`
- **THEN** the server reveals the folder `runs/r1` of the workspace of `a1` in the file manager, and answers `{ "opened": true }`

#### Scenario: A package folder of an agent is revealed, never launched

- **GIVEN** a macOS server, and analysis `a1` whose step wrote the folder `runs/r1/s1/output/x.app` with an executable in it
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1/s1/output/x.app" }`
- **THEN** the server runs `open -R` on the folder, and no program of `x.app` starts

#### Scenario: A workspace path with a `..` segment

- **GIVEN** analysis `a1` with a workspace root at `/home/u/ws`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "../elsewhere" }`
- **THEN** the server answers 400 `validation_error`, and it opens nothing

#### Scenario: A page opens the folder of an item

- **GIVEN** the folder item `i1` at `/data/trial` of the Local files source of project `p1`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "item", "projectId": "p1", "itemId": "i1" }`
- **THEN** the server reveals `/data/trial` in the file manager

#### Scenario: A package folder of an item is revealed, never launched

- **GIVEN** a macOS server, and the folder item `i2` at `/Users/me/Downloads/Tool.app` of the Local files source of project `p1`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "item", "projectId": "p1", "itemId": "i2" }`
- **THEN** the server runs `open -R` on the folder, and no program of `Tool.app` starts

#### Scenario: A workspace path that escapes through a symbolic link

- **GIVEN** analysis `a1` whose workspace holds a symbolic link `link` that points to `/etc`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "link" }`
- **THEN** the server answers 404 `not_found`, and it opens nothing

#### Scenario: A workspace path that names nothing on disk

- **GIVEN** analysis `a1` whose workspace holds no folder `runs/r9`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r9" }`
- **THEN** the server answers 404 `not_found`, and it opens nothing

#### Scenario: A workspace path that names a file

- **GIVEN** analysis `a1` whose workspace holds the file `runs/r1/synthesis.json`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1/synthesis.json" }`
- **THEN** the server answers 409 `conflict`, and it opens nothing

#### Scenario: A workspace whose anchor folder is gone

- **GIVEN** analysis `a1` whose anchor folder was deleted
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1" }`
- **THEN** the server answers 409 `conflict` with the reason, and it opens nothing

#### Scenario: A page opens the folder of a step output

- **GIVEN** analysis `a1` whose workspace holds the folder `runs/r1/s1/output`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1/s1/output" }`
- **THEN** the server reveals that folder in the file manager, and answers `{ "opened": true }`

#### Scenario: A page opens the log folder

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "logs_dir" }`
- **THEN** the server reveals the log folder, and answers `{ "opened": true }`

#### Scenario: A log folder that is absent

- **GIVEN** a server whose log folder was removed
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "logs_dir" }`
- **THEN** the server answers 404 `not_found`, and it opens nothing

#### Scenario: A page opens the reference store that does not exist yet

- **GIVEN** a server whose reference-dataset folder was never made
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "reference_store" }`
- **THEN** the server makes the folder, reveals it, and answers `{ "opened": true }`

#### Scenario: A page opens the package store

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "package_store" }`
- **THEN** the server reveals the package-store folder, and answers `{ "opened": true }`

#### Scenario: A file where a store folder belongs

- **GIVEN** a server whose package-store path holds a file, not a folder
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "package_store" }`
- **THEN** the server answers 409 `conflict`, and it opens nothing

### Requirement: The route that gives the project of a folder

`GET /api/v1/projects/of-folder?path=<absolute path>` MUST give the project of the nearest folder at or above the path that holds a marker, the walk of the resolve of the other commands. It MUST answer 400 `validation_error` for a path that is not absolute, 404 `not_found` when no folder at or above the path holds a marker, and 404 `not_found` when that folder has no project. It MUST write nothing: it heals no anchor and makes no project. The commands of the sources use it when they get no `--project`.

#### Scenario: A command in a subfolder of a project folder

- **GIVEN** the folder `/data/trial` with its marker and its project `trial`, and the subfolder `/data/trial/raw` with no marker
- **WHEN** a client sends `GET /api/v1/projects/of-folder?path=/data/trial/raw`
- **THEN** the server answers with the project `trial`

#### Scenario: A folder with no marker

- **WHEN** a client sends `GET /api/v1/projects/of-folder?path=/data/new` for a folder with no marker at or above it
- **THEN** the server answers 404 `not_found`, and makes no project

## MODIFIED Requirements

### Requirement: One local server holds the runtime and the local stores

Each data home MUST have one server process for each build channel. One OS user has one data home, unless a build gets a different data home from `XDG_DATA_HOME`. That process MUST hold the harness runtime, the SQLite database, the provenance recorder, and the package store work. The TUI, each `instance` command, and a later GUI MUST be clients of its HTTP API under `/api/v1`. A client MUST NOT boot the harness runtime, and it MUST NOT open the SQLite database. The one exception is the dev `run --plan`, which boots its own runtime. The runtime lock refuses it while a server runs.

The server MUST give no guarantee that the harness and Cortex do not give together. Thus it adds a coordination item only when the harness does not enforce it and a client breaks without it.

The server MUST read the source paths and the anchor markers off the event loop, so a folder on a hung mount stops only its own request.

#### Scenario: Two clients see one state

- **GIVEN** a TUI that is open on an analysis
- **WHEN** a different terminal runs `inflexa project new p1`
- **THEN** the TUI reads the new project at its next read, because both clients use the same server

#### Scenario: A client opens no runtime

- **WHEN** the TUI starts on an analysis
- **THEN** it reads the boot phase from `GET /api/v1/server`, and its own process boots no harness runtime


### Requirement: An add tells when staging will copy the inputs

`POST /api/v1/analyses/link-probe` takes `{ folder, paths }` for a new analysis, and `POST /api/v1/projects/:projectId/sources/link-probe` takes `{ paths }` for a project. Each MUST apply the source rules first, and MUST answer 400 `validation_error` for a refused path. A request of a probe, of an add, and of a creation MUST name at most 1000 paths, and the probe of a project MUST answer 404 for a project that does not exist. Each MUST answer `{ copyWarning }`: a warning when the sources dir cannot link or the path is on another device than the sources dir (`project-sources`, "Staging links each file, and copies only a file that cannot be linked"), or `null`. A probe MUST read only the `stat` of each path, and MUST open no file of it. A probe changes no source, no item, and no row.

`POST /api/v1/analyses` with paths and `POST /api/v1/projects/:projectId/sources` MUST add the items to the Local files source of the project (`project-sources`), and MUST give `copyWarning` in the response when the probe of the added paths warns. The TUI MUST probe before it creates an analysis with paths or adds an item, and it MUST ask "Continue?" with the warning before the add. A file that a pass copies for a reason that the probe cannot see shows the warning only after that pass, in the source view. The approval request of the `manage_sources` tool MUST show the warning, thus the one approval of the person covers the copy.

#### Scenario: A source on a different volume warns

- **GIVEN** project `p1`, and a path on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/projects/p1/sources/link-probe` with that path
- **THEN** the server answers 200 with a `copyWarning` that tells the user that staging copies the bytes

#### Scenario: The tool asks before a copy

- **WHEN** the agent adds an item that staging must copy
- **THEN** the approval request shows the warning, and the source has no new item until the person approves

### Requirement: The routes group by domain and keep the Cortex path tail

The routes MUST be under `/api/v1`, in these groups:

- the server: its state, a new boot, the activity, and the stop
- the machine: the account, the agents and their models, the models of the connection, the settings, and the embedding models
- the setup of the model connection (`/api/v1/setup/connection`): the write of a direct connection, the models of a direct connection that is not saved, the provider sign-in, and the delivery of a pasted callback
- the desktop of the machine (`/api/v1/sandbox` and `/api/v1/open-directory`): the sandbox readiness of the machine, and the folder open
- the projects (with the project of a folder), the anchors (repair, relocate, prune), and the analyses (resolve, list, make)
- the sources of a project (`/api/v1/projects/:projectId/sources`): the list, a page of the items of a source, the add of items, the remove of an item, the view and the refresh of one source, and the link probe
- the attention read (`/api/v1/attention`): the work that waits for the person, over each analysis
- the paused work (`/api/v1/paused-work`): the paused work of each analysis
- one analysis `{A}` (`/api/v1/analyses/:analysisId`): the analysis itself and its output folder
- the conversation of `{A}`: the threads, the chat, the thread stream, the inbox, and the background calls
- the agents, the turns, and the asks of `{A}`: the agent instances of a thread, the turns, the asks, and the access of a report-session page
- the work of `{A}` (`/api/v1/analyses/:analysisId/work`): the stop of one active work
- the runs of `{A}`: the runs, one run, its stream, its synthesis, its cancel, its seen mark, the plans, one plan, and its approval
- the profile of `{A}`: the chat context, the data profile, the sandbox readiness, and the farm heal and link
- the records of `{A}`: the usage, the provenance, and the artifacts
- the package store: the state, the transfers, and the failed flights (retry and delete)
- the browser sign-in (`/api/v1/session`): the nonce and the sign-in link
- the file system (`/api/v1/fs`): the home folder, the list of a folder, the bytes of a file, and the preview of a file or a folder
- the picker of the file system (`/api/v1/fs`): the pins, the recent files, and the places of the sidebar

These routes MUST be in the file system group: each folder list, each read of the bytes of a file, each preview, and each search of the file system. A route of a different group can read the disk for its own work, for example `POST {A}/artifacts/resolve`. No route under `/api/v1/analyses/:analysisId` gives the bytes of a file. No route under `/api/v1/analyses/:analysisId` lists or changes the data that a person names: that data is a source of the project.

The page of a report session (`/report-sessions/...`) is the one route of data outside `/api/v1`. A page grant guards it, and no API credential does.

The `store` and `sandbox` commands run in their own process, with no server. Thus the server MUST NOT give a route for these operations:

- the inventory of the store
- an add
- a cancel of the catalog transfer
- a reclamation
- the report of `inflexa sandbox status`: the images with their digests, the transfers, and the store summary

The sandbox readiness of the machine (`GET /api/v1/sandbox`) is not that report. A page reads it, and the `sandbox status` command does not use it.

A route that does the same work as a Cortex route MUST keep the path tail of Cortex without the organization segment. Path segments MUST be kebab-case, a run list MUST be `runs`, and one run MUST be `run/:runId`. JSON fields MUST be camelCase, and timestamps MUST be ISO 8601 strings. The server MUST map each harness row to its wire type, and a client MUST never get a harness row type.

A client can call a route with no request body. If such a route can work for longer than 10 s before its response, it MUST lift the idle timeout of the connection for that request. `Bun.serve` closes a silent connection at 10 s only when its request has no body.

#### Scenario: A thread route keeps the Cortex tail

- **WHEN** a client lists the threads of analysis `a1`
- **THEN** the path is `/api/v1/analyses/a1/threads`, the Cortex tail with no organization segment

#### Scenario: The access route keeps the tail of the managed mint

- **WHEN** a client asks for the access of the page of report session `t1` of analysis `a1`
- **THEN** the path is `/api/v1/analyses/a1/report-sessions/t1/access`

#### Scenario: The server gives no reclaim route

- **WHEN** a client sends `POST /api/v1/store/reclaim`
- **THEN** the server answers 404 `not_found`

#### Scenario: The server gives no file route of an analysis

- **WHEN** a client sends `GET /api/v1/analyses/a1/files?path=runs/R/A/figures/volcano.png`
- **THEN** the server answers 404 `not_found`, because no route has the path

#### Scenario: The picker routes are in the file system group

- **WHEN** a client reads the pins, the recent files, or the places of the picker
- **THEN** the paths are `/api/v1/fs/pins`, `/api/v1/fs/recents`, and `/api/v1/fs/places`

#### Scenario: The model connection routes are under the setup path

- **WHEN** a client writes a direct connection, lists the models of a direct connection, starts a provider sign-in, or delivers a pasted callback
- **THEN** the paths are `PUT /api/v1/setup/connection`, `POST /api/v1/setup/connection/models`, `POST /api/v1/setup/connection/sign-in`, and `POST /api/v1/setup/connection/sign-in/callback`

#### Scenario: The server gives no input route of an analysis

- **WHEN** a client sends `GET /api/v1/analyses/a1/inputs`
- **THEN** the server answers 404 `not_found`, because no route has the path

### Requirement: The places of an analysis

The `analysis` section MUST give these items, in this order:

- the `workspace` item, when the workspace folder of the analysis exists. Its `label` is the name of the analysis.
- the `sources` item. `count` is the count of the items of the Local files source of the project of the analysis. The server reads the first 200 items, in the order of their entries. `entries` holds a list entry for each of them that exists. Each entry has `isSource` true.
- a `run` item for each of the newest 10 runs, from one ledger read, newest start first, whose folder `runs/<runId>` exists. A `step` item for each folder in the run folder whose name does not start with a dot comes after its run, in name order, at most 50. The `label` is the run id or the folder name.

Before the runtime boot is ready, and after a failed ledger read, the section MUST give no run item, and the route MUST still answer. A failed read of the items or of the workspace folder in the database of the server MUST give 500 `internal_error`.

#### Scenario: A run with its step

- **GIVEN** analysis `a1` whose workspace `<W>` holds `runs/r1/s1`, and the ledger run `r1`
- **WHEN** a client reads the places with `analysisId=a1`, after the runtime boot is ready
- **THEN** the section gives the `workspace` item `<W>`, the `sources` item, the `run` item `<W>/runs/r1`, and the `step` item `<W>/runs/r1/s1`, in this order

#### Scenario: The inputs of the analysis

- **GIVEN** analysis `a1` whose project has the items `/data/a.csv` and `/data/gone.csv`, and `/data/gone.csv` does not exist
- **WHEN** a client reads the places with `analysisId=a1`
- **THEN** the `sources` item has `count` 2 and one entry `/data/a.csv`, with `isSource` true and the `kind` `table`

#### Scenario: The runs before the runtime boot is ready

- **GIVEN** analysis `a1` whose workspace holds `runs/r1/s1`, and a server whose runtime boot is not ready
- **WHEN** a client reads the places with `analysisId=a1`
- **THEN** the server answers 200, and the section gives no `run` item and no `step` item

### Requirement: The server gives the home folder and the entries of a folder

`GET /api/v1/fs/home` MUST give `{path}`, the canonical path of the home folder of the OS user that runs the server. When the server cannot resolve the home folder, it MUST give the home path as the operating system gives it.

`GET /api/v1/fs/list?path=<absolute path>` MUST give the entries of one folder in the list shape, with the key `entries`. The response MUST also give `folder: {path, readable}`. `folder.path` is the canonical path of the folder, with each symbolic link resolved. `folder.readable` is the verdict of the mode bits and the owner ids for the server user.

Each entry MUST give these fields:

- `name`, and `path`: the canonical folder path joined with the name
- `type`: `file`, `folder`, or `symlink`, from the folder read. Each other type of entry is `file`.
- `kind`: the kind of the file from the kind map of the file system routes. It is `null` for a folder, for a link whose `targetKind` is `folder`, and for a name that the map does not know.
- `language`: the highlighter language of the file from the map of the file system routes. It is `null` for a folder and for a link whose `targetKind` is `folder`. It is `text` for a name that the map does not know.
- `link`: `null` for an entry that is not a link. For a link, it is `{target, broken, targetKind}`:
  - `target`: the text that the link stores, or `null` when the server cannot read it
  - `broken`: true when the read of the target fails with `ENOENT` or `ENOTDIR` (the target does not exist), or with `ELOOP` (the chain of links loops). Each other failure, for example `EACCES`, gives `false`.
  - `targetKind`: `file` or `folder`, or `null` when the server cannot read the target
- `size`: the size in bytes of a file, or `null` for a folder
- `modifiedAt`: the time of the last change, as an ISO 8601 string
- `mode`: the permission bits
- `readable` and `writable`: the verdict of the mode bits and the owner ids for the server user
- `hidden`: true when the name starts with `.`
- `itemCount`: for a folder and for a link whose `targetKind` is `folder`, the count of the names in that folder. The count obeys the `hidden` value of the request. Thus it is equal to the `total` of a list of that folder with the same value. It is `null` for each other entry, and for a folder that the server cannot read.
- `isSource`: true when the entry is an item of the Local files source of the project of the analysis of `analysisId`, or is inside a folder item. The server compares the path of the entry with the stored path of each item, with the separator of its form. A file item marks only its own path. A folder item marks its own path and each path inside it, with a boundary-safe test: `/a/bc` is not inside `/a/b`.
- `origin`: `{runId, stepId}` of the step that wrote the file, from the artifact ledger of the analysis of `analysisId`. It is `null` when the ledger has no row for the path, or when its row has no run or no step. It is also `null` for a path outside the workspace folder of the analysis.

Without `analysisId`, each `isSource` MUST be false and each `origin` MUST be `null`. Thus one route serves the picker of an analysis and the folder browser of a new analysis.

For a link, `size`, `modifiedAt`, `mode`, `readable`, and `writable` MUST describe the target. A fact that the server cannot read MUST be `null`, and the entry MUST stay in the list. `folder.readable` MUST be `null` when the server cannot read the facts of the folder. On a platform with no POSIX user ids, `mode`, `readable`, `writable`, and `folder.readable` MUST be `null`.

The sort MUST use the type from the folder read: each `folder` first, then each other entry. Each group MUST be in case-insensitive name order, with a fixed order for two names that differ only in case. Thus a link to a folder sorts with the files.

The list MUST hide each hidden entry. The query value `hidden=true` MUST show them. `total` MUST count the entries after this filter.

The query value `namePrefix` MUST select the entries whose name starts with the prefix, with no regard to case. A hidden entry MUST come back only when the prefix starts with a dot. With a non-empty prefix, `hidden` does not change which entries come back. An absent or empty `namePrefix` is no prefix, and the hidden rule of the request applies. `total` MUST count the entries after the prefix filter.

The list MUST take the paging values of the other lists. The server MUST read the facts, the item count, the input mark, and the origin only for the entries of the page. It MUST read the facts and the item counts in a queue of fixed width.

The server MUST read the sources of the project and locate the workspace folder at most one time for each request. It MUST send at most one read of the artifact ledger for each page. It MUST send no ledger read when no entry of the page is inside the workspace folder.

The server MUST read the artifact ledger only when the runtime boot is ready. Before that, each `origin` MUST be `null`, and the list MUST still answer. A failed ledger read MUST give `null` for each `origin`, and the list MUST still answer. A failed read of the sources or of the workspace folder of the analysis in the database of the server MUST give 500 `internal_error`.

The server MUST run each read of the list off the event loop. A folder on a hung mount MUST stop only its own request.

#### Scenario: The home folder

- **WHEN** a client sends `GET /api/v1/fs/home`
- **THEN** the server answers 200 with the canonical path of the home folder of the server user in `path`

#### Scenario: A home folder behind a link

- **GIVEN** a server user whose home path holds a symbolic link
- **WHEN** a client sends `GET /api/v1/fs/home`
- **THEN** `path` is the real path of the home folder, with each link resolved

#### Scenario: A folder lists folders first

- **GIVEN** a folder that holds the folder `beta`, the files `alpha.txt` and `Zeta.txt`, and the file `.env`
- **WHEN** a client lists the folder
- **THEN** the entries are `beta`, `alpha.txt`, and `Zeta.txt`, in this order, and `total` is 3
- **AND** `beta` has the type `folder`, the kind `null`, and a `null` size
- **AND** `alpha.txt` has the kind `doc`, its size, its time, its mode, and `readable` true

#### Scenario: The hidden entries show on request

- **GIVEN** the same folder
- **WHEN** a client lists it with `hidden=true`
- **THEN** the entries include `.env` with `hidden` true, and `total` is 4

#### Scenario: A link gives its target

- **GIVEN** a folder that holds a link `data` to a folder, and a link `gone` to a path that does not exist
- **WHEN** a client lists the folder
- **THEN** `data` has the type `symlink`, its stored target, `broken` false, `targetKind` `folder`, and the kind `null`
- **AND** `gone` has `broken` true, `targetKind` `null`, and `null` facts
- **AND** both links sort after each `folder` entry

#### Scenario: A page of a large folder

- **GIVEN** a folder that holds 250 files
- **WHEN** a client lists it with `page=1` and `perPage=100`
- **THEN** the entries are the 101st to the 200th entry of the sort, `total` is 250, and `hasMore` is true

#### Scenario: The canonical path of a folder

- **GIVEN** a link `l` to a folder `f`
- **WHEN** a client lists the path of `l`
- **THEN** `folder.path` is the canonical path of `f`, and the path of each entry starts with it

#### Scenario: The item count of a folder

- **GIVEN** a folder that holds the folder `sub` with the files `a.csv` and `.hidden`, and the file `b.csv`
- **WHEN** a client lists the folder
- **THEN** `sub` has `itemCount` 1, and `b.csv` has `itemCount` `null`
- **AND** with `hidden=true`, `sub` has `itemCount` 2

#### Scenario: A folder that the server cannot read

- **GIVEN** a folder that holds the folder `locked` with mode 000, and a server that does not run as root
- **WHEN** a client lists the folder
- **THEN** `locked` stays in the list with `itemCount` `null`

#### Scenario: A name prefix

- **GIVEN** a folder that holds `Counts.csv`, `counts-raw.csv`, `meta.json`, and `.counts`
- **WHEN** a client lists it with `namePrefix=cou`
- **THEN** the entries are `counts-raw.csv` and `Counts.csv`, in the order of the sort, and `total` is 2

#### Scenario: A name prefix with a dot

- **GIVEN** the same folder
- **WHEN** a client lists it with `namePrefix=.c` and no `hidden`
- **THEN** the one entry is `.counts`

#### Scenario: No analysis

- **GIVEN** a folder that is an item of the source of the project of analysis `a1`, with a file that a step of `a1` wrote
- **WHEN** a client lists the folder with no `analysisId`
- **THEN** each entry has `isSource` false and `origin` `null`

#### Scenario: A declared input folder

- **GIVEN** analysis `a1` whose project has the folder item `/data/study`
- **WHEN** a client lists `/data` with `analysisId=a1`
- **THEN** the entry `study` has `isSource` true, and the entry `study-old` has `isSource` false
- **AND** a list of `/data/study` with `analysisId=a1` gives `isSource` true for each entry

#### Scenario: The step that wrote a file

- **GIVEN** analysis `a1` whose workspace folder is `<W>`, and the ledger row `runs/r1/s1/output/de.csv` of run `r1` and step `s1`
- **WHEN** a client lists `<W>/runs/r1/s1/output` with `analysisId=a1`, after the runtime boot is ready
- **THEN** the entry `de.csv` has `origin` `{runId: "r1", stepId: "s1"}`
- **AND** an entry with no ledger row has `origin` `null`

#### Scenario: One ledger read for each page

- **GIVEN** analysis `a1`, and a folder of its workspace that holds 150 files
- **WHEN** a client lists the folder with `analysisId=a1` and `perPage=100`
- **THEN** the server sends one ledger read with the 100 relative paths of the page

#### Scenario: A folder outside the workspace

- **GIVEN** analysis `a1`, and a folder outside its workspace folder
- **WHEN** a client lists the folder with `analysisId=a1`
- **THEN** the server sends no ledger read, and each `origin` is `null`

#### Scenario: The origin before the runtime boot is ready

- **GIVEN** analysis `a1`, and a server whose runtime boot is not ready
- **WHEN** a client lists a folder of the workspace of `a1` with `analysisId=a1`
- **THEN** the server answers 200, and each `origin` is `null`

### Requirement: A JSON body has a byte limit

A route that reads a JSON body MUST refuse a body above its byte limit with 413 `body_too_large` before it parses the body, and the route MUST make no change. The server MUST stop the read at the limit, also for a body with no `Content-Length`. The limit of each route is 1 MiB. A route that must take more states its own limit:

- A customization route that writes the content of a file takes six times the largest file of the store, and 1 MiB more.
- A route that takes a list of item paths takes 16 MiB, because the items of a source have no count limit.

#### Scenario: A body above the limit

- **WHEN** a client sends `POST /api/v1/projects` with a body of 1 MiB and one byte
- **THEN** the server answers 413 with the error `body_too_large`, and no project exists

#### Scenario: A body at the limit

- **WHEN** a client sends a JSON body of exactly 1 MiB to a route with the default limit
- **THEN** the route reads the body

#### Scenario: A body with no length

- **WHEN** a client sends a body above the limit in chunks, with no `Content-Length`
- **THEN** the server answers 413 with the error `body_too_large`, and it reads no more than the limit and one chunk

#### Scenario: A file at the limit of the store

- **WHEN** a client sends the content of an agent file, an agent prompt, a skill file, or a template file at the limit of the store, in which each character is a control character
- **THEN** the route saves the file

#### Scenario: A large input set

- **WHEN** a client sends `POST /api/v1/analyses` with a list of paths whose body is larger than 1 MiB
- **THEN** the route reads the body

### Requirement: Polls take the place of the bus

The server MUST NOT give a notification stream for each analysis. The bus MUST stay inside the server process. The stream of the open thread carries its turns. For each other change, a client MUST read an endpoint again at its own edges and on its own schedule.

The TUI MUST keep one poll interval while an analysis is open. The interval is 5 s while work is active, and 15 s otherwise. Each tick MUST do these reads:

- the runs of the analysis, and the Local files of its project with the state of the source and of each item, per `sidebar-live`
- a read of each run that the TUI observed non-terminal and that the runs read of the analysis does not hold, per `run-completion-notice`. The read is `GET {A}/run/:runId`. A run with an open read gets no second read, and at most 4 reads are open at one time.
- a probe of the server, `GET /api/v1/server`, per `tui-harness-chat`

When the server that the boot store saw ready answers the probe, the tick MUST also read these:

- the analysis, `GET {A}` with `touch=false`, per `workspace-context`
- the usage of the open session, per `sidebar-live`
- the row of the open thread, `GET {T}`, for its title
- the paused work of the analysis, `GET {A}/paused-work`, per `tui-harness-chat`

Thus an idle TUI sees the work of a different client at most 15 s late, and a turn on the open thread at once.

#### Scenario: A run that a different client started

- **GIVEN** a TUI that is idle on an analysis
- **WHEN** a run of the analysis starts from a different client
- **THEN** the TUI shows the run at its next tick, at most 15 s later

#### Scenario: A server that does not answer gets no more reads

- **GIVEN** a TUI whose server stopped
- **WHEN** the poll ticks
- **THEN** the TUI sends the probe, and it sends no read of the analysis, the usage, or the thread

### Requirement: The server searches the names under a folder

`GET /api/v1/fs/search?path=<absolute path>&q=<text>` MUST give the entries under the folder whose name matches `q`. The body is `{hits, truncated}`. Each hit is `{entry, subpath}`:

- `entry`: the entry in the shape of a list entry of `GET /api/v1/fs/list`, with each field of that shape and the same enrichment: `kind`, `itemCount`, `isSource`, and `origin`.
- `subpath`: the path of the folder that holds the entry, relative to the canonical scope, with `/` as the separator. It is the empty string for a direct child of the scope.

The match MUST use the subsequence contract of the fuzzy scorer against the name of the entry. A folder and a file are both entries. An empty or absent `q` MUST match each entry. The hits MUST be in the order of the score, best first. Two hits with one score MUST be in the order of their depth, the shallower first, and then in code-unit order of their name.

The query value `limit` MUST bound the count of the hits, with the default 50 and the maximum 200. A value that is not a positive integer gives the default. The server MUST keep only the best `limit` hits during the score. It MUST NOT sort each match.

The query value `hidden` MUST take the values of `fs/list`. Without `hidden=true`, the walk MUST skip each hidden entry and MUST NOT enter a hidden folder. With `hidden=true`, the walk MUST index each hidden entry and enter each hidden folder.

The server MUST read the facts, the item count, the source mark, and the origin only for the hits of the response. It MUST send at most one read of the artifact ledger for each response, with the rules of the list.

`truncated` MUST be true when the walk of the scope is not complete at the time of the score. It MUST also be true when a cap stopped the walk. It MUST be false when the walk ended with no cap. A folder that the walk skipped, because the server cannot read it, MUST NOT set `truncated`.

#### Scenario: A nested hit

- **GIVEN** the scope `/data` that holds `raw/counts.csv` and `figures/volcano.png`
- **WHEN** a client sends `GET /api/v1/fs/search?path=/data&q=volc`
- **THEN** the server answers 200 with one hit, whose `entry.name` is `volcano.png`, whose `entry.path` is `/data/figures/volcano.png`, and whose `subpath` is `figures`
- **AND** `entry.kind` is `figure`

#### Scenario: A folder is a hit

- **GIVEN** the scope `/data` that holds the folder `figures`
- **WHEN** a client searches `/data` for `fig`
- **THEN** one hit has `entry.name` `figures`, `entry.type` `folder`, and `subpath` the empty string

#### Scenario: A hidden entry stays out of the hits

- **GIVEN** the scope `/data` that holds `.cache/volcano.png` and `figures/volcano.png`
- **WHEN** a client searches `/data` for `volcano` with no `hidden`
- **THEN** the hits hold `figures/volcano.png` only
- **AND** a search with `hidden=true` gives the two entries

#### Scenario: The best hits only

- **GIVEN** a scope with 30 entries whose name matches `a`
- **WHEN** a client searches for `a` with `limit=10`
- **THEN** the response holds 10 hits, in the order of the score

#### Scenario: One ledger read for the hits

- **GIVEN** analysis `a1` whose workspace folder is the scope, and a runtime that is ready
- **WHEN** a client searches the scope with `analysisId=a1` and gets 5 hits
- **THEN** the server sends one read of the artifact ledger, for the paths of the 5 hits
- **AND** each hit inside the workspace folder carries the `origin` of its ledger row

#### Scenario: The facts come for the hits only

- **GIVEN** a scope with 1000 entries, of which 3 match the query
- **WHEN** a client searches the scope
- **THEN** the server reads the facts of the 3 hits, and of no other entry

### Requirement: A client makes a folder in the picker

`POST /api/v1/fs/folders` with the body `{parent, name}` MUST make one empty folder with the name `name` in the real path of `parent`. The server MUST resolve `parent` as it resolves the `path` of a pin. The server MUST use the trimmed `name`. The route MUST answer 201 with the list entry of the new folder, from the same read as `GET /api/v1/fs/list`. The entry MUST have `isSource` false and `origin` null. The server MUST NOT make a missing parent, and it MUST NOT replace an entry.

The route MUST answer with these errors:

- 400 `validation_error` when `parent` is not absolute or holds a NUL byte.
- 400 `validation_error` when the trimmed `name` is empty, is `.` or `..`, holds `/`, `\`, or a NUL byte, or has more than 255 bytes.
- 404 `not_found` when no entry is at `parent`.
- 409 `conflict` when `parent` is not a folder, or when an entry of the name is in the parent.
- 403 `forbidden` for each other failure, with the error code of the operating system in `details.code`, for example `EACCES`, `EPERM`, or `EROFS`.

#### Scenario: A new folder

- **GIVEN** the folder `/data/study`
- **WHEN** a client sends `POST /api/v1/fs/folders` with `{parent: "/data/study", name: " results "}`
- **THEN** the server answers 201 with the entry of the empty folder `/data/study/results`, and `isSource` is false

#### Scenario: An entry of the name exists

- **GIVEN** the file `/data/study/results`
- **WHEN** a client makes the folder `results` in `/data/study`
- **THEN** the server answers 409 `conflict`, and the file does not change

#### Scenario: A parent that does not exist

- **WHEN** a client makes a folder in an absolute path at which no entry exists
- **THEN** the server answers 404 `not_found`, and it makes no folder

#### Scenario: A name of two segments

- **WHEN** a client sends the name `a/b`
- **THEN** the server answers 400 `validation_error`, and it makes no folder

#### Scenario: A parent that the server cannot write

- **GIVEN** a folder that the server user can read but cannot write
- **WHEN** a client makes a folder in it
- **THEN** the server answers 403 `forbidden` with `details.code` `EACCES`

### Requirement: The server gives the recent files of a scope

`GET /api/v1/fs/recents?analysisId=&limit=` MUST give `{entries}`: the recent files of the scope as list entries, newest first. With no `analysisId`, the scope is the machine. `limit` is a positive integer, with the default 20 and the cap 100. A bad value MUST fall back to the default. The response MUST hold `limit` entries when the scope holds that many files that exist now.

Each entry MUST give the fields of an entry of the folder list, read from the disk at the request. `itemCount` obeys the hidden rule of a list with no `hidden` value. `isSource` and `origin` MUST obey the rules of the folder list. For each request, the server MUST read the sources of the project one time and the ledger at most one time.

A path at which no entry exists now MUST leave the list. The read MUST NOT delete its row, thus the entry comes back when the path exists again. Only the cap of a post removes a row. An entry whose facts the server cannot read for a different reason MUST stay, with `null` facts.

#### Scenario: The newest file first

- **GIVEN** the recent files `a.csv`, then `b.csv`, of the machine scope
- **WHEN** a client sends `GET /api/v1/fs/recents`
- **THEN** the entries are `b.csv` and then `a.csv`, each with the `kind` `table`

#### Scenario: The scopes stay apart

- **GIVEN** the recent file `a.csv` of analysis `a1`, and the recent file `b.csv` of the machine scope
- **WHEN** a client reads the recent files with `analysisId=a1`
- **THEN** the one entry is `a.csv`

#### Scenario: A deleted file

- **GIVEN** the recent files `a.csv` and `b.csv` of the machine scope, and `b.csv` is then deleted
- **WHEN** a client reads the recent files of the machine scope
- **THEN** the one entry is `a.csv`, and the database still holds the row of `b.csv`
- **WHEN** `b.csv` exists again, and the client reads the recent files again
- **THEN** the entries are `b.csv` and then `a.csv`

#### Scenario: A limit

- **GIVEN** 30 recent files of the machine scope
- **WHEN** a client reads them with `limit=5`, and then with `limit=abc`
- **THEN** the first answer holds the 5 newest files, and the second answer holds the 20 newest files

## REMOVED Requirements

### Requirement: An input of an analysis gives its size and its kind

**Reason**: An analysis has no input list. The source view of `project-sources` gives the staged count and size of each source.

**Migration**: None.

### Requirement: The server keeps the coordination that one process needs

**Reason**: Requirement "The server keeps the coordination of the sources that one process needs" replaces it.

**Migration**: See the design of the change `mandatory-project`.

### Requirement: Each profile drive of the server asks the sandbox gate first

**Reason**: The profile belongs to a source, and the drives are the chat open, the refresh of a source, and the timer of a pass. The input change and `POST {A}/data-profile/rerun` go. Requirement "Each profile trigger of a source asks the sandbox gate first" replaces it.

**Migration**: A client sends `POST /api/v1/projects/:projectId/sources/:sourceId/refresh` in place of `POST {A}/data-profile/rerun`.

### Requirement: A profile drive names the thread of the chat

**Reason**: The trigger of the profile of a source (harness H2) takes no thread, and the end of a source profile wakes no thread. A source profile belongs to the project, not to one chat.

**Migration**: A client sends no `threadId` to `GET {A}/chat-context` or to the refresh of a source.

### Requirement: A rename or a delete waits for no live work

**Reason**: A rename moves no folder, thus it waits for no work. A delete waits for the live work of each analysis of the project, because a sibling sandbox can mount the folder. Requirement "A delete of an analysis waits for no live work of its project" replaces it.

**Migration**: None.

### Requirement: The server records the activity of each analysis

**Reason**: A project change never clears a project, and an analysis has no input change and no profile. Requirement "The server raises the activity time of an analysis" replaces it.

**Migration**: None.

### Requirement: A page opens a known folder through the server

**Reason**: The `input` target names a registered input of an analysis, and the inputs of an analysis go. Requirement "A page opens a known folder of the server machine" replaces it, with no `input` target.

**Migration**: None.
