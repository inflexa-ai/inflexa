# Spec Delta

## MODIFIED Requirements

### Requirement: The server runs until a stop

The server MUST run until one of these stops it: `POST /api/v1/server/shutdown`, Ctrl+C, SIGTERM, or SIGHUP. It MUST NOT exit because no client is connected. Each stop MUST run the shutdown hooks, the runtime shutdown and the provenance flush, and then remove the discovery file and release the instance locks. A second Ctrl+C during the shutdown MUST exit at once.

A stop signal (Ctrl+C, SIGTERM, or SIGHUP) MUST start a `now` stop, and the process MUST exit with 128 + the signal number. A signal during a stop that a client asked for MUST exit at once with that code. The stop then keeps the mode of the client.

At the start of each stop, the server MUST write one line to its output: its pid, the time, and the reason. The reason is the mode that a client asked for, or a stop signal.

`POST /api/v1/server/shutdown` with `{mode}` MUST answer 202 with the mode and the count of the running chat turns, and then stop. A stop MUST refuse each new chat turn at once with 503 `draining`. The mode `drain` MUST wait up to 60 s for the running chat turns. Then each mode MUST abort the turns that still run, wait up to 5 s for them to unwind, and exit. A second stop request MUST start nothing and give the mode of the first. A run is a durable workflow, thus it MUST continue at the next start of a server.

`GET /api/v1/server/activity` MUST give the work that a stop interrupts:

- the mode of a stop in progress
- the count of the running chat turns
- the count of the runs whose workflow is live, from the count of the live durable work

A ledger read that fails MUST give the state `unreadable`. A server with no runtime MUST give `no_runtime`.

#### Scenario: An idle server stays up

- **GIVEN** a server with no client for one hour
- **WHEN** a client sends a request
- **THEN** the same server process answers

#### Scenario: A drain stop waits for a turn

- **GIVEN** a chat turn that runs
- **WHEN** a client sends `POST /api/v1/server/shutdown` with the mode `drain`
- **THEN** a new chat turn gets 503 `draining`, and the server exits after the running turn ends or after 60 s

#### Scenario: The log tells why the server stopped

- **WHEN** a detached server gets SIGTERM
- **THEN** the server log gets one line with the pid, the time, and the stop signal as the reason

### Requirement: The thread stream and the run stream use SSE

The server MUST use SSE only for the stream of a thread and for the run stream. Each frame MUST be `data: <JSON>` and a blank line, with no `event:` field. The stream MUST send the comment `: open` at once, so that the headers go out before the first frame. It MUST send the comment `: ping` each 5 s, because `Bun.serve` closes a connection that is silent for 10 s.

Each event of the thread stream MUST carry an `id:` line with the cursor of the event, and the same cursor in the body. A request with `Last-Event-ID` MUST continue after that cursor. A run client gets a full replay.

The run stream MUST deliver the parts of the harness run-event reader, and it MUST close when that reader settles. The reader ends a run that has a run row with a terminal part, also a canceled, a suspended, a failed, and a wedged run. The harness `run-event-stream` capability lists the cases with no terminal part. A run of a different analysis MUST get 404 `not_found`.

#### Scenario: A quiet run keeps its stream

- **GIVEN** a run stream with no part for 30 s
- **WHEN** the client reads the stream
- **THEN** it gets a `: ping` comment each 5 s, and the connection stays open

#### Scenario: A canceled run closes its stream

- **WHEN** a client cancels a run that a second client streams
- **THEN** the second client gets a `data-run-failed` part with the reason `canceled`, and the stream closes

### Requirement: The analysis list gives a summary of each analysis

Each item of `GET /api/v1/analyses` MUST carry the analysis view, `anchorPath`, and `usage` when the usage read succeeds. Each item MUST also carry these fields:

- `lastActivityAt`: the stored activity time of the analysis, as an ISO 8601 string.
- `folderPresent`: `true` when the cached anchor path exists on disk at the request. It is `false` when the path is `null` or does not exist.
- `latestRun`: `{ runId, status, planTitle, doneSteps, totalSteps, startedAt, completedAt }` from the grouped newest-run read of the harness, or `null`. `planTitle` is `null` when the run has no title.
- `pendingAsks`: the count of the pending asks of the analysis, or `null`.
- `busy`: the busy reasons that `GET {A}` gives for the same state of the server.

The `sort` query value MUST select the order. `activity` orders by the activity time, newest first. `created` orders by the creation time, newest first, and it is the default. An absent or empty `sort` selects the default. Each order MUST break a tie with the id, so that two pages never overlap. A different value MUST give 400 `validation_error` with the field error under `sort`. The `project` filter MUST apply to each order.

The count of the database reads of one request MUST NOT depend on the page size. The SQLite reads are the page, the total, and the grouped usage, plus the project resolve when `project` is set. When the phase is `ready`, the Postgres reads are these:

- one grouped newest-run read
- one grouped read of the live durable work, with the liveness rule of the busy gate
- one `askGateway.pending()` call

The existence checks of the anchor paths MUST run with a bounded width.

The route reads only SQLite and the disk before the phase is `ready`, thus it MUST answer in each phase. Until the phase is `ready`, `latestRun` and `pendingAsks` MUST be `null`. Then `busy` MUST hold only the reason that the server knows with no runtime: the chat turn. The SQLite fields MUST stay.

A Postgres read that fails MUST NOT fail the list. This includes the `askGateway.pending()` call. The field of that read MUST be `null` on each item, and the failure MUST go to the log. A failed live-work read MUST add `run_state_unreadable` to the busy reasons of each item. The rule of the busy gate is the same: an unreadable state reads as busy.

