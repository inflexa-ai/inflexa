# project-read-view Specification

## Purpose
Defines what a session can read beyond its own analysis tree: each staged file
of its project and the tree of each other analysis of its project, read-only,
while each write stays in the tree of its own analysis. The outputs of another
analysis carry a marker wherever the harness gives them.

## Requirements

### Requirement: The embedder gives the read view of a session through one port

The harness SHALL get the read view of a session from the embedder port `resolveProjectView(session, ask?)`. The view SHALL hold a required `project` part: each index root with its `indexRootId`, its name, and its host root. The view SHALL list the newest 50 other analyses of the project, and each asked analysis of the project. Each analysis of the project is readable. The harness SHALL read and mount only what the view names.

#### Scenario: The view names the index roots and the other analyses

- **GIVEN** a project `P` with the index roots `ir1` and `ir2`, and the analyses `A` and `B`
- **WHEN** the harness resolves the view of a session in analysis `A`
- **THEN** the view names `ir1`, `ir2`, and the sibling `B`

#### Scenario: An asked analysis of the project is named

- **GIVEN** an analysis `C` of the project that the person can read, and that the list does not name
- **WHEN** the harness resolves the view with `ask.analysisIds: ["C"]`
- **THEN** the view names `C` with its name

#### Scenario: An asked analysis of another project is not named

- **GIVEN** an analysis `D` of another project
- **WHEN** the harness resolves the view with `ask.analysisIds: ["D"]`
- **THEN** the view does not name `D`

#### Scenario: A port failure is an error value

- **WHEN** `resolveProjectView` rejects
- **THEN** a read tool gives an error result, and a sandbox creation fails its step
- **AND** the harness does not fall back to a view without the project

#### Scenario: The port is required

- **WHEN** an embedder assembles the runtime with no `resolveProjectView`
- **THEN** the assembly fails to compile, because the harness ships no default realization

### Requirement: The view holds only analyses and index roots of the project

The embedder SHALL compute the view for the project of the session. A sibling SHALL be an analysis of the project of the session.

#### Scenario: An analysis of another project is never a sibling

- **GIVEN** analysis `A` of project `P`, and analysis `C` of project `Q`
- **WHEN** the embedder resolves the view of a session in `A`
- **THEN** the view does not name `C`

### Requirement: Only the launcher answers the asks of a run and resumes it

The harness SHALL admit an answer of an ask of a run and a resume of a run only from the person who launched the run: the `identity.user` of the session of the person SHALL equal the `identity.user` of the run session. `runs.answerAsk` SHALL take the session of the person.

#### Scenario: Another person cannot answer the ask of a run

- **GIVEN** a run that one person launched, and a second person with the same view
- **WHEN** the second person answers an ask of the run
- **THEN** the harness refuses the answer, and the run does not continue on it

#### Scenario: Another person cannot resume a run

- **GIVEN** a paused run that one person launched
- **WHEN** a second person resumes the run
- **THEN** the harness refuses the resume, and the run stays paused

#### Scenario: The launcher answers and resumes

- **GIVEN** a paused run with an open ask
- **WHEN** the launcher answers the ask and resumes the run
- **THEN** the harness admits both

### Requirement: A refused entry into a run is a value

A refused answer or resume SHALL give a typed refusal to the host.

#### Scenario: The refusal of an answer

- **WHEN** a person who did not launch the run answers its open ask
- **THEN** the host gets the kind `refused`, and the ask stays open

#### Scenario: The refusal of a resume

- **WHEN** a person who did not start the work resumes it
- **THEN** the host gets the kind `refused` with the cause `other_person`, the id of the person who started it, and a reason
- **AND** a renewal of the credential that the host refuses gives the kind `refused` with the cause `renewal_refused` and the reason of the host

### Requirement: The view holds the whole project

The view of an analysis SHALL hold each index root of the project, and every other analysis of the project is readable, with no exclusion and no addition. The embedder SHALL list the siblings in the order of their last change, the newest first.

#### Scenario: Another analysis of the project is readable by default

- **GIVEN** analyses `A` and `C` of one project
- **WHEN** a read tool of `A` resolves `/C/runs/r1/de/work/output/de.csv`
- **THEN** it resolves against the tree of `C`, read-only

#### Scenario: An analysis past the list is readable

