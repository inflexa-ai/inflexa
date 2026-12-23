# local-server Specification

## ADDED Requirements

### Requirement: The server gives the evidence of an analysis

`GET {A}/evidence` MUST give the `evidence` view of the memory of the runtime for the analysis. `GET {A}/evidence/catching-up` MUST give its `catching-up` view. The optional query value `since` is an ISO 8601 date-time with an offset, and the view counts the entries after it. A `since` that is not such a time MUST get 400 `validation_error`. The bodies MUST be the views of the harness, with no change. The two routes need the runtime, thus they MUST answer 503 `unavailable` before the phase is `ready`.

#### Scenario: The evidence view

- **GIVEN** an analysis with a goal, an open question, and a confirmed finding
- **WHEN** a client reads `GET {A}/evidence`
- **THEN** the body holds the goal chain, the question, and the finding

#### Scenario: The digest counts the entries after a time

- **WHEN** a client reads `GET {A}/evidence/catching-up?since=2026-12-20T10:00:00Z`
- **THEN** `newEntriesSince` counts only the entries after that time, and `goalChain` is the goal of the analysis

#### Scenario: A time that is not a time

- **WHEN** a client reads the digest with `since=yesterday`
- **THEN** the server answers 400 `validation_error`

### Requirement: The server gives the timeline of an analysis

`GET {A}/timeline` MUST give one page of the timeline of the harness, `{ events, nextCursor }`. The query values are:

- `kinds`: a comma-separated list of event kinds. An absent value selects each kind. An empty or unknown member MUST get 400 `validation_error`.
- `limit`: the count of events, 50 by default. A value above 100 gives 100, and a value that is not a positive integer gives the default.
- `cursor`: the `nextCursor` of the page before. A cursor that the harness refuses MUST get 400 `validation_error`.

The route needs the runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`.

#### Scenario: Two pages

- **GIVEN** an analysis with three events
- **WHEN** a client reads with `limit=2`, and then with the cursor of that page
- **THEN** the first page has two events and a cursor, and the second page has the last event and the cursor `null`

#### Scenario: An unknown kind

- **WHEN** a client reads with `kinds=fileWritten`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A bad cursor

- **WHEN** a client reads with `cursor=not-a-cursor`
- **THEN** the server answers 400 `validation_error`

### Requirement: The server retries a run

`POST {A}/run/:runId/retry` MUST retry the run through the retry of the harness runtime, with the body `{ attemptId, threadId? }`. `attemptId` is a UUID that the client makes, and it becomes the id of the new run. The server gives the local identity and the local auth. The route MUST NOT call a model. The lock of the project MUST hold while the retry starts the run.

A success MUST answer 201 with `{ runId, retriedFromRunId, planId }`, and it MUST note the activity of the analysis, also for the same request again. The same request again MUST give the same run, with the same 201 body. While the server stops, the route MUST answer 503 `draining`.

A refusal MUST answer as follows:

- 400 `validation_error` for an `attemptId` that is not a UUID, or a `threadId` that the harness refuses as an id
- 404 `not_found` for an unknown run, a run of a different analysis, or an unknown thread
- 409 `conflict` with `details.reason` `run_not_failed` and `details.status`, for a run that did not fail
- 409 `conflict` with `details.reason` `run_has_no_plan` or `retry_attempt_conflict`
- 409 `conflict` with `details.reason` `plan_already_running` and `details.activeRunId`
- the answer of the approval of a plan, for each refusal of the launch

#### Scenario: A failed run starts again

- **GIVEN** a failed run `r1` of plan `pln-0000000a`
- **WHEN** a client sends `POST {A}/run/r1/retry` with a new `attemptId`
- **THEN** the server answers 201 with `runId` equal to the `attemptId`, `retriedFromRunId` `r1`, and the plan id

#### Scenario: A completed run is not retried

- **WHEN** a client retries a completed run
- **THEN** the server answers 409 `conflict` with `details.reason` `run_not_failed` and `details.status` `completed`

#### Scenario: The plan runs already

- **GIVEN** a failed run `r1`, and an active run `r2` of the same plan
- **WHEN** a client retries `r1`
- **THEN** the server answers 409 `conflict` with `details.reason` `plan_already_running` and `details.activeRunId` `r2`

#### Scenario: A stop refuses a retry

- **GIVEN** a server that stops
- **WHEN** a client retries a run
- **THEN** the server answers 503 `draining`, and no run starts

## MODIFIED Requirements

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
- the profile of `{A}`: the chat context, the data profile, the sandbox readiness, and the farm heal and link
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

### Requirement: The server approves a plan by its id

`POST {A}/plans/:planId/approve` MUST approve the plan through the approval of the harness runtime, with the body `{ threadId, newestRunId }`. The server gives the local identity and the local auth, as the chat turn does. The route MUST NOT call a model.

`newestRunId` is the newest run of the plan that the client saw: the first id of the `runIds` of `GET {A}/plans/:planId`. It is `null` when that list was empty. The server MUST give it to the approval of the harness, which compares it with the newest run of the plan.

The route MUST answer in this order:

1. 503 `draining` while the server stops, before it reads the body.
2. 400 `validation_error` for a body with no non-empty `threadId`, or with a `newestRunId` that is absent, empty, or not a string or `null`. The same code answers a `threadId` that the harness refuses as an id.
3. 409 `busy` while a chat turn of the registry runs on the thread. The details carry `reasons: ["chat_turn"]`.
4. The outcome of the approval, below.

A success MUST answer 201 with `{ planId, runId, started, message }`. `started: false` means that the approval started no run. Then a run of the plan is active, or the newest run of the plan is not `newestRunId`, and `runId` names that run. The approval then records nothing, and `message` is `null`. Otherwise `message` is the record of the approval, with the shape of a message of `GET {T}/messages` and with no creation time. A success that started the run MUST note the activity of the analysis.

A refusal MUST answer as follows:

- 404 `not_found` for an unknown thread, an archived thread, or a thread of a different analysis
- 404 `not_found` for an unknown plan, or a plan of a different analysis
- 404 `not_found` for a `newestRunId` that is not `null` when the plan has no run
- 409 `conflict` with `details.reason` for each other refusal: `superseded`, `plan_invalid`, `packages_missing`, `agent_unavailable`, `template_not_shared`, `not_authorized`, and `suspended`
- 500 `internal_error` for a failed store read or write, and for a failed start of the workflow

A `superseded` refusal MUST carry `details.supersededBy`, the id of the newest plan that revised the plan. A `plan_invalid` refusal carries `details.errors`. A `packages_missing` refusal carries `details.missing` and `details.collisions`, and `details.unavailable` when the store cannot answer. A `template_not_shared` refusal carries `details.template` and `details.owner`. The catalog of the CLI never gives this refusal, because each template belongs to the user of the install. A `not_authorized` refusal MUST carry the `details.kind` of the launch refusal of the harness, `failed` or `credential`. A `failed` refusal also carries `details.transient`. Thus a client can tell a credential failure and a transient failure from a refusal.

The route needs the harness runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`.