#### Scenario: A page sorted by activity

- **GIVEN** 30 analyses, each with runs, in a server whose phase is `ready`
- **WHEN** a client sends `GET /api/v1/analyses?sort=activity&perPage=20`
- **THEN** the server gives the 20 analyses with the newest activity, newest first, each with its summary
- **AND** it sends the same count of Postgres reads as for `perPage=1`

#### Scenario: The list during the boot

- **GIVEN** a server whose phase is `starting`
- **WHEN** a client sends `GET /api/v1/analyses`
- **THEN** the server answers 200
- **AND** each item has `lastActivityAt` and `folderPresent`, and `latestRun` and `pendingAsks` are `null`

#### Scenario: A bad sort value

- **WHEN** a client sends `GET /api/v1/analyses?sort=name`
- **THEN** the server answers 400 `validation_error` with a field error under `sort`

#### Scenario: A run with a live workflow

- **GIVEN** an analysis whose newest run is `running` with a live workflow
- **WHEN** a client lists the analyses
- **THEN** its item has `latestRun.status` `running`, and `busy` holds `run`

#### Scenario: A folder that is gone

- **GIVEN** an analysis whose cached anchor path no longer exists
- **WHEN** a client lists the analyses
- **THEN** its item has `folderPresent` `false`

#### Scenario: A failed run read does not fail the list

- **GIVEN** a server whose grouped newest-run read fails
- **WHEN** a client lists the analyses
- **THEN** the server answers 200, and each item has `latestRun` `null`

#### Scenario: A failed ask read does not fail the list

- **GIVEN** a server whose `askGateway.pending()` call rejects
- **WHEN** a client lists the analyses
- **THEN** the server answers 200, and each item has `pendingAsks` `null`

### Requirement: The routes group by domain and keep the Cortex path tail of the local server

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
- the agents, the turns, and the asks of `{A}`: the agent instances of a thread, the turns, the asks, and the view, the recorded version, and the export of a report
- the work of `{A}` (`/api/v1/analyses/:analysisId/work`): the stop of one active work
- the runs of `{A}`: the runs, one run, its stream, its synthesis, its cancel, its retry, its seen mark, the plans, one plan, and its approval
- the open of `{A}`: the chat context, the sandbox readiness, and the farm heal and link
- the records of `{A}`: the usage, the provenance, the artifacts, the evidence, and the timeline
- the package store: the state, the transfers, and the failed flights (retry and delete)
- the browser sign-in (`/api/v1/session`): the nonce and the sign-in link
- the file system (`/api/v1/fs`): the home folder, the list of a folder, the bytes of a file, and the preview of a file or a folder
- the picker of the file system (`/api/v1/fs`): the pins, the recent files, and the places of the sidebar

These routes MUST be in the file system group: each folder list, each read of the bytes of a file, each preview, and each search of the file system. A route of a different group can read the disk for its own work, for example `POST {A}/artifacts/resolve`. No route under `/api/v1/analyses/:analysisId` gives the bytes of a file. No route under `/api/v1/analyses/:analysisId` lists or changes the data that a person names: that data is a source of the project.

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

### Requirement: The server lists and resumes paused work

`GET {A}/paused-work` MUST give the paused work of the analysis from `work.list` of the harness, with the analysis id. Each item MUST carry the work id, the kind, the analysis id, and the thread of a turn. It MUST carry each waiting workflow with its waiter, its state, its cause, its attempt, its next retry, and the start of the wait. For the cause `credential`, the item MUST carry the remedy that the server knows for a failed turn.

The waiter names what waits: the turn, a sub-agent with its agent id, a step with its step id, the synthesis, or the run at its charge gate. A wait that started before the harness recorded the waiter has no waiter, and its waiting workflow MUST then omit the waiter.

`POST {A}/paused-work/:workId/resume` MUST resume the work through `work.resume`, with the session of the server. It MUST give 200 with the count of the resumed workflows. It MUST give 404 when the analysis has no such paused work. With no runtime, the two routes give 503.

The stop of paused work MUST use the existing routes: the abort of a turn, and the cancel of a run.

#### Scenario: A client resumes a paused run

- **GIVEN** a run of the analysis whose step waits in `paused`
- **WHEN** a client sends `POST {A}/paused-work/:workId/resume` with the run id
- **THEN** the server gives 200 with one workflow, and the step sends its request again

#### Scenario: A credential pause carries its remedy

- **GIVEN** a turn that waits in `paused` with the cause `credential`, and a provider login that is dead
- **WHEN** a client sends `GET {A}/paused-work`
- **THEN** the item of the turn carries the remedy to sign in again

#### Scenario: Two waiting steps name their steps

- **GIVEN** a run of the analysis whose steps `s1` and `s2` wait in `paused`
- **WHEN** a client sends `GET {A}/paused-work`
- **THEN** the item of the run holds two waiting workflows, with the waiters `{ kind: "step", stepId: "s1" }` and `{ kind: "step", stepId: "s2" }`, and each has the start of its wait

#### Scenario: A wait from before the upgrade has no waiter

- **GIVEN** a run of the analysis whose waiting workflow has no waiter in the harness
- **WHEN** a client sends `GET {A}/paused-work`
- **THEN** the waiting workflow of the run has no waiter, and the item stays in the list

#### Scenario: An unknown work id

- **WHEN** a client sends `POST {A}/paused-work/:workId/resume` with an id that no paused work has
- **THEN** the server gives 404