- **GIVEN** a view whose list does not name the analysis `C` of the project
- **WHEN** a read tool of `A` resolves `/C/runs/r1/de/work/output/de.csv`
- **THEN** the harness asks the port for `C`, and the path resolves against the tree of `C`, with the marker of `C`

#### Scenario: A path of an analysis outside the view is out of scope

- **GIVEN** an analysis `D` of another project
- **WHEN** a read tool of `A` resolves `/D/runs/r1/de/work/output/de.csv`
- **THEN** the resolver gives `out_of_scope` before any I/O

### Requirement: The project files are readable at /project

The harness SHALL make the staged files of each source of the view readable at `/project/{indexRootId}/{path in source}` in each frame: in each sandbox as one read-only mount for each source, and on the host through the read tools. `/project/...` SHALL be a canonical, frame-independent path, the same as `/{resourceId}/...`. A sandbox SHALL mount a source only when its directory of staged files exists. When a volume of the host gives the read-only trees of a sandbox (see the sandbox-read-volume spec), the host SHALL give the mounts of the sources and of the siblings, and the harness SHALL add none. The read tools SHALL give an index root of the view with no file as an empty folder.

#### Scenario: An index root that is not staged yet is absent

- **GIVEN** a view that names the index root `src3`, whose directory of staged files does not exist yet
- **WHEN** the harness creates a sandbox
- **THEN** the sandbox has no mount at `/project/src3`, and a read tool gives `not_found` for `/project/src3/x.csv`

#### Scenario: A script and a read tool name the same byte

- **GIVEN** a staged file `raw/a.fastq` of the index root `src1`
- **WHEN** a script opens `/project/src1/raw/a.fastq`, and the conversation agent reads the same path with `read_file`
- **THEN** both read the same bytes

### Requirement: A sibling tree is readable at its canonical path

The harness SHALL make the tree of each sibling of the project readable at its canonical `/{siblingId}/...` path, read-only, through the read tools, and the tree of each listed sibling in each sandbox. A path under an analysis that the view does not name SHALL stay `out_of_scope`.

#### Scenario: A step reads the output of a sibling

- **GIVEN** a view of analysis `A` that names the sibling `B`
- **WHEN** a step of `A` reads `/B/runs/r1/de/work/output/de.csv`
- **THEN** the read gives the bytes of that file of `B`

### Requirement: Each read root is its own confinement root

A read, a listing, or a stat under `/project/{indexRootId}` SHALL stay inside the staged files of that index root, and under `/{siblingId}` inside the tree of that sibling, the same as under the own tree. A symlink at the end of a path, and a path whose real path leaves its root, SHALL read as `out_of_scope`. The harness SHALL refuse an index root id or a sibling id that is not a safe id.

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

A read of a path under `.sandbox/` of any root SHALL give `out_of_scope`, and each sibling mount SHALL shadow `.sandbox/` of the sibling with an empty read-only mount. When the tree of the sibling holds no `.sandbox/`, the host SHALL make it before the mount, because the sibling can start its first sandbox later. A sandbox SHALL NOT mount a sibling whose tree is absent, whose `.sandbox` is a symlink, whose id names a top-level entry of the sandbox image, or whose id starts with a dot.

#### Scenario: The records of a sibling stay hidden

- **GIVEN** a view of analysis `A` that names the sibling `B`
- **WHEN** a read tool of `A` reads `/B/.sandbox/exec-records/x.json`, or a script of `A` lists `/B/.sandbox`
- **THEN** the read tool gives `out_of_scope`, and the script sees an empty directory

#### Scenario: The later records of a sibling stay hidden

- **GIVEN** a view of analysis `A` that names the sibling `B`, whose tree holds no `.sandbox/`, and the sibling `C`, whose tree is absent
- **WHEN** a machine of `A` starts
- **THEN** the machine mounts `/B` read-only with the empty mount over `/B/.sandbox`, and it does not mount `/C`
- **AND** a script of `A` sees an empty `/B/.sandbox` after `B` started a sandbox

#### Scenario: A sibling id does not cover an entry of the image

- **GIVEN** a view of analysis `A` that names the siblings `etc`, `.dockerenv`, and `B`
- **WHEN** a machine of `A` starts
- **THEN** the machine mounts `/B` only, and `/etc` and `/.dockerenv` stay the entries of the image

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