#### Scenario: A click on Approve starts the run

- **GIVEN** plan `pln-0000000a` of analysis `a1`, a live thread `t1`, and no run of the plan
- **WHEN** a client sends `POST /api/v1/analyses/a1/plans/pln-0000000a/approve` with `{ "threadId": "t1", "newestRunId": null }`
- **THEN** the server answers 201 with the plan id, a new run id, `started: true`, and the record message

#### Scenario: A second click names the active run

- **GIVEN** plan `pln-0000000a` with the active run `r1`
- **WHEN** a client approves `pln-0000000a` with the `newestRunId` `r1`
- **THEN** the server answers 201 with the run id `r1`, `started: false`, and `message: null`

#### Scenario: A stale view names the newest run

- **GIVEN** plan `pln-0000000a` with the run `r1`, which ended
- **WHEN** a client approves `pln-0000000a` with the `newestRunId` `null`
- **THEN** the server answers 201 with the run id `r1`, `started: false`, and `message: null`, and no run starts

#### Scenario: A view of the newest run runs the plan again

- **GIVEN** plan `pln-0000000a` with the run `r1`, which ended
- **WHEN** a client approves `pln-0000000a` with the `newestRunId` `r1`
- **THEN** the server answers 201 with a new run id, `started: true`, and the record message

#### Scenario: A view of a run that the plan does not have is not found

- **GIVEN** plan `pln-0000000a` with no run
- **WHEN** a client approves `pln-0000000a` with the `newestRunId` `r9`
- **THEN** the server answers 404 `not_found`, and no run starts

#### Scenario: A body with no newest run id is refused

- **WHEN** a client approves a plan with the body `{ "threadId": "t1" }`
- **THEN** the server answers 400 `validation_error`, and no run starts

#### Scenario: A replaced plan is a conflict

- **GIVEN** plan `pln-0000000a`, and plan `pln-0000000b` that revised it
- **WHEN** a client approves `pln-0000000a`
- **THEN** the server answers 409 `conflict` with `details.reason` `superseded` and `details.supersededBy` `pln-0000000b`

#### Scenario: A running turn holds the thread

- **GIVEN** a chat turn that runs on thread `t1`
- **WHEN** a client approves a plan on `t1`
- **THEN** the server answers 409 `busy`, and no run starts

#### Scenario: An unknown thread is not found

- **WHEN** a client approves a plan on a thread id that analysis `a1` does not hold
- **THEN** the server answers 404 `not_found`

#### Scenario: A stop refuses an approval

- **GIVEN** a server that stops
- **WHEN** a client approves a plan
- **THEN** the server answers 503 `draining`, and no run starts
