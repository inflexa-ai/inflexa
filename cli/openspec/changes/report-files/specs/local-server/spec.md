## ADDED Requirements

### Requirement: The server gives the view of a report

`GET {A}/report-sessions/{threadId}/view` MUST answer 200 with `{view, current}`: the report view of the last finished draft, and `current`, which is false when the draft changed after that view. It MUST answer 404 `not_found` for a session with no finished draft, for a thread of a different analysis, and for an id that cannot name a thread. Until the runtime is ready it MUST answer 503 `unavailable`.

#### Scenario: A client reads a report

- **GIVEN** a report session `t1` whose draft a preview finished, and no edit after it
- **WHEN** a client requests `GET {A}/report-sessions/t1/view`
- **THEN** the server answers 200 with the view and `current` true

#### Scenario: No finished draft

- **WHEN** a client requests the view of a session whose draft never finished
- **THEN** the server answers 404 `not_found`

### Requirement: The server exports a report

`POST {A}/report-sessions/{threadId}/export` MUST take `{format, draft?, output?, preview?}`, with the format `html` or `docx`, and write one file. The export MUST write the recorded version of the report. With `draft` true, it MUST write the last finished draft instead. The server MUST answer 200 with `{path, current}`. `current` MUST be false when the agent changed the draft after the view that the file shows, and it MUST be true for a recorded version.

With no `output`, the file MUST be `report.html` or `report.docx` in `report-sessions/{threadId}/` of the workspace, and each export replaces it. `output` MUST be an absolute path on a drive of this machine: a UNC share and a device path MUST be refused. With `preview` true, the file MUST be a new private copy in the previews folder of the server, the same as the copy of an agent document, thus no agent can change what the person opens. A request with `output` and `preview` MUST be refused.

An agent writes in the workspace. Thus each write, also of an `output`, MUST go through one confined write. A write into the workspace MUST refuse a folder link that leaves the workspace, also when the path names the workspace through a link or in a different case. Each write MUST refuse a link at the path of the file, and it MUST change no file outside its folder when a folder becomes a link during the write.

The refusals MUST be: 400 `validation_error` for an unknown format or a refused `output`, 404 `not_found` as for the view and for a session with no recorded version, and 409 `conflict` when the workspace folder is not available. The message for a session with no recorded version MUST name the choice of the draft.

#### Scenario: The HTML file and the Word file land beside the session

- **WHEN** a client exports the recorded report session `t1` as `html` and as `docx`
- **THEN** `report-sessions/t1/report.html` and `report-sessions/t1/report.docx` hold the report, and each answer names its path

#### Scenario: The recorded version and the draft

- **GIVEN** a recorded report whose draft the agent changed and finished again
- **WHEN** a client exports it, and then exports it with `draft` true
- **THEN** the first file shows the recorded version, and the second file shows the draft

#### Scenario: A link in the workspace

- **GIVEN** a symbolic link at `report-sessions/t1/report.html` to a file outside the workspace
- **WHEN** a client exports report session `t1` as `html`
- **THEN** the export fails, and the file outside the workspace does not change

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
- the agents, the turns, and the asks of `{A}`: the agent instances of a thread, the turns, the asks, and the view and the export of a report
- the work of `{A}` (`/api/v1/analyses/:analysisId/work`): the stop of one active work
- the runs of `{A}`: the runs, one run, its stream, its synthesis, its cancel, its seen mark, the plans, one plan, and its approval
- the profile of `{A}`: the chat context, the data profile, the sandbox readiness, and the farm heal and link
- the records of `{A}`: the usage, the provenance, and the artifacts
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

### Requirement: The server answers only a request to its own loopback address

The host name in the `Host` header of each request MUST be `127.0.0.1`, `localhost`, or `[::1]`, with any port or with no port. Otherwise the server MUST answer 403 `forbidden`. An `Origin` header MUST be `http://` with one of the three names and any port, or absent. The check MUST run on each path, before the credential check. A web page whose host name points at 127.0.0.1 still sends its own host name, and a page cannot change the two headers. Thus the check stops a DNS rebind. The protection depends on the host name, not on the port. An SSH port-forward gives the browser a different local port, and the server MUST accept that port.

A request with the `Origin` header `null` MUST get 403 `forbidden`, because no page of the server has an opaque origin.

A request that no socket carried, an `app.request()` call of a test, MUST pass the check.

#### Scenario: A rebound host name

- **WHEN** a request to the server sends the `Host` header `evil.example:8436`
- **THEN** the server answers 403 `forbidden`, and no route runs

#### Scenario: A port-forward to a different local port

- **GIVEN** the person runs `ssh -L 9000:127.0.0.1:28431` to the machine of the server
- **WHEN** the browser sends the `Host` header `localhost:9000` and the `Origin` header `http://localhost:9000`
- **THEN** the check passes

#### Scenario: A page of a different origin

- **WHEN** a request sends the correct `Host` header and the `Origin` header `http://evil.example`
- **THEN** the server answers 403 `forbidden`

#### Scenario: A sandboxed page calls the API

- **WHEN** a request to `/api/v1/projects` sends the correct `Host` header and `Origin: null`
- **THEN** the server answers 403 `forbidden`

## MODIFIED Requirements

### Requirement: A report thread in the list carries the state of its page

Each thread of `GET {A}/threads` MUST carry `reportPage`. It MUST be `null` for a thread that is not a report. For a report thread it MUST be `{ state: "none" }`, `{ state: "draft", rendered }`, or `{ state: "recorded", versionId, recordedAt }`, with `recordedAt` in ISO 8601. `rendered` is a boolean: it is true when a preview of the session finished the draft, also when the draft changed after that. The route MUST read the states in the read of the page, thus a list of reports costs one request. The other thread routes MUST NOT carry the key.

#### Scenario: The reports of an analysis with their states

- **GIVEN** an analysis with a report with no page, a report with a draft that no preview rendered, a report with a draft that a preview rendered, and a report with a recorded version `v-1`
- **WHEN** a client sends `GET {A}/threads?type=report`
- **THEN** the items carry the states `none`, `draft` with `rendered` false, `draft` with `rendered` true, and `recorded`, and the recorded item carries `versionId` `v-1` and its `recordedAt`

#### Scenario: A conversation in the list

- **WHEN** a client lists the threads of an analysis that holds a conversation
- **THEN** the item of the conversation carries `reportPage` `null`

## REMOVED Requirements

### Requirement: The routes group by domain and keep the Cortex path tail
**Reason**: The routes of a report page are gone.
**Migration**: Refer to "The routes group by domain and keep the Cortex path tail of the local server".

### Requirement: The server answers only a request to its own address
**Reason**: No page has an opaque origin, thus the exception for `Origin: null` is gone.
**Migration**: Refer to "The server answers only a request to its own loopback address".

### Requirement: The server keeps the page grants of the report sessions
**Reason**: No route needs a grant.
**Migration**: None.

### Requirement: The server serves the page of a report session
**Reason**: A report is one HTML file with no script, and a web client renders the view.
**Migration**: Read `GET {A}/report-sessions/{threadId}/view`, or export the file.

### Requirement: The server mints the access of a report-session page
**Reason**: No route needs a grant.
**Migration**: Read the view, or export the file.