### Requirement: The harness bounds the index root mounts and the sibling mounts of a sandbox

A sandbox SHALL mount at most 64 index roots, the first in the order of the view, and each listed sibling. The project map SHALL state the count of the index roots that the sandbox does not mount. The read tools SHALL resolve each index root of the view and each sibling of the project.

#### Scenario: A large project mounts the listed siblings

- **GIVEN** a view that lists 50 siblings of the project
- **WHEN** the harness builds the mounts of a sandbox
- **THEN** it mounts the 50 listed siblings
- **AND** the project map states that other analyses of the project are readable, and that the search and the read tools reach them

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

The profile of a source SHALL run under the scope of that source, with a view of that source only and no sibling. Its sandbox SHALL mount that source read-only at `/project/{indexRootId}`, and its root at `/{indexRootId}`. Its one read-write mount and its host write root SHALL be in that root, and the deletion of its scratch SHALL remove only that root.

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

The harness SHALL refuse the id `project` as an analysis id and as a source id where it takes a session from a host (the open of a chat turn, the launch of a run, and the trigger of a profile), because `/project` is the root of the project files, and a source profile mounts its tree at `/{indexRootId}`. Where it takes a view, the harness SHALL drop with a warning each sibling whose id is the own analysis or `project`, each duplicate sibling, and each duplicate source.

#### Scenario: An analysis named project is refused

- **WHEN** a host opens a chat turn with a `Scope` whose analysis id is `project`
- **THEN** the harness refuses the turn, and no tool resolves `/project` as the tree of that analysis

#### Scenario: A view that names the own analysis as a sibling

- **GIVEN** a view of analysis `A` that names `A` and `B` as siblings
- **WHEN** the harness builds the mounts of a sandbox of `A`
- **THEN** it mounts `B` only, and it logs a warning for `A`

### Requirement: The project map is bounded

The project map SHALL name at most the index roots and the siblings that a sandbox mounts, SHALL give the count of the other index roots, and SHALL state that other analyses are readable when the list holds 50 siblings.

#### Scenario: A view with many siblings keeps the map small

- **GIVEN** a project with 500 other analyses and a view that lists 50 of them
- **WHEN** a step starts
- **THEN** its briefing names 50 siblings, and states that other analyses of the project are readable

#### Scenario: A short list is complete

- **GIVEN** a view that lists 3 siblings
- **WHEN** a step starts
- **THEN** its briefing names the 3 siblings, and states no other analysis

### Requirement: The harness refuses a view past its bounds

The harness SHALL refuse, as a failure of the port, a view whose list holds more than 50 siblings plus the count of the ask, and an ask of more than 50 ids and output folders together.

#### Scenario: One sibling past the bound

- **WHEN** the host gives a view with 51 siblings, and the session asked for none
- **THEN** the view fails as `invalid`, and the reason names the count
- **AND** the same view is correct when the ask names one analysis

#### Scenario: An ask past the bound

- **WHEN** a session asks for 51 analyses
- **THEN** the view fails as `invalid`

#### Scenario: An ask of ids and folders past the bound

- **WHEN** a session asks for 26 analyses and 25 output folders
- **THEN** the view fails as `invalid`

### Requirement: On macOS no symlink below a root is followed

On macOS, the harness SHALL open the real path of the root joined with the relative path with a flag that refuses each symlink on the path, and a refusal SHALL give `out_of_scope`. A listing SHALL open the directory by that rule, list the real path, then open the directory again by that rule and compare the device and the inode of the two descriptors. A failed second open or another device or inode SHALL give `out_of_scope`.

#### Scenario: A directory swapped for a symlink during a listing on macOS

- **GIVEN** a macOS host, and a script that swaps the directory `work/d` of the own tree for a symlink after the first open of a listing of `/A/work/d`
- **WHEN** the listing opens the directory again
- **THEN** the listing gives `out_of_scope`

#### Scenario: A directory swapped for a symlink on macOS

- **GIVEN** a macOS host, and a script that swaps the directory `work/d` of the own tree for a symlink to the home directory of the user while a read tool opens `/A/work/d/x.csv`
- **WHEN** the read tool reads the file
- **THEN** it gives `out_of_scope` and returns no byte

### Requirement: On win32 the harness proves the final path of each open handle

