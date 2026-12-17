## MODIFIED Requirements

### Requirement: inflexa new creates and opens an analysis

The system SHALL register `inflexa new [name] [paths...] [--project <p>]` that validates/prompts the name as a `Str256`, resolves each path against the working folder of the command, and asks the local server to create the analysis at cwd with that name, those absolute paths as items of the Local files source of its project, and the project (by id or name). It SHALL print the resolved workspace root, then open chat. There SHALL be no `--output` flag — the workspace location is the anchor-derived rule, not a setting. The action lives in `src/tui/app.launch.tsx` as `launchNew`.

#### Scenario: Create with name and inputs

- **WHEN** `inflexa new "Batch 42" ./data` runs
- **THEN** an analysis is created, `./data` becomes an item of the Local files source of its project, its workspace root path is printed, and chat opens

#### Scenario: Missing name is prompted

- **WHEN** `inflexa new` runs with no name
- **THEN** it prompts for a name, re-asking until a valid `Str256` is given, before creating the analysis

#### Scenario: Non-writable folder is refused with an actionable message

- **WHEN** `inflexa new` runs in a folder the process cannot write to
- **THEN** the command exits with the creation error's actionable message and no analysis exists



### Requirement: inflexa open opens the output directory

The system SHALL register `inflexa open <id|name>` that resolves the analysis through the local server, asks the server for its workspace root (the server creates the folder when it is absent), and then, in the process of the command, reveals the path with the reveal of `artifact-open` and prints it, because the opener of macOS launches a package folder. On Windows and WSL the reveal only prints the path. The revealed directory is the analysis's single tree — run artifacts, reports, and provenance exports — not a provenance-only side location. The sources of the project stay in their own folders.

Every surface that opens the workspace — the `inflexa open` command and the TUI palette's equivalent — SHALL print a `workspace_unavailable` error's `message` verbatim. That message already names the folder, the reason, and the remedy; reducing it to its `type` tells the user nothing they can act on.

#### Scenario: Open the workspace root

- **WHEN** `inflexa open <ref>` runs for an existing analysis
- **THEN** its workspace root is created if needed, the path is printed, and the reveal of the OS is invoked

#### Scenario: Run artifacts are inside the opened directory

- **GIVEN** an analysis with a completed run
- **WHEN** `inflexa open <ref>` runs
- **THEN** the opened directory contains that run's artifacts under `runs/<runId>/…`

#### Scenario: An unusable workspace explains itself on every surface

- **GIVEN** an analysis whose anchor folder is missing or not writable
- **WHEN** the workspace is opened from the CLI or from the TUI command palette
- **THEN** the printed error names the folder and the remedy, not just an error type
