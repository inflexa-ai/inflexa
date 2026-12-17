## MODIFIED Requirements

### Requirement: Phase-1 commands run in-app over shared cores

The palette SHALL ship the command set that needs no chat swap: Settings (embed the existing config screen as a dialog), Change theme (apply `setTheme` and persist via `writeConfig`), Open output folder (ask the local server to make sure that the output folder of the current analysis exists, then reveal the path that the server gives with the reveal of `artifact-open`, which on Windows and WSL only shows the path — the route that `inflexa open` uses), Show status (render the context description that the resolve route of the server gives for the chat's working directory, in a results dialog), List analyses (render the analyses that the server lists, in a results dialog), New project (a prompt dialog that makes the project through the server, with `Str256` validation at the boundary), and Quit (`ctx.quit()`). These commands SHALL reach the state of the analyses through the same routes of the local server that the matching text commands use, never through the database or a module that holds state, and SHALL surface results via dialogs or `ctx.notify`, never stdout.

#### Scenario: Open output folder reuses the core

- **WHEN** "Open output folder" runs with an analysis open
- **THEN** the server makes sure that the folder exists and gives its path, the TUI reveals that path, and a notice names it — the same route that the `inflexa open` command uses

#### Scenario: Read-only result renders in a dialog

- **WHEN** "List analyses" runs
- **THEN** the analyses that the server lists render in a dialog, not to stdout

#### Scenario: New project over the shared core

- **WHEN** "New project" is submitted with a valid name
- **THEN** the server makes the project and the outcome is shown via `ctx.notify`

#### Scenario: Open output folder disabled without an analysis

- **WHEN** no analysis is open in the chat
- **THEN** "Open output folder" is not offered (its `enabled` returns false)

#### Scenario: Empty results render an empty state

- **WHEN** "List analyses" runs and there are no analyses
- **THEN** the results dialog shows an empty-state message, not a blank list