On win32, the harness SHALL check the real path before the open, and after the open SHALL read the final path of the open handle (`GetFinalPathNameByHandleW` on the handle of the descriptor) and SHALL give `out_of_scope` unless that path is inside the real root, with no regard to case. A process that cannot prove a descriptor SHALL keep only the check before the open, and its read access SHALL log a warning at its start.

#### Scenario: A junction swapped in after the check on win32

- **GIVEN** a win32 host, and a script that swaps the folder `work/d` of the own tree for a junction to `C:\Windows` between the check and the open of `/A/work/d/x.csv`
- **WHEN** the read tool reads the file, and the process can prove a descriptor
- **THEN** it gives `out_of_scope` and returns no byte

### Requirement: A source scope names a source that the embedder holds

The port SHALL reject a source scope whose source the embedder does not hold staged. The trigger of a profile SHALL resolve that view before its claim, and a rejection SHALL be a refusal of the trigger.

#### Scenario: A source scope with an unknown source

- **GIVEN** a source scope whose source the embedder does not hold
- **WHEN** a trigger of its profile resolves the view
- **THEN** the port rejects it, and the harness makes no profile tree and no ledger row

### Requirement: An output of another analysis carries a marker

Each tool result that names a path under a sibling root (a read, a listing, a grep hit, and a stat), and each entry of a file reference part with such a path, SHALL carry `fromAnalysis: { analysisId, name }`, with the name cleaned the same as in the project map. The shown result of `workspace_search`, `list_files`, and `file_stat` (see the tool-call-values spec) SHALL carry the id only, also when it is cut. The model SHALL read the marker with the name. A path under the own tree or under `/project` SHALL carry none. A sibling tree SHALL never be editable.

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

#### Scenario: The shown result of a search has the id only

- **GIVEN** a search with a hit of the analysis `B` with the name `Cohort B`
- **WHEN** the call ends
- **THEN** the model reads `fromAnalysis: { analysisId: "B", name: "Cohort B" }`
- **AND** the shown result carries `fromAnalysis: { analysisId: "B" }`, and it does not hold the text `Cohort B` of the marker

### Requirement: The agent asks the person when the base of the work is not clear

The prompts of the conversation agent, the planner, and the run agent SHALL state that some work builds on another analysis and some work must start fresh, and that the agent asks when the task does not settle which: the conversation agent asks the person, and a planner or a step agent asks its parent.

#### Scenario: A plan that can reuse another analysis

- **GIVEN** a sibling `B` with a completed differential expression of the same samples, and a request in `A` that does not say whether to build on it
- **WHEN** the conversation agent of `A` plans the work
- **THEN** it asks the person whether to build on `B` or to start fresh, before it starts the planner

### Requirement: One component decides each host read

Each host read of a path that an agent or a person names SHALL go through one component of the harness, `ReadAccess`, with the session of that agent or person: a read, a listing, a grep, a stat, a hit of `workspace_search`, a file reference of a display tool, a read of a report tool or a script tool (a script tool reads through the read tools), the reconcile of a step (under the view of the start of the step), and each preview of a file or a report that a host serves.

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

`ReadAccess` SHALL hold the roots of the view, the hidden `.sandbox/`, and the marker. It SHALL give no host path and no open file. A range SHALL be read only for a file that `ReadAccess` found and decided in the same call. It SHALL give a typed result for each decision and SHALL log each refusal with the user, the ids of the scope, the agent, the root, and the path, never with the credential of the session. No other module of the harness SHALL open for a read a path that an agent or a person names.

#### Scenario: A refusal is in the log

- **WHEN** `ReadAccess` refuses a read
- **THEN** one log record names the user, the ids of the scope, the agent, the root, the path, and the reason, and it holds no credential

### Requirement: A test of the module graph keeps the access component complete

A test of the module graph SHALL hold the list of the modules that can import a read function of `node:fs`, each with its reason, and SHALL fail for each module outside that list.

#### Scenario: A new direct read fails the build

- **GIVEN** a new module of the harness that imports a read function of `node:fs`, and that is not in the list of the test
- **WHEN** the test of the module graph runs
- **THEN** it fails and names that module, thus a reviewer decides whether the module reads a path that an agent or a person names

### Requirement: The embedder can use the confinement rule for its own reads

