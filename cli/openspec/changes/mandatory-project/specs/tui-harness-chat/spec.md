## ADDED Requirements

### Requirement: The local server keeps the profiles of the sources at parity, and the TUI asks at its edges

The TUI MUST keep the profiles of the sources of the project of the open analysis at parity with the files of those sources. The local server runs each pass. The TUI MUST ask the server for the chat context (`GET {A}/chat-context`), which runs a pass of each source of the project of the analysis (`project-sources`), at one edge:

- when the boot store reaches `ready` with an analysis open, and again when the open analysis changes in place. The ask is de-duplicated by the analysis id, thus a repaint or a settled boot phase does not ask again.

A settled profile of a source MUST NOT start an ask, because the ask runs a pass of each source of the project, and a pass has nothing to stage for a profile that settled. The sidebar reads the settled state at its next poll.

A pass MUST NOT wait for a transfer. The trigger of a profile waits for the sandbox gate of the server, per `local-server`. After an attach, a detach, or a refresh of this client, the TUI MUST read the sidebar again. The sidebar MUST show each source of the project with its state and the state of its profile, and no input list of the analysis.

#### Scenario: Opening a chat runs the passes

- **GIVEN** a project with two sources
- **WHEN** the TUI opens an analysis chat of that project with a ready runtime
- **THEN** the server runs one pass of each source, and the TUI shows the state of each

#### Scenario: A settled profile runs no pass

- **GIVEN** a profile of a source that the sidebar saw `running`
- **WHEN** it reaches `completed`
- **THEN** the TUI does not ask for the chat context, and the sidebar shows `completed` at its next poll

### Requirement: The user can re-profile a source manually

The TUI MUST offer a deliberate re-profile action: a command-palette entry, and a keybound action inside the details dialog of a source (per `sidebar-live`). The two surfaces MUST use one path: `POST /api/v1/projects/:projectId/sources/:sourceId/refresh`, with no hold of the transfers, because a pass does not wait for a transfer and the trigger of the profile waits for the sandbox gate of the server. The refresh runs a pass, and the pass triggers the profile when a file changed or when the profile is absent or `failed` (`project-sources`). A `running` profile gives the outcome `requested` of the harness, and the TUI shows it as a notice.

Each outcome MUST show as a notice and poke the live store of the sidebar. A refusal of the sandbox gate of the server (409 `conflict`) MUST show as a could-not-start notice with the line of the server. The palette entry refuses with a notice before the runtime is `ready`, or when the project has no source.

#### Scenario: Re-profile retries a failed profile

- **GIVEN** a source whose profile is `failed`
- **WHEN** the user runs the re-profile action on it
- **THEN** the server runs a pass and starts the profile of the source again

#### Scenario: Re-profile of an unchanged source

- **GIVEN** a source with a completed profile and no change on disk
- **WHEN** the user runs the re-profile action on it
- **THEN** the server runs a pass, starts no profile, and the TUI shows that the profile is current

#### Scenario: Re-profile during a profile

- **GIVEN** a source whose profile runs
- **WHEN** the user runs the re-profile action on it
- **THEN** the TUI shows that the profile runs again after the current one

## REMOVED Requirements

### Requirement: The local server keeps the data profile at parity, and the TUI asks at its edges

**Reason**: Requirement "The local server keeps the profiles of the sources at parity, and the TUI asks at its edges" replaces it.

**Migration**: See the design of the change `mandatory-project`.

### Requirement: The user can re-trigger profiling manually

**Reason**: Requirement "The user can re-profile a source manually" replaces it.

**Migration**: See the design of the change `mandatory-project`.
