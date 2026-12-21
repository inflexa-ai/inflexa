## ADDED Requirements

### Requirement: A page opens a known folder of the machine, a project, or an analysis

`POST /api/v1/open-directory` MUST reveal a known folder of the server machine in the file manager of the OS user, with the reveal of `artifact-open`, which runs nothing. It MUST NOT open a folder with the opener of the OS, because the opener of macOS launches a package folder (a bundle), and a person can name a package folder as a source. A browser page cannot reveal a folder. The server listens on the loopback address only, thus the desktop of the server is the desktop of the page. The endpoint reveals directories only, and it MUST refuse a file. The server MUST apply this rule to the resolved path of every target before the reveal: a resolved path that names nothing on disk MUST give 404 `not_found`, and one that names a file MUST give 409 `conflict`.

The body MUST name the folder by a target, never by a path or a URL that the server opens outside a jail:

- `{ "target": "data_dir" }`: the data folder, the `dataDir` of the settings
- `{ "target": "output_dir", "analysisId": "<id>" }`: the output folder of the analysis that has the id
- `{ "target": "workspace", "analysisId": "<id>", "path": "<relative path>" }`: the folder at `path` inside the workspace of the analysis
- `{ "target": "logs_dir" }`: the log folder of the server
- `{ "target": "package_store" }`: the folder of the packages
- `{ "target": "item", "projectId": "<id>", "itemId": "<id>" }`: the stored path of a folder item of the Local files source of the project, or the parent folder of a file item. An item that the source rules refuse MUST give 409 `conflict`, and an item that is not an item of the source of the project MUST give 404 `not_found`.

The server MUST NOT open a path or a URL that the body names outside these jails. A `workspace` path names a location only inside the workspace of the analysis the page already views. Thus a page cannot make the server open a folder that the viewed analysis does not already name in its workspace.

The server MUST resolve a `workspace` path with the same rule as the `workspace-file` kind of `POST {A}/artifacts/resolve`: the path MUST be relative, with no `..` segment, and the server tests the real path of the target, with each symbolic link resolved, against the real path of the workspace root. A path of `.` names the workspace root itself. A path whose form is not a valid relative path MUST give 400 `validation_error`. A path that resolves outside the workspace, also through a symbolic link, MUST give 404 `not_found`, and the server MUST open nothing. A path that resolves inside the workspace but names nothing on disk MUST give 404 `not_found`. A path that names a file MUST give 409 `conflict`, because the endpoint opens directories only. A `workspace` target whose workspace root cannot be resolved, for example an anchor folder that is gone, MUST give 409 `conflict` with the reason. On Linux, the reveal of a `workspace` or `output_dir` folder opens its pinned folder (`artifact-open`): the step folder at or above it, else the workspace root, thus a folder that an agent swaps for a link after the check cannot move the reveal. On Windows and WSL, the server opens no Explorer view of any target (`artifact-open`), because Explorer fetches the icon that an agent file names, and it answers `{ "opened": false }`, thus the page shows the path.

The server MUST refuse a body that names no known target with 400 `validation_error`, and open nothing. An `output_dir` or `workspace` body with no `analysisId` is such a body. A body that is not JSON gives the `invalid_json` answer of the server's error table. The server MUST match the `analysisId` exactly, the same way for every target that carries one: a name or a slug of an analysis is not the id. When no analysis has the `analysisId`, the server MUST answer 404 `not_found` and open nothing.

The server MUST resolve the output folder as `POST {A}/output-dir` does. It gives an existing folder as it is. It makes an absent folder, which needs a writable anchor folder. A failure MUST give the answer of `POST {A}/output-dir`, and the server MUST open nothing:

- The anchor folder of the analysis cannot be found, or it is not writable for a make: 409 `conflict` with the reason.
- Each other failure, for example a failed make of the folder: 500 `internal_error`.

The server MUST resolve `logs_dir` as it is, because the log of the server is in it while the server runs. An absent `logs_dir` MUST give 404 `not_found`, and a file at that path MUST give 409 `conflict`. The server MUST resolve `package_store` as an existing folder as it is, and MUST make an absent folder before the open. A file where a store folder belongs MUST give 409 `conflict`. A failed make MUST give 500 `internal_error`. In each case the server MUST open nothing.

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

#### Scenario: A page opens the package store

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "package_store" }`
- **THEN** the server reveals the package-store folder, and answers `{ "opened": true }`

#### Scenario: A file where a store folder belongs

- **GIVEN** a server whose package-store path holds a file, not a folder
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "package_store" }`
- **THEN** the server answers 409 `conflict`, and it opens nothing

## MODIFIED Requirements

### Requirement: The server keeps the coordination of the sources that one process needs

The server MUST keep these items, because the harness does not enforce them and a client breaks without them:

- The passes of each source run one at a time, in a queue for each source. An arrival queues and does not drop.
- A message of a person arms the trigger of the pending profile of the source of the project (`project-sources`, "A pending profile waits for a message of a person").
- The oldest pending package add starts the flush after 10 s, also with no client.

After a message of a person or a refresh, a source with a pending profile MUST arm a 500 ms timer. When the timer fires before the runtime is ready, it MUST arm again, thus the trigger runs at the first fire after the ready edge. When the sandbox gate refuses, the timer MUST arm again after 30 s, because no event tells the server that a download ended. The source view MUST give `workPending: true` while the server holds work of the source that the ledger of the harness does not show yet: a timer that waits, or a pass that is queued or runs. While a pass runs, the source view MUST give `state: "staging"` with `{ done, total }`, where `total` is the file count of the last pass or `null` (`project-sources`), and the TUI MUST show it on the line of the source.

The server MUST NOT keep a write queue for each thread, because the harness locks each write of a thread. It MUST NOT write a run outcome into the transcript, because no harness code writes that record.

#### Scenario: Two refreshes queue

- **GIVEN** a pass of source `s1` that runs
- **WHEN** a client asks for a refresh of `s1`
- **THEN** a second pass runs after the first, against the files on disk then

#### Scenario: A trigger waits for the sandbox

- **GIVEN** a source with files, and no sandbox image on the machine
- **WHEN** a pass of the source changes a file, and a person sends a message
- **THEN** no profile starts, the source view gives `workPending: true`, and the trigger asks the gate again after 30 s

### Requirement: Each profile trigger of a source asks the sandbox gate first

Before each trigger of the profile of a source, the server MUST ask why a sandbox of that source cannot start now. The drives are a message of a person (`POST {T}/chat`, for the source of the project of the analysis), the refresh of a source (`POST /api/v1/projects/:projectId/sources/:sourceId/refresh`), and the timer that waits for the sandbox after a refusal (`local-server`, "The server keeps the coordination of the sources that one process needs"). The gate MUST give one line for a person with the command that repairs the machine, or nothing:

- A catalog transfer in its `unpacking` phase MUST refuse, and name `inflexa sandbox status`. That phase merges into the store root.
- A live image transfer over an absent image MUST refuse, and name `inflexa sandbox status`. A live catalog transfer over an absent or incomplete store MUST refuse in the same way. Each other live transfer MUST NOT refuse.

A sandbox that starts in the download phase can run during the merge of the catalog. Thus the merge MUST change no entry that a running sandbox reads. The merge MUST only add `store/` directories, and it MUST keep each `store/` directory that exists. The directory name is the hash of the content. An update replaces only the catalog farm and the publisher records, and only a compose reads them. A sandbox reads its own farm, whose links name only `store/` directories.
- A container engine that does not answer MUST refuse with the message of the engine.
- An image that the engine cannot find MUST refuse, and name `inflexa sandbox pull`, or the build of a custom image.
- An absent or incomplete store MUST refuse, and name `inflexa store download`. A declined or canceled catalog transfer gives the reason.
- A recorded failure of the composition of the farm of the source (`source-{sourceId}`) MUST refuse with its reason. The gate of a message and of a refresh clears the record when it reads the machine, thus the next drive composes again. The gate of that timer MUST NOT clear the record, because no person sees its refusal. Thus that trigger waits until a drive of a person names the failure.

The gate MUST NOT count the staged files of the source. A source with no staged file completes its profile as empty (harness H2).

The engine and the filesystem decide usability, and a transfer row gives only the reason of a refusal. A refused refresh MUST give 409 `conflict` with the line. A refused trigger of a message MUST NOT change the answer of the message. A refused trigger MUST keep the pending mark of the source, and the timer MUST wait, per the coordination requirement. The gate guards the trigger only: a pass needs no sandbox (`project-sources`).

The read of the sandbox readiness (`GET {A}/sandbox-readiness`) MUST give a recorded failure of the composition of the farm of the analysis in `farm.failure`. That read MUST NOT clear the record.

#### Scenario: A refresh with no sandbox image

- **GIVEN** a source with files, and no sandbox image in the engine
- **WHEN** a client sends `POST /api/v1/projects/p1/sources/s1/refresh`
- **THEN** the server answers 409 `conflict` with the line that names `inflexa sandbox pull`, and no profile starts

#### Scenario: A chat open during a transfer

- **GIVEN** a live catalog transfer in its `unpacking` phase
- **WHEN** a client sends `GET {A}/chat-context` for an analysis whose project has a source with a pending profile, and then a message
- **THEN** the open starts no profile, the message gets its answer, and the profile starts after the transfer ends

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

## REMOVED Requirements

### Requirement: A page opens a known folder of the server machine

**Reason**: The reference store is gone.
**Migration**: None.
