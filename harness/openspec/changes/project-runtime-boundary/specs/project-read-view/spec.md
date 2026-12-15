# Spec Delta

## Purpose

Defines what a session can read beyond its own analysis tree: each staged file
of its project and the tree of each other analysis of its project, read-only,
while each write stays in the tree of its own analysis. The outputs of another
analysis carry a marker wherever the harness gives them.

## ADDED Requirements

### Requirement: The embedder gives the read view of a session through one port

The harness SHALL get the read view of a session from the embedder port `resolveProjectView(session)`. When the person of the session can read the project, the view SHALL hold a project part: each source with its id, its display name, and its host root, the same root in each project that attaches the source. The view SHALL name each sibling with its `analysisId` and display name. The harness SHALL read and mount only what the view names.

#### Scenario: The view names the sources and the other analyses

- **GIVEN** a project `P` with the sources `src1` and `src2`, and the analyses `A` and `B`
- **AND** a person with read on `P` and on `B`
- **WHEN** the harness resolves the view of a session of that person in analysis `A`
- **THEN** the view names `src1`, `src2`, and the sibling `B`

#### Scenario: A port failure is an error value

- **WHEN** `resolveProjectView` rejects
- **THEN** a read tool gives an error result, and a sandbox creation fails its step
- **AND** the harness does not fall back to a view without the project

#### Scenario: The port is required

- **WHEN** an embedder assembles the runtime with no `resolveProjectView`
- **THEN** the assembly fails to compile, because the harness ships no default realization

### Requirement: The view holds only what the person of the session can read

The embedder SHALL compute the view for the person of the session: the owner of the thread for a turn, and the person who launched a run for a run. Without read on the project, the view SHALL hold no project part. A sibling SHALL be an analysis of the project of the session, and it SHALL be in the view only when the person can read it.

#### Scenario: A guest of one analysis sees no project files

- **GIVEN** a person with read on analysis `A` and no read on its project
- **WHEN** the harness resolves the view of a turn of that person in `A`
- **THEN** the view holds no project part, thus it names no source

#### Scenario: A sibling that the person cannot read is absent

- **GIVEN** a person with read on the project, and an analysis `B` of the project that the person cannot read
- **WHEN** the harness resolves the view of a session of that person
- **THEN** the view does not name `B`

#### Scenario: An analysis of another project is never a sibling

- **GIVEN** analysis `A` of project `P`, and analysis `C` of project `Q`
- **WHEN** the embedder resolves the view of a session in `A`
- **THEN** the view does not name `C`

### Requirement: A person enters the run of another person only with a view that contains the view of the run

The harness SHALL admit an answer of an ask, a resume, and a message from a chat thread to the run agent, from a person other than the launcher of the run, only when the view of the session of that person names each source and each sibling of the view of the run session. The harness SHALL resolve both views through the port. An entry of the launcher SHALL need no check.

#### Scenario: A guest cannot answer the ask of a wider run

- **GIVEN** a run whose launcher can read the project, and a person with read on the analysis only
- **WHEN** that person answers an ask of the run
- **THEN** the harness refuses the answer, and the run does not continue on it

#### Scenario: A member with the same view resumes the run

- **GIVEN** a paused run, and a person other than the launcher whose view names each source and each sibling of the view of the run
- **WHEN** that person resumes the run
- **THEN** the harness admits the resume

### Requirement: A refused entry into a run is a value

A refused answer or resume SHALL give a typed refusal to the host, and a refused message SHALL give an error result to the agent that sent it.

#### Scenario: A guest cannot message the run agent of a wider run

- **GIVEN** a run whose launcher can read the project, and a chat thread of a person with read on the analysis only
- **WHEN** the chat agent of that thread sends a message to the run agent
- **THEN** the chat agent gets an error result, and the run agent does not get the message

### Requirement: The view holds the whole project

The view of an analysis SHALL hold each source of the project and each other analysis of the project that the person can read, with no exclusion and no addition. The embedder SHALL give the siblings in the order of their last change, the newest first.

#### Scenario: Another analysis of the project is readable by default

- **GIVEN** analyses `A` and `C` of one project, and a person who can read both
- **WHEN** a read tool of `A` resolves `/C/runs/r1/de/work/output/de.csv`
- **THEN** it resolves against the tree of `C`, read-only

#### Scenario: A path of an analysis outside the view is out of scope

- **GIVEN** an analysis `D` of another project
- **WHEN** a read tool of `A` resolves `/D/runs/r1/de/work/output/de.csv`
- **THEN** the resolver gives `out_of_scope` before any I/O

### Requirement: The project files are readable at /project

The harness SHALL make the staged files of each source of the view readable at `/project/{sourceId}/{path in source}` in each frame: in each sandbox as one read-only mount for each source, and on the host through the read tools. `/project/...` SHALL be a canonical, frame-independent path, the same as `/{resourceId}/...`. The harness SHALL mount a source only when its directory of staged files exists. A source without that directory SHALL be absent, the same as a file in flight.

