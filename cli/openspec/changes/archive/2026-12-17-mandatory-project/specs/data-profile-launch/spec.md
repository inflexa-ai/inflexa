## ADDED Requirements

### Requirement: A profile of a source starts only on a deliberate action

The command `inflexa source refresh` MUST be the text command that profiles the Local files of a project: the Local files source of the project of its folder, or of the project that `--project` names. The command is a client of the local server. It asks the server for a refresh of that source, and the server runs a pass of the source and triggers its profile in its own runtime when the pass changed a file or when the profile is absent or `failed` (`project-sources`). The command `inflexa profile` MUST be absent.

A pass of a source and a trigger of a profile workflow MUST occur only on a deliberate action. They MUST occur only in a process that runs the harness runtime. These are the deliberate actions:

- this command
- the add or the remove of an item, from a route, or the add from the `manage_sources` tool of the agent inside a turn
- a refresh of a source from a route, the TUI, or Flamme
- the open of an analysis chat in the TUI, whose chat-context read runs a pass of the source of its project

A trigger that the start sweep arms for a pending mark continues the deliberate action whose pass set the mark before a stop (`project-sources`, "A pending profile survives a stop"). It is not a new action.

The runtime boot MUST belong to the local server, which boots at its own start. A flow that resolves to no analysis chat MUST stay free of staging writes and workflow triggers. Such flows are bare `inflexa` that resolves to nothing, the welcome screen, the `--status` views, and `inflexa ls` or `status`. Such a flow is a client, and a client that finds no server starts one. Thus the flow can start the local server and with it the runtime.

#### Scenario: No-analysis flows stay side-effect free

- **WHEN** the user runs bare `inflexa` and it resolves to no analysis (welcome/no-op path)
- **THEN** no workspace tree is created, no files are staged, and no workflow is triggered

#### Scenario: A client that starts the server stages nothing

- **GIVEN** no local server runs
- **WHEN** the user runs `inflexa ls`
- **THEN** the command starts the local server, whose start boots the runtime
- **AND** no file is staged, and no workflow is triggered except the profile of a source whose pending mark an earlier pass set

#### Scenario: Opening an analysis chat runs a pass of the source of its project

- **WHEN** the TUI opens an analysis chat of a project whose Local files source was never profiled
- **THEN** the local server runs a pass of that source and triggers its profile (non-blocking), per `tui-harness-chat`

#### Scenario: A pass with no change triggers nothing

- **WHEN** the TUI opens an analysis chat of a project whose source did not change since its completed profile
- **THEN** no file is linked or copied, and no workflow is triggered

#### Scenario: The command profiles the sources of the project

- **WHEN** the user runs `inflexa source refresh` in a folder whose project has a Local files source that was never profiled
- **THEN** the local server runs a pass of the source and triggers its profile in its runtime

## MODIFIED Requirements

### Requirement: Trigger outcomes are surfaced distinctly

`inflexa source refresh` SHALL map each outcome of the refresh of a source — the profile started, the profile runs again after the current one (`requested`), the profile completed at once (a source with no staged file), no change (the pass changed no file and the profile is completed), failed — to a distinct user-facing message for that source. A failed refresh SHALL surface the underlying reason, never a silent exit.

#### Scenario: Concurrent second launch

- **WHEN** `inflexa source refresh` runs while the profile of the same source is running
- **THEN** the user is told that the profile runs again after the current one, and no second workflow of that source runs at the same time

### Requirement: Missing prerequisites yield actionable errors

`inflexa source refresh` MUST fail with an error that names the missing prerequisite and its remedy, each time a prerequisite is unavailable. A raw connection error MUST NOT be the form that the user sees. The checks of the prerequisites of a sandbox MUST run before the trigger of the profile. A pass needs no sandbox (`project-sources`).

The server checks the prerequisites of a sandbox before each trigger of the profile of a source, per `local-server`:

- no catalog transfer that merges into the store, and no live transfer of a part that is not complete
- a sandbox image in the engine
- a package store that is present and complete
- no recorded failure of the composition of the farm of the source

The remedies are `inflexa sandbox pull` or the build of a custom image, and `inflexa store download`. A refusal gives 409 `conflict` with the line of the gate, and the command prints it. The command itself does no check of the machine.

The prerequisites of the runtime are the prerequisites of the boot of the local server:

- Postgres that is not provisioned or does not run. A stack that is not provisioned is the setup step `postgres`. The remedy is the setup flow.
- A local proxy that does not answer. The remedy is to start or configure the proxy.
- A provider login that is absent or dead. An absent login is the setup step `connection`. The remedy is `inflexa up` in a terminal.
- An embedder that does not resolve or fails its boot probe. An embedder that does not resolve is the setup step `embedding`. The remedy is `inflexa setup --embeddings`, or the top-level `embedding` config key.

In api-key mode the embedder connects directly to an OpenAI-compatible endpoint, apart from the chat proxy. The vector index of the profile cannot run without an embedder, and it would fail after the sandbox run spent its work. A missing setup step gives the phase `setup_required`, whose unavailable answer names the missing steps. Each other fault gives a boot error of the server, which MUST name the prerequisite and its remedy. The server status, the TUI, and the server log show it. While the runtime is not ready, the command MUST refuse with the unavailable answer of the server, before any staging or trigger.

#### Scenario: Unprovisioned Postgres

- **WHEN** `inflexa source refresh` runs before setup has provisioned Postgres
- **THEN** the local server is in the phase `setup_required` with `postgres` missing, and its unavailable answer names the step
- **AND** the command refuses with the unavailable answer of the server, and nothing is staged

#### Scenario: Missing sandbox image

- **WHEN** the container engine has no sandbox-base image and `inflexa source refresh` runs for a source with files
- **THEN** the server refuses the profile with 409 `conflict`, and the command prints the line that names the image and how to get it
- **AND** no profile starts

#### Scenario: Unconfigured or broken embedder blocks before any work

- **WHEN** the local server boots with `embedding.mode = "off"`, an incomplete embedding config, or an embedder that fails its probe embedding
- **THEN** for `off` or an incomplete config, the local server is in the phase `setup_required` with `embedding` missing, and its unavailable answer names the step
- **AND** for an embedder that fails its probe embedding, the boot error names the `embedding` config key and the remedial setup command
- **AND** `inflexa source refresh` refuses before staging or triggering anything

### Requirement: Profile run state is observable

The system SHALL let the user observe the state of the profile of each source of a project (at minimum:
running, completed, failed — including a run resumed by DBOS recovery from a previous
session) sourced from the harness ledger, in the source view of the commands (`inflexa source ls`, `inflexa source refresh`), so the fire-and-forget trigger is not a
black hole. The TUI SHALL NOT show it: the TUI hides the data profile, the same as the graphical clients.

#### Scenario: Run completes after the trigger returns

- **WHEN** the user runs `inflexa source ls` after a completed profile of a source
- **THEN** the state of that source reflects completion sourced from the harness ledger

#### Scenario: Recovered run is visible

- **WHEN** a previous session crashed mid-profile and the runtime has booted again
- **THEN** the resumed run's state is visible rather than appearing as a fresh or lost run

### Requirement: The command follows the profile of the local server to its terminal state

While waiting, `inflexa source refresh` SHALL show live progress for each source that it refreshed — at minimum the
state of the pass (`staging` with its progress), the profile state (waiting for the run to start, or profiling), plus the elapsed time —
from a read of the source view of the local server at a fixed interval. When the
profile of each such source reaches a terminal state, or its refresh triggered no profile, the command SHALL report it and exit on its own.

The pass and the profile run in the local server, not in the process of the
command. Thus Ctrl+C, and a read of the source view that fails, SHALL end only the
wait: the command SHALL exit with the reason, and the pass and the profile SHALL continue in the
server.

#### Scenario: Completed run ends the command

- **WHEN** the profile of each refreshed source reaches `completed` while the command is waiting
- **THEN** the command reports completion and the process exits without user input

#### Scenario: A lost server ends only the wait

- **WHEN** a read of the source view fails while the command is waiting
- **THEN** the command exits with the reason of the failed read
- **AND** the profile continues in the local server, and `inflexa source ls` shows its state later

## REMOVED Requirements

### Requirement: Staging precedes the trigger and the summary of the manifest rides to it

**Reason**: The CLI stages the sources of a project and triggers the profile of a source (`project-sources`). The trigger of a source takes no manifest summary.

**Migration**: None. The existing analysis profiles stay readable as the fallback of the harness.

### Requirement: The headless checks re-profile on a recorded input mutation, not on a comparison

**Reason**: A pass of a source compares the version tag of each file with its record, and a pass that changed a file triggers the profile of the source (`project-sources`). No input mutation of an analysis exists.

**Migration**: None.

### Requirement: Data-profile launch is a deliberate action

**Reason**: Requirement "A profile of a source starts only on a deliberate action" replaces it.

**Migration**: See the design of the change `mandatory-project`.
