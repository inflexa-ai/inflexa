## ADDED Requirements

### Requirement: The TUI asks for the chat context at its edges, which runs the pass of the Local files

The TUI MUST keep the Local files source of the project of the open analysis at parity with the files of its items. The local server runs each pass. The TUI MUST ask the server for the chat context (`GET {A}/chat-context`), which runs a pass of the source of the project of the analysis (`project-sources`), at one edge:

- when the boot store reaches `ready` with an analysis open, and again when the open analysis changes in place. The ask is de-duplicated by the analysis id, thus a repaint, a settled boot phase, or a refresh of the sidebar does not ask again.

The TUI MUST keep this ask, also with no data profile on screen, because the ask starts the pass that stages the files of the items. A pass MUST NOT wait for a transfer. The trigger of a profile waits for the sandbox gate of the server, per `local-server`. After an add, a remove, or a refresh of this client, the TUI MUST read the sidebar again. The sidebar MUST show the Local files of the project with the state of the source and of each item, and no input list of the analysis. The TUI MUST show no data profile, the same as the graphical clients.

#### Scenario: Opening a chat runs the pass

- **GIVEN** a project whose Local files source holds two items
- **WHEN** the TUI opens an analysis chat of that project with a ready runtime
- **THEN** the server runs one pass of the source, and the TUI shows the state of each item

#### Scenario: A refresh of the sidebar asks nothing again

- **GIVEN** an open analysis whose chat context the TUI asked for
- **WHEN** the sidebar reads its data again at its poll
- **THEN** the TUI does not ask for the chat context again

### Requirement: The user can refresh the Local files

The TUI MUST offer a deliberate refresh action of the Local files source: a command-palette entry, and a keybound action of the item list of the sidebar. The two surfaces MUST use one path: `POST /api/v1/projects/:projectId/sources/:sourceId/refresh`, with no hold of the transfers, because a pass does not wait for a transfer and the trigger of the profile waits for the sandbox gate of the server. The refresh runs a pass, and the pass triggers the profile when a file changed or when the profile is absent or `failed` (`project-sources`). The TUI MUST show the outcome of the pass, and MUST NOT show the state of the profile.

Each outcome MUST show as a notice and poke the live store of the sidebar. A refusal of the sandbox gate of the server (409 `conflict`) MUST show as a could-not-start notice with the line of the server. The palette entry refuses with a notice before the runtime is `ready`, or when the project has no source.

#### Scenario: A refresh stages a changed file

- **GIVEN** an item whose file changed on disk
- **WHEN** the user runs the refresh action
- **THEN** the server runs a pass, the item list shows the new counts, and the TUI shows no profile state

#### Scenario: A refresh of a project with no source

- **GIVEN** a project with no Local files source
- **WHEN** the user runs the refresh palette entry
- **THEN** the TUI shows a notice that the project has no files, and sends no request

## REMOVED Requirements

### Requirement: The local server keeps the data profile at parity, and the TUI asks at its edges

**Reason**: Requirement "The TUI asks for the chat context at its edges, which runs the pass of the Local files" replaces it.

**Migration**: See the design of the change `mandatory-project`.

### Requirement: The user can re-trigger profiling manually

**Reason**: The TUI hides the data profile (a decision of the user). Requirement "The user can refresh the Local files" replaces it.

**Migration**: See the design of the change `mandatory-project`.