#### Scenario: A source that is not staged yet is absent

- **GIVEN** a view that names the source `src3`, whose directory of staged files does not exist yet
- **WHEN** the harness creates a sandbox
- **THEN** the sandbox has no mount at `/project/src3`, and a read tool gives `not_found` for `/project/src3/x.csv`

#### Scenario: A script and a read tool name the same byte

- **GIVEN** a staged file `raw/a.fastq` of the source `src1`
- **WHEN** a script opens `/project/src1/raw/a.fastq`, and the conversation agent reads the same path with `read_file`
- **THEN** both read the same bytes

### Requirement: A sibling tree is readable at its canonical path

The harness SHALL make the tree of each sibling of the view readable at its canonical `/{siblingId}/...` path, read-only, in each sandbox and through the read tools. A path under an analysis that the view does not name SHALL stay `out_of_scope`.

#### Scenario: A step reads the output of a sibling

- **GIVEN** a view of analysis `A` that names the sibling `B`
- **WHEN** a step of `A` reads `/B/runs/r1/de/work/output/de.csv`
- **THEN** the read gives the bytes of that file of `B`

### Requirement: Each read root is its own confinement root

A read, a listing, or a stat under `/project/{sourceId}` SHALL stay inside the staged files of that source, and under `/{siblingId}` inside the tree of that sibling, the same as under the own tree. A symlink at the end of a path, and a path whose real path leaves its root, SHALL read as `out_of_scope`. The harness SHALL refuse a source id or a sibling id that is not a safe id.

#### Scenario: A symlink in a sibling cannot reach another project

- **GIVEN** a sibling tree that holds a symlink to the staged files of a different project
- **WHEN** a read tool of `A` reads the path of the symlink
- **THEN** the tool gives `out_of_scope` and reads no byte

### Requirement: The real path of an open descriptor is checked before its use

The harness SHALL open a path without a block. On Linux, it SHALL then read the real path of the open descriptor: a real path outside the root SHALL give `out_of_scope`, and a failed read of the real path SHALL be an error of the read. After that, the harness SHALL give `not_found` unless the descriptor is a regular file for a read, a directory for a listing, or either for a stat.

#### Scenario: A directory swapped for a symlink during a read

- **GIVEN** a Linux host, and a sibling `B` whose script swaps the directory `work/d` for a symlink to another project while a read tool of `A` opens `/B/work/d/x.csv`
- **WHEN** the read tool reads the file
- **THEN** it gives `out_of_scope` and returns no byte

#### Scenario: A named pipe in a sibling does not block a read

- **GIVEN** a sibling `B` whose script made a named pipe at `work/p`
- **WHEN** a read tool of `A` reads or stats `/B/work/p`
- **THEN** the open does not wait, and the tool gives `not_found`

### Requirement: The records of the harness stay hidden under each root

A read of a path under `.sandbox/` of any root SHALL give `out_of_scope`, and each sibling mount SHALL shadow `.sandbox/` of the sibling with an empty read-only mount.

#### Scenario: The records of a sibling stay hidden

- **GIVEN** a view of analysis `A` that names the sibling `B`
- **WHEN** a read tool of `A` reads `/B/.sandbox/exec-records/x.json`, or a script of `A` lists `/B/.sandbox`
- **THEN** the read tool gives `out_of_scope`, and the script sees an empty directory

### Requirement: Writes stay in the tree of the own analysis

The mount of each source and each sibling mount SHALL be read-only. A sandbox of an analysis SHALL hold no read-write mount outside the tree of its own analysis. `write_file` and `edit_file` SHALL give `out_of_scope` for a path under `/project/...`, under a sibling tree, or under `.sandbox/` of the own tree, also when the real path of an ancestor leads there.

#### Scenario: A write into the project is refused

- **WHEN** the conversation agent of analysis `A` calls `write_file` on `/project/src1/new.csv`
- **THEN** the tool gives `out_of_scope` and writes nothing

#### Scenario: An agent cannot write the records of the harness

- **WHEN** the conversation agent of analysis `A` calls `write_file` on `/A/.sandbox/exec-records/x.json`
- **THEN** the tool gives `out_of_scope` and writes nothing

#### Scenario: A script cannot write a sibling tree

- **GIVEN** a sandbox of analysis `A` with the sibling `B` mounted
- **WHEN** a script writes `/B/runs/r1/de/work/output/x.csv`
- **THEN** the write fails with a read-only file system error

### Requirement: The harness bounds the source mounts and the sibling mounts of a sandbox

