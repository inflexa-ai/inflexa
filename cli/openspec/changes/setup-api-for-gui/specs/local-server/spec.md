## MODIFIED Requirements

### Requirement: The server state gives the stop and the boot progress

`GET /api/v1/server` and the 202 body of `POST /api/v1/server/boot` MUST give `stopping` in each phase. Its value MUST be the mode of a stop in progress (`now` or `drain`), or `null` while the server runs. A stop that a signal starts MUST give `now`. After the start of a stop, it MUST keep the mode until the process exits. The phase does not change because of a stop.

In the phase `starting`, the body MUST give `boot` with these fields:

- `attemptStartedAt`: the start of the boot attempt.
- `step`: the step that runs now, with its `id` and its `startedAt`. It is `null` before the first step starts.
- `done`: each step of the attempt that ended, in the boot order, with its `id`, its `startedAt`, and its `endedAt`.

The step ids MUST be these, in the boot order: `container_engine`, `proxy`, `images`, `containers`, `credential`, `embedder`, and `runtime`. The steps `proxy` and `credential` MUST run only in `cliproxy` mode. A step ends when the next step starts. A new attempt after `failed` MUST start with an empty `done` list.

From the start of the pull of the step `images`, its `step` MUST give `progress` with `doneBytes` and `totalBytes`. `doneBytes` is the sum of the moved bytes of the pulled images, and it is 0 at the start. `totalBytes` is the sum of their sizes, or `null` until each size is known. A size that the registry manifest does not give keeps `totalBytes` at `null`. A pull through `compose pull` moves no byte figure: `doneBytes` stays 0, or keeps the last figure of an engine pull that fell back to `compose pull`.

In the phase `failed`, the body MUST give `attemptStartedAt`, `failedAt`, and `failedStep`. `failedStep` is the id of the step that ran at the fault. It is `null` for a fault before the first step, for example a model connection that is not valid.

The 503 `unavailable` body of a route that needs the runtime MUST give `details.step` beside `details.phase`. In the phase `starting`, the value is the id of the step that runs now. In the phase `failed`, it is `failedStep`. Before the first step, it is `null`.

Each time MUST be an ISO 8601 string.

#### Scenario: The first boot shows the image pull

- **GIVEN** a server in `cliproxy` mode whose boot pulls the missing images
- **WHEN** a client sends `GET /api/v1/server`
- **THEN** the body has the phase `starting`, `boot.step.id` set to `images`, and the start time of that step
- **AND** `boot.done` gives `container_engine` and `proxy`, each with its start time and its end time

#### Scenario: The pull reports its bytes

- **GIVEN** a boot whose engine socket resolves, and a pull that moved 40 MB of 120 MB
- **WHEN** a client sends `GET /api/v1/server`
- **THEN** `boot.step.progress` gives `doneBytes` 40 MB and `totalBytes` 120 MB

#### Scenario: The pull reports at its start

- **GIVEN** a boot that pulls a missing image, and registry manifests that do not answer yet
- **WHEN** a client sends `GET /api/v1/server` before the first byte moves
- **THEN** `boot.step.progress` gives `doneBytes` 0 and `totalBytes` `null`
- **AND** `totalBytes` gives the sum of the sizes after each manifest answers

#### Scenario: A drain stop shows in the server state

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `POST /api/v1/server/shutdown` with the mode `drain`
- **THEN** each `GET /api/v1/server` until the exit gives `stopping` set to `drain`, and the phase stays `ready`

#### Scenario: A signal stop shows in the server state

- **GIVEN** a server in the phase `ready`
- **WHEN** the server gets SIGTERM
- **THEN** each `GET /api/v1/server` until the exit gives `stopping` set to `now`, and a new chat turn gets 503 `draining`

#### Scenario: A failed boot gives its times and its step

- **GIVEN** a boot that fails while it starts the containers
- **WHEN** a client sends `GET /api/v1/server`
- **THEN** the body has the phase `failed`, `failedStep` set to `containers`, the start time of the attempt, and the time of the failure

#### Scenario: A fault before the first step has no step

- **GIVEN** a model connection that is not valid
- **WHEN** the server boots
- **THEN** the phase is `failed` and `failedStep` is `null`

#### Scenario: A runtime route names the step

- **GIVEN** a server whose boot runs the step `images`
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs`
- **THEN** the server answers 503 `unavailable` with `details.phase` set to `starting` and `details.step` set to `images`

#### Scenario: A new attempt starts with no done step

- **GIVEN** a server in the phase `failed`
- **WHEN** a client sends `POST /api/v1/server/boot`
- **THEN** the body has the phase `starting`, a new `boot.attemptStartedAt`, and no step of the failed attempt in `boot.done`

### Requirement: The routes group by domain and keep the Cortex path tail

The routes MUST be under `/api/v1`, in these groups:

- the server: its state, a new boot, the activity, and the stop
- the machine: the account, the agents and their models, the models of the connection, the settings, and the embedding models
- the setup of the model connection (`/api/v1/setup/connection`): the write of a direct connection, the models of a direct connection that is not saved, the provider sign-in, and the delivery of a pasted callback
- the desktop of the machine (`/api/v1/sandbox` and `/api/v1/open-directory`): the sandbox readiness of the machine, and the folder open
- the projects, the anchors (repair, relocate, prune), and the analyses (resolve, list, make)
- the attention read (`/api/v1/attention`): the work that waits for the person, over each analysis
- the paused work (`/api/v1/paused-work`): the paused work of each analysis
- one analysis `{A}` (`/api/v1/analyses/:analysisId`): the analysis itself, its output folder, and its inputs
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

These routes MUST be in the file system group: each folder list, each read of the bytes of a file, each preview, and each search of the file system. A route of a different group can read the disk for its own work, for example `POST {A}/artifacts/resolve`. No route under `/api/v1/analyses/:analysisId` gives the bytes of a file.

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

## ADDED Requirements

### Requirement: The sandbox readiness gives the download sizes

`GET /api/v1/sandbox` and `images` of `GET /api/v1/setup` MUST give `downloadBytes` with `image` and `store`: the size of the configured sandbox image from its registry manifest, and the size of the package store from its manifest. The server MUST read a size only for a part that a download must still get: a published image that the engine does not hold, and a store that is not complete. Each other part gives `null`, also a custom image. A size is `null` until it is known, and when the registry does not answer. The read of a size MUST NOT hold the answer: the first read starts it, and a later read gives it. A size that was read stays for the life of the process. A read that gave nothing starts again at most one time each minute. A profile gate MUST NOT read a size.

#### Scenario: The sizes before a download

- **GIVEN** a machine with no sandbox image and no package store
- **WHEN** a client reads the setup status, and again after the registries answer
- **THEN** the first answer gives `null` sizes with no wait, and the later answer gives the size of the image and the size of the package store

#### Scenario: A part on the machine reads no size

- **GIVEN** a machine that holds the sandbox image and a complete package store
- **WHEN** a client reads the setup status
- **THEN** each size is `null`, and the server sends no request to a registry
