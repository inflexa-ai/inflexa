# launch-dir-listing Specification

## Purpose

Define the read-only, CLI-injected conversation-agent tool that enumerates candidate input files in an analysis's anchor/launch folder — the folder the user launched `inflexa` in. It reuses the staging walk's noise-directory rules and marks which files are already registered inputs, so the agent can surface files that exist on disk but are not yet staged, without the harness learning anything host-specific.

## Requirements

### Requirement: List candidate input files in the analysis's launch folder

The system SHALL provide a read-only conversation-agent tool, injected by the CLI into the harness through the existing `hostTools` option (alongside `run_inflexa`), that enumerates candidate input files under the analysis's resolved anchor/launch folder — the directory the user launched `inflexa` in. For each file it SHALL return the path relative to the anchor and the file size. It SHALL reuse the noise-directory exclusions of the walk of a folder item (`project-sources`), with no regard to case on win32, so `.git`, `.inflexa`, `node_modules`, `__pycache__`, and the other ignored names are never enumerated. The tool SHALL be read-only: it SHALL create, modify, or delete nothing, SHALL add no item, and SHALL write no anchor row: no sighting heartbeat, and no correction of the cached path. The walk SHALL run off the event loop, with a fixed count of `lstat` calls in flight and no queued call for each other entry of a folder, so a large or hung launch folder neither stops the other requests of the local server nor fills its thread pool.

The tool SHALL list only the cached path of the anchor, and only when that path holds the marker of the anchor. It SHALL NOT search for a moved folder, and SHALL give `no_anchor` for the cached path of an anchor whose check failed. It SHALL walk the real path of that folder, and SHALL give `no_anchor` when `.inflexa` or `.inflexa/id` of the folder is a symbolic link or a junction. The check of the cached path and of its marker SHALL end within the deadline of a marker read, else the tool SHALL give `no_anchor`. A marker read SHALL take at most 4096 bytes, and a longer marker SHALL fail the check. The walk SHALL stay inside the folder: it SHALL follow no symbolic link and no junction, and SHALL list no file that a link names. The walk SHALL visit at most 10 000 entries. When it reaches the limit, also at an exact count, it SHALL stop, and the result SHALL carry `truncated: true`. The size of a file SHALL come from the `lstat` of the walk.

The tool SHALL indicate, per returned file, whether it is already in the Local files of the project of the analysis (the file is a file item, or it is under a folder item, by real path), so the agent can distinguish files that still need an add through `manage_sources` from files already in the source and avoid re-offering them.

#### Scenario: Lists data files under the anchor folder

- **WHEN** the agent invokes the tool for an analysis anchored at a folder containing data files
- **THEN** the tool returns those files with their anchor-relative paths and sizes

#### Scenario: Noise directories are never enumerated

- **GIVEN** an anchor folder containing `.git/`, `.inflexa/`, and `node_modules/` alongside data files
- **WHEN** the tool runs
- **THEN** only the data files are returned and none of the ignored directories are enumerated

#### Scenario: Unstaged files are surfaced and marked

- **GIVEN** an anchor folder holding a file that is in no item of the project and another that is in a folder item of the project
- **WHEN** the tool runs
- **THEN** both files are returned
- **AND** each is marked with whether it is already in a source of the project

#### Scenario: The tool mutates nothing

- **WHEN** the tool runs for any analysis
- **THEN** no file is created, modified, or deleted, no `sources` or `source_items` row is written, and the `last_seen` of the anchor is unchanged

#### Scenario: A moved folder gives no_anchor and keeps its cached path

- **GIVEN** an anchor folder that moved to the working folder of the server
- **WHEN** the tool runs
- **THEN** the tool gives `no_anchor`, and the cached path of the anchor is unchanged

#### Scenario: A link out of the launch folder lists nothing

- **GIVEN** an anchor folder with `ext`, a symbolic link (a junction on win32) to a folder outside it, and `linked.csv`, a symbolic link to a file outside it
- **WHEN** the tool runs
- **THEN** no file of the outside folder is returned, and `linked.csv` is not returned

#### Scenario: A failed marker check lists no path

- **GIVEN** an analysis whose anchor folder lost its marker
- **WHEN** the tool runs
- **THEN** the tool gives `no_anchor`, and lists no file of the cached path

#### Scenario: A linked marker lists nothing

- **GIVEN** an anchor folder whose `.inflexa` is a symbolic link to the `.inflexa` of the analysis
- **WHEN** the tool runs
- **THEN** the tool gives `no_anchor`

#### Scenario: A wide folder stays in its bound

- **GIVEN** an anchor folder with more entries than the entry limit
- **WHEN** the tool runs
- **THEN** at most 16 `lstat` calls are in flight at one time, the walk visits no entry and reads no folder past the limit, and the result carries `truncated: true`

### Requirement: list_launch_dir explicitly declines a call detail

`list_launch_dir` SHALL declare `describeCall: "none"`. Its input schema is empty — the folder it lists is resolved from the analysis's anchor inside `execute`, not supplied by the caller — so every call is identical and no detail can distinguish one from another.

The declaration SHALL be explicit rather than an omission. Under the harness's tool-definition contract a tool must make the decision, and an explicit decline records that this tool's calls are genuinely indistinguishable, rather than leaving a reader to wonder whether the hook was forgotten.

The tool SHALL NOT declare a constant detail naming the launch folder or restating its own purpose. The surface rendering a call already prints the tool's name, so a constant would add a second copy of it and imply a variation that does not exist.

#### Scenario: The tool declares the decline and packages no hook

- **GIVEN** the `list_launch_dir` tool definition
- **WHEN** the tool is constructed
- **THEN** construction succeeds and the packaged tool exposes no `describeCall`

#### Scenario: Its calls render exactly as they do without a hook

- **GIVEN** a `list_launch_dir` call
- **WHEN** its tool-call events are emitted
- **THEN** they carry no detail, and the call renders as the tool name alone

### Requirement: list_launch_dir declares that it shows no value

`list_launch_dir` MUST declare `view: "none"`. Thus no call of the tool shows an input, a result, or an error value. A refused call still shows the refusal text, because the call policy writes that text for each tool.

The declaration MUST be explicit, as the `describeCall` decision is. The tool-definition contract of the harness makes the decision required, and an explicit `"none"` records that the tool shows nothing.

#### Scenario: The tool declares none and packages no view

- **GIVEN** the `list_launch_dir` tool definition
- **WHEN** the tool is constructed
- **THEN** construction succeeds, and the packaged tool has no `view` key