A sandbox SHALL mount at most 64 sources and at most 64 sibling trees. When the view names more of a kind, the harness SHALL keep the first 64 in the order of the view, thus the siblings with the newest change, and the project map SHALL state the count of each kind that the sandbox does not mount. The read tools SHALL resolve each source and each sibling that the view names.

#### Scenario: A large view keeps the first siblings

- **GIVEN** a view that names 70 siblings
- **WHEN** the harness builds the mounts of a sandbox
- **THEN** it mounts the first 64 siblings of the view
- **AND** the project map states that 6 siblings are not mounted in the sandbox

#### Scenario: A project with many sources keeps the first sources

- **GIVEN** a view that names 70 sources
- **WHEN** the harness builds the mounts of a sandbox
- **THEN** it mounts the first 64 sources of the view, and the project map states that 6 sources are not mounted in the sandbox

### Requirement: The agent gets the project map in its context

The harness SHALL give each agent of an analysis session a project map: each mounted source with its id and display name, each mounted sibling with its `analysisId` and display name, and the count of each other source and sibling of the view. Each name SHALL be quoted, cut to 128 characters, and free of control and bidi characters. The map SHALL ride in a message, never in the system prompt.

#### Scenario: The map names the siblings by name

- **GIVEN** a sibling `B` named `Cohort B`
- **WHEN** a step of `A` starts
- **THEN** its briefing names `/B` with the quoted name `Cohort B`, as an analysis other than `A`

#### Scenario: A name cannot carry an instruction in control characters

- **GIVEN** a source whose name holds a bidi override character and 300 characters
- **WHEN** the harness renders the project map
- **THEN** the name has no bidi character and at most 128 characters

#### Scenario: The system prompt stays constant

- **WHEN** two analyses of different projects start a step of the same agent type
- **THEN** the system prompts of the two steps are byte-identical

### Requirement: The profile of a source sees that source only

The profile of a source SHALL run under the scope of that source, with a view of that source only and no sibling. Its sandbox SHALL mount that source read-only at `/project/{sourceId}`, and its root at `/{sourceId}`. Its one read-write mount and its host write root SHALL be in that root, and the deletion of its scratch SHALL remove only that root.

#### Scenario: The profiler cannot write the staged files

- **GIVEN** the sandbox of the profile of the source `src1`
- **WHEN** a script writes `/project/src1/x.csv`, or `write_file` writes there
- **THEN** the write fails, and the staged file stays

#### Scenario: The profiler of one source does not see another source

- **GIVEN** a project with the sources `src1` and `src2`
- **WHEN** the profiler of `src1` lists `/project`
- **THEN** it sees `src1` only

#### Scenario: Two source profiles keep their scratch apart

- **GIVEN** the profiles of `src1` and `src2` that run at the same time
- **WHEN** the profile of `src1` completes and deletes its scratch
- **THEN** the scratch of the profile of `src2` stays

### Requirement: The root of a source profile comes from the view

The embedder SHALL give the view of a session of a source scope from its own state, with no check of a person: a project part with the source of the scope and its root, and no sibling. The host root of that session SHALL be `{root of the source}/profile`, from the project part of the view. The harness SHALL NOT give a source id to the workspace-root resolver of the embedder, because that resolver gives one root for each analysis.

#### Scenario: Two source profiles have two roots

- **GIVEN** the profiles of the sources `src1` and `src2`
- **WHEN** the harness resolves the host root of each session
- **THEN** the roots are `{root of src1}/profile` and `{root of src2}/profile`, and the resolver of the embedder gets no call with a source id

### Requirement: The id project is reserved

The harness SHALL refuse the id `project` as an analysis id and as a source id where it takes a session from a host (the open of a chat turn, the launch of a run, and the trigger of a profile), because `/project` is the root of the project files, and a source profile mounts its tree at `/{sourceId}`. Where it takes a view, the harness SHALL drop with a warning each sibling whose id is the own analysis or `project`, each duplicate sibling, and each duplicate source.

#### Scenario: An analysis named project is refused

- **WHEN** a host opens a chat turn with a `Scope` whose analysis id is `project`
- **THEN** the harness refuses the turn, and no tool resolves `/project` as the tree of that analysis

#### Scenario: A view that names the own analysis as a sibling

- **GIVEN** a view of analysis `A` that names `A` and `B` as siblings
- **WHEN** the harness builds the mounts of a sandbox of `A`
- **THEN** it mounts `B` only, and it logs a warning for `A`

### Requirement: The project map is bounded

The project map SHALL name at most the sources and the siblings that a sandbox mounts, and SHALL give the count of the others.

#### Scenario: A view with many siblings keeps the map small

- **GIVEN** a view that names 500 siblings
- **WHEN** a step starts
- **THEN** its briefing names 64 siblings and states that 436 siblings are not in the map

### Requirement: On macOS no symlink below a root is followed