The harness SHALL export the confinement rule of a read with no session: an open of a file or a directory below a real root that the caller gives, and a listing of a directory below it, by the rule of the platform. An open SHALL give the open handle and the real path of its descriptor to a callback of the caller, and SHALL close the handle when the callback settles.

#### Scenario: A stager reads below the root of its source

- **GIVEN** an embedder that stages a file below the real root of a local source folder
- **WHEN** a symlink in an ancestor of the file leads outside that root
- **THEN** the open gives `out_of_scope`, and the callback gets no handle

### Requirement: The view gives the output place of each analysis

The view SHALL give, for the own analysis and for each sibling, the place where the host stores its outputs: an index root and a folder in it, or `null` when no index root holds them. The folder SHALL be a relative path with no empty, `.`, or `..` segment, or `""` for the root of the index root. The harness SHALL refuse a view with a place that breaks this rule or that is absent. A place whose index root the view does not hold SHALL change nothing.

#### Scenario: A host that stores no output in a drive
- **WHEN** a local host gives a view with `output: null` for each analysis
- **THEN** the harness accepts the view, and a search compares no paths

#### Scenario: A place with a traversal
- **WHEN** a host gives the folder `../x`
- **THEN** the harness refuses the view whole

### Requirement: The read view takes the scope of a project
The port `resolveProjectView` SHALL also get a session whose scope names a project and no analysis. Its view SHALL name the index roots of the project, the newest 50 analyses of the project as `siblings`, and each asked analysis of the project, and SHALL have the `output` `null`. Under that scope, `ReadAccess` SHALL decide the hits of a search. Each other operation of `ReadAccess` SHALL keep the scope of an analysis or of an index root.

#### Scenario: The view of a project
- **GIVEN** a project `P` with the index root `ir1` and the analyses `A` and `B`
- **WHEN** the harness resolves the view for the scope of the project `P`
- **THEN** the view names `ir1`, `A`, and `B`

#### Scenario: Each hit of an analysis has its marker
- **WHEN** `ReadAccess` decides a path of analysis `A` under the scope of the project `P`
- **THEN** the decision carries the marker of `A`, because no analysis is the own one

#### Scenario: An analysis of another project
- **WHEN** `ReadAccess` decides a path of an analysis `D` of another project under the scope of the project `P`
- **THEN** the decision is `out_of_scope`, and the log record names the project

### Requirement: The view says which index roots are protected
Each index root of the view MUST hold the boolean `protected`. The harness MUST refuse a view with an index root that has no value.

#### Scenario: A host forgets the value

- **WHEN** the port gives an index root with no `protected`
- **THEN** the read fails as a failure of the port, and no search gives a hit

### Requirement: The view says if the outputs of an analysis are protected
The view MUST hold the boolean `outputsProtected` for the own analysis, and one for each sibling. A host gives `true` when it cannot say that no output of the analysis is on a protected drive, also when the output place is `null`. The harness MUST refuse a view with no value.

#### Scenario: A host forgets the outputs of an analysis

- **WHEN** the port gives a view or a sibling with no `outputsProtected`
- **THEN** the read fails as a failure of the port

#### Scenario: A session with no own analysis

- **WHEN** the harness resolves the view of a project or of an index root
- **THEN** the view has `outputsProtected` with the value `false`, and each sibling keeps its own value

### Requirement: The harness refuses a view that contradicts itself
The harness MUST refuse a view with two entries for one index root that disagree on `protected`, or two entries for one analysis that disagree on `outputsProtected` or on the output place.

#### Scenario: Two entries for one index root

- **WHEN** the port gives one index root as open and as protected
- **THEN** the read fails as a failure of the port

#### Scenario: Two entries for one analysis with different output places

- **WHEN** the port gives one analysis two times, with an output place in an open index root and with one in a protected index root
- **THEN** the read fails as a failure of the port

### Requirement: An ask can name output folders

An ask MAY name folders of the index roots. The embedder SHALL then name, as siblings, each analysis of the project whose outputs are in one of these folders, and give the output folder of the own analysis as in each view. An embedder that keeps outputs in an index root and has a provenance log SHALL answer. Only the embedder can prove that such an analysis is of the project. The harness SHALL use only the analyses whose output folder it asked for.

#### Scenario: A folder of an analysis outside the list

- **WHEN** the harness asks for the folder of an analysis that the list does not name
- **THEN** the view names that analysis with its output folder
