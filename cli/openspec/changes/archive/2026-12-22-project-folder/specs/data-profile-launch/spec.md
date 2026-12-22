## MODIFIED Requirements

### Requirement: A profile of a source starts only on a deliberate action

The command `inflexa source refresh` MUST be the text command that profiles the Local files of a project: the Local files source of the project of its folder, or of the project that `--project` names. The command is a client of the local server. It asks the server for a refresh of that source, and the server runs a pass of the source and triggers its profile in its own runtime when the pass changed a file or when the profile is absent or `failed` (`project-sources`). The command `inflexa profile` MUST be absent.

A pass of a source MUST occur only on a deliberate action. A trigger of a profile workflow MUST occur only after this command, a refresh, or a message of a person (`project-sources`, "A pending profile waits for a message of a person"). The two MUST occur only in a process that runs the harness runtime. These are the deliberate actions that run a pass:

- this command
- the add or the remove of an item, from a route, or the add from the `manage_sources` tool of the agent inside a turn
- a refresh of a source from a route, the TUI, or Flamme
- the open of an analysis chat in the TUI, whose chat-context read runs a pass of the source of its project

The runtime boot MUST belong to the local server, which boots at its own start. A flow that resolves to no analysis chat MUST stay free of staging writes and workflow triggers. Such flows are bare `inflexa` that resolves to nothing, the welcome screen, the `--status` views, and `inflexa ls` or `status`. Such a flow is a client, and a client that finds no server starts one. Thus the flow can start the local server and with it the runtime.

#### Scenario: No-analysis flows stay side-effect free

- **WHEN** the user runs bare `inflexa` and it resolves to no analysis (welcome/no-op path)
- **THEN** no workspace tree is created, no files are staged, and no workflow is triggered

#### Scenario: A client that starts the server stages nothing

- **GIVEN** no local server runs
- **WHEN** the user runs `inflexa ls`
- **THEN** the command starts the local server, whose start boots the runtime
- **AND** no file is staged, and no workflow is triggered

#### Scenario: Opening an analysis chat runs a pass of the source of its project

- **WHEN** the TUI opens an analysis chat of a project whose Local files source was never profiled
- **THEN** the local server runs a pass of that source, per `tui-harness-chat`, and no profile starts before a message of the person

#### Scenario: A pass with no change triggers nothing

- **WHEN** the TUI opens an analysis chat of a project whose source did not change since its completed profile
- **THEN** no file is linked or copied, and no workflow is triggered

#### Scenario: The command profiles the sources of the project

- **WHEN** the user runs `inflexa source refresh` in a folder whose project has a Local files source that was never profiled
- **THEN** the local server runs a pass of the source and triggers its profile in its runtime