On macOS, the harness SHALL open the real path of the root joined with the relative path with a flag that refuses each symlink on the path, and a refusal SHALL give `out_of_scope`. A listing SHALL read the entries through the open descriptor.

#### Scenario: A directory swapped for a symlink on macOS

- **GIVEN** a macOS host, and a script that swaps the directory `work/d` of the own tree for a symlink to the home directory of the user while a read tool opens `/A/work/d/x.csv`
- **WHEN** the read tool reads the file
- **THEN** it gives `out_of_scope` and returns no byte

### Requirement: A source scope names a source that the embedder holds

The port SHALL reject a source scope whose source the embedder does not hold staged. The trigger of a profile SHALL resolve that view before its claim, and a rejection SHALL be a refusal of the trigger.

#### Scenario: A source scope with an unknown source

- **GIVEN** a source scope whose source the embedder does not hold
- **WHEN** a trigger of its profile resolves the view
- **THEN** the port rejects it, and the harness makes no profile tree and no ledger row

### Requirement: An output of another analysis carries a marker

Each tool result that names a path under a sibling root (a read, a listing, a grep hit, and a stat), and each entry of a file reference part with such a path, SHALL carry `fromAnalysis: { analysisId, name }`, with the name cleaned the same as in the project map. A path under the own tree or under `/project` SHALL carry none. A sibling tree SHALL never be editable.

#### Scenario: A read of another analysis is marked

- **GIVEN** a sibling `B` named `Cohort B` of analysis `A`
- **WHEN** the conversation agent of `A` reads `/B/runs/r1/de/work/output/de.csv`
- **THEN** the result carries `fromAnalysis: { analysisId: "B", name: "Cohort B" }`

#### Scenario: A file reference of another analysis is marked for the host

- **WHEN** the conversation agent of `A` shows `/B/reports/r1/report.html` to the person
- **THEN** the entry of the file reference part carries the `fromAnalysis` of `B`

#### Scenario: An own file carries no marker

- **WHEN** the conversation agent of `A` reads `/A/runs/r2/qc/work/output/qc.csv`
- **THEN** the result carries no `fromAnalysis`

### Requirement: The agent asks the person when the base of the work is not clear

The prompts of the conversation agent, the planner, and the run agent SHALL state that some work builds on another analysis and some work must start fresh, and that the agent asks when the task does not settle which: the conversation agent asks the person, and a planner or a step agent asks its parent.

#### Scenario: A plan that can reuse another analysis

- **GIVEN** a sibling `B` with a completed differential expression of the same samples, and a request in `A` that does not say whether to build on it
- **WHEN** the conversation agent of `A` plans the work
- **THEN** it asks the person whether to build on `B` or to start fresh, before it starts the planner

### Requirement: One component decides each host read

Each host read of a path that an agent or a person names SHALL go through one component of the harness, `ReadAccess`, with the session of that agent or person: a read, a listing, a grep, a stat, a hit of `workspace_search`, a file reference of a display tool, a read of a report tool or a script tool (a script tool reads through the read tools), the reconcile of a step, and each preview of a file or a report that a host serves.

#### Scenario: A report preview of a path outside the view is refused

- **GIVEN** a report of analysis `A` that names a figure of an analysis `D` of another project
- **WHEN** a host previews the report for a person through `ReadAccess`
- **THEN** the figure gives `out_of_scope`, and the preview holds no byte of it

#### Scenario: A file preview obeys the cut to the person

- **GIVEN** a person with read on analysis `A` and no read on its project
- **WHEN** a host previews `/project/src1/raw/a.fastq` for that person through `ReadAccess`
- **THEN** the preview gives `out_of_scope`

#### Scenario: A search hit outside the view is dropped

- **GIVEN** a search hit whose path is under an analysis that the view does not name
- **WHEN** `workspace_search` returns its hits
- **THEN** the hit is not in the result

### Requirement: The access component alone holds the rules of a read

`ReadAccess` SHALL hold the roots of the view, the confinement rule of each root, the hidden `.sandbox/`, and the marker. It SHALL give a typed result for each decision and SHALL log each refusal with the user, the ids of the scope, the agent, the root, and the path, never with the credential of the session. No other module of the harness SHALL open for a read a path that an agent or a person names.

#### Scenario: A refusal is in the log

- **WHEN** `ReadAccess` refuses a read
- **THEN** one log record names the user, the ids of the scope, the agent, the root, the path, and the reason, and it holds no credential

### Requirement: A test of the module graph keeps the access component complete

A test of the module graph SHALL hold the list of the modules that can import a read function of `node:fs`, each with its reason, and SHALL fail for each module outside that list.

#### Scenario: A new direct read fails the build

- **GIVEN** a new module of the harness that imports a read function of `node:fs`, and that is not in the list of the test
- **WHEN** the test of the module graph runs
- **THEN** it fails and names that module, thus a reviewer decides whether the module reads a path that an agent or a person names
