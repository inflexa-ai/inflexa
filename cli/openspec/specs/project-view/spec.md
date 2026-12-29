# project-view Specification

## Purpose
TBD - created by archiving change mandatory-project. Update Purpose after archive.

## Requirements

### Requirement: Each Scope of an analysis carries its project

Each `Scope` of an analysis that the CLI builds MUST carry `projectId`, read from `analyses.project_id`: the chat turn, the run launch, the dev replay, and each harness call that takes a session of an analysis. The embedding boot probe and the embedding setup check MUST use the project id `embedding-probe`. The CLI MUST build the `source` kind of `Scope` only for the profile of a source.

#### Scenario: A turn carries the project

- **GIVEN** analysis `a1` in project `p1`
- **WHEN** a client sends a message to the thread of `a1`
- **THEN** the session of the turn has the scope `{ kind: "analysis", analysisId: "a1", projectId: "p1", threadId }`

### Requirement: The CLI realizes ResolveProjectView from SQLite

The CLI MUST give `resolveProjectView` to the harness, and the port MUST read only SQLite, with no file system call, because the harness resolves the view at each host read. Each read of the port MUST be bounded by the bounds of the harness, and MUST NOT read each sibling of the project. For an analysis scope, the view MUST hold the Local files index root of the project with its root and the name `Local files`, and each other index root of the project with its root and its name. It MUST list the 50 other analyses of the project with the newest `last_activity_at`, with their names, and each analysis that the call asks for when it is another analysis of the project. It MUST give an index root only when the source has a pass (`project-sources`). A refused item stages nothing, thus it is absent from the staged tree of the index root, and the other items of the index root are readable. It MUST leave out of the list each sibling that has a row in `legacy_input_moves`, and MUST hide no other sibling. It MUST reject a session whose `projectId` is not `analyses.project_id` of its analysis. For an analysis that SQLite does not hold, the view MUST be the empty view of the harness: empty `project.indexRoots` and no sibling. For an index root scope, the view MUST hold that index root and its root, and no sibling, when SQLite holds the source and the same test of its pass passes. Else the port MUST reject.

The server MUST run the legacy move of each marked analysis in the background at its start, and of each marked sibling of the project at each open of an analysis chat, with one attempt in flight for each analysis and at most 4 at a time. An attempt MUST have at most one place in the queue, also when it waits on a disk and the person opens more chats. The move MUST read the marker `.inflexa/id` at the folder of the analysis, and MUST act only when the marker names the anchor of the analysis. It MUST rename `data/inputs` of the workspace to `.inflexa/legacy-inputs/<slug>` of that folder, or find none, and then delete the row. A missing or different marker, a failed rename, or a new folder of the analysis during the move MUST keep the row.

The harness MUST get the workspace root of an analysis only when the analysis has no row: the port of the workspace root MUST run the legacy move of the own analysis first, before it reads the folder, or join the attempt that is in flight, for at most 5 seconds, also when the root holds no `data/inputs`. While the row stays, the port MUST reject with a message that names the folder, and each read after the 5 seconds MUST reject at once until the attempt settles. The port MUST give only the root that SQLite names at that time, and the message MUST name the folder that SQLite names. The message MUST tell the person to move or delete `data/inputs` only when the marker of that folder named the anchor of the analysis. When it names another anchor or is missing, the port MUST look for the folder by its marker, as each resolution of an anchor, and then move the tree there. Thus no move takes a folder that the agent made after it got the root. A `data/inputs` folder of an analysis with no row MUST stay.

#### Scenario: The view of an analysis

- **GIVEN** project `p1` with its Local files source `s1` that holds 3 items, and the analyses `a1`, `a2`, and `a3` on one volume, where `a3` changed last
- **WHEN** the harness resolves the view of a session of `a1`
- **THEN** the view has `s1` with its root and the name `Local files`, and the siblings `a3`, then `a2`

#### Scenario: A sibling with an old input tree on an absent disk

- **GIVEN** analyses `a1` and `a2` of one project, where `a2` has a row in `legacy_input_moves` and its disk is not connected
- **WHEN** the harness resolves the view of a session of `a1`
- **THEN** the view has no sibling `a2`, its readable set leaves out `a2`, and the port makes no call on the disk of `a2`

#### Scenario: A project with many analyses

- **GIVEN** project `p1` with 60 other analyses than `a1`
- **WHEN** the harness resolves the view of a session of `a1`, and asks for the analysis of `p1` with the oldest activity
- **THEN** the view lists the 50 analyses with the newest activity and the asked analysis, and its readable set is `all`

#### Scenario: The disk of the sibling returns

- **GIVEN** the sibling `a2` of the scenario above, whose disk the person connects again
- **WHEN** the person opens a chat of an analysis of the project, and the harness then resolves the view of a session of `a1`
- **THEN** `data/inputs` of `a2` is at `.inflexa/legacy-inputs/` of its folder, the row of `a2` is gone, and the view has the sibling `a2`

#### Scenario: The own analysis reads no old input tree

- **GIVEN** analysis `a1` with a row in `legacy_input_moves`, whose workspace holds `data/inputs`
- **WHEN** the harness asks for the workspace root of `a1`
- **THEN** the tree is at `.inflexa/legacy-inputs/` of its folder before the port gives the root

#### Scenario: A folder that the agent makes stays

- **GIVEN** analysis `a1` with a row in `legacy_input_moves` and no `data/inputs`, and a start sweep that waits on the disks of other analyses before it comes to `a1`
- **WHEN** the harness gets the workspace root of `a1`, its agent makes `data/inputs`, and the sweep then comes to `a1`
- **THEN** the folder stays in the workspace of `a1`

#### Scenario: A move that has not ended gives no root

- **GIVEN** analysis `a1` with a row in `legacy_input_moves` and no `data/inputs`, whose attempt waits on its disk
- **WHEN** the harness asks for the workspace root of `a1`
- **THEN** the port rejects after at most 5 seconds with a message that names the folder

#### Scenario: The folder of the analysis changes to a copy

- **GIVEN** the marked analysis `a1` whose root was read in folder `A`, and folder `B` with the same marker, where both folders hold `data/inputs` of `a1`
- **WHEN** the folder of `a1` in SQLite becomes `B`, and the harness asks for the workspace root of `a1`
- **THEN** the port gives the root in `B`, and `data/inputs` is out of that root

#### Scenario: Another folder at the path of the analysis

- **GIVEN** the marked analysis `a1`, and a folder of another anchor at its stored path that holds `data/inputs` of the same slug
- **WHEN** the harness asks for the workspace root of `a1`
- **THEN** the port rejects because the folder of `a1` cannot be located, with no advice to delete a file, and the tree stays

#### Scenario: The person moved the folder of a marked analysis

- **GIVEN** the marked analysis `a1`, whose folder the person moved to a place that the search of the marker reads
- **WHEN** the harness asks for the workspace root of `a1`
- **THEN** the port gives the root in the new place, and `data/inputs` is out of that root

#### Scenario: Opens of a chat while a disk does not answer

- **GIVEN** the marked sibling `a2`, whose attempt waits on its disk, and the marked analysis `a3`
- **WHEN** the person opens a chat of the project 4 times, and the legacy move of `a3` starts
- **THEN** the attempt of `a2` has one of the 4 places, and the tree of `a3` moves

#### Scenario: An old input tree that cannot move

- **GIVEN** the analysis `a1` of the scenario above, where the rename fails
- **WHEN** the harness asks for the workspace root of `a1`
- **THEN** the port rejects with the path of the tree, and the tree stays

#### Scenario: Another folder at the old path keeps the mark

- **GIVEN** a sibling `a2` with a row in `legacy_input_moves`, whose folder moved, and another folder at its stored path with no marker of `a2`
- **WHEN** the legacy move of `a2` runs
- **THEN** the move renames nothing, and the row of `a2` stays

#### Scenario: A session with a replaced project fails closed

- **GIVEN** a session of `a1` with the project `p1`, and `analyses.project_id` of `a1` is `p2`
- **WHEN** the harness resolves the view of that session
- **THEN** the port rejects

#### Scenario: A source before its first pass mounts nothing

- **GIVEN** the Local files source `s1` of project `p1` with no pass
- **WHEN** the harness resolves the view of a session of an analysis of `p1`
- **THEN** the view has no source `s1`

#### Scenario: A refused item does not hide the source

- **GIVEN** the Local files source `s1` of project `p1` with a pass, whose item `x` the source rules refuse, and whose item `y` is staged
- **WHEN** the harness resolves the view of a session of an analysis of `p1`
- **THEN** the view has `s1`, and its staged tree holds the files of `y` and no file of `x`

#### Scenario: A deleted source

- **GIVEN** source `s1` whose row the delete of its project deleted, and whose root still exists
- **WHEN** the harness resolves the view of the source scope of `s1`
- **THEN** the port rejects

### Requirement: The project of an analysis is stable while it has work

The server MUST hold one lock in memory for each project. The open of a turn, the launch of a run, a change of the project of an analysis, the delete of an analysis, and a remove of an item MUST read `analyses.project_id` (for a remove, the project of the route), take the lock of that project, and read the id again under the lock, and MUST start again when the id changed. The creation of an analysis that joins a project that exists MUST take the lock of that project around its check of the file system and its transaction. A wake turn starts in the harness, which calls the hook `onTurnStarted` of the CLI with the origin `notification`. The hook gets no project id to compare with the session, thus the CLI takes no lock there, and the port check above makes a wake turn of a moved analysis fail closed. A change of the project MUST take the locks of the old and the new project in the order of their ids, MUST refuse with 409 `busy` and `details.reasons` while the analysis has active or paused work, and MUST write under the locks. The open of a turn and the launch of a run MUST hold the lock while they start the work.

#### Scenario: A move during a run

- **GIVEN** analysis `a1` with a run that runs
- **WHEN** a client sends `PATCH {A}` with another `project`
- **THEN** the server answers 409 `busy`, and `a1` keeps its project

#### Scenario: Two joins from two volumes at one time

- **GIVEN** an empty project `p1`, and the folders `/Volumes/a/x` and `/Volumes/b/y` on two file systems
- **WHEN** two clients make an analysis in `p1` at one time, one in each folder
- **THEN** one creation succeeds, and the other gets 409 `other_file_system`

#### Scenario: A move and a turn at one time

- **WHEN** a client moves analysis `a1` while a second client opens a turn of `a1`
- **THEN** the turn carries the project that `a1` has when the turn starts its work

### Requirement: A delete of an analysis waits for the work of its project

The server MUST take the lock of the project for the delete of an analysis, and MUST refuse the delete with 409 `busy` and `details.reasons` while any analysis of its project has live work, because a sibling sandbox can mount the workspace folder that the delete retires.

#### Scenario: A sibling runs

- **GIVEN** analyses `a1` and `a2` of one project, and a run of `a2` that runs
- **WHEN** a client deletes `a1`
- **THEN** the server answers 409 `busy`, and `a1` stays

### Requirement: An answer of an ask carries the session of the person

The server MUST call `runs.answerAsk` with the session of the local person who answers. A refusal of the harness MUST give 409 `conflict` with the reason of the harness.

#### Scenario: The person answers an ask of a run

- **WHEN** a client answers an ask of a run of analysis `a1`
- **THEN** the harness gets the session of the local person with the scope of `a1` and its project

### Requirement: A file reference of an agent resolves through ReadAccess

`POST {A}/artifacts/resolve` MUST decide each path that an agent named through `ReadAccess` of the harness, with the session of the local person on that analysis. Each resolved entry MUST carry `action`: `open` only for a regular file whose extension is in the document list of `artifact-open` (`png`, `jpg`, `jpeg`, `gif`, `webp`, `pdf`, `txt`, `md`), and `reveal` for each other file, each folder, and each package folder. An entry with `reveal` MUST also carry `folder`, the pinned folder of its path (`artifact-open`), which the reveal of Linux, Windows, and WSL opens. A client MUST open only a path with `open`, and MUST give a path with `reveal` only to the reveal of `artifact-open`, which runs nothing. An agent writes in the own tree and in each sibling tree, and it can swap a file for a link after the decision. Thus for a path in such a tree with `open`, the server MUST copy the bytes from the descriptor that `ReadAccess.open` opened into a new folder `{previews dir}/{uuid}/` with the mode `0700`, name the file with the stem of its base name, each character outside `A-Z`, `a-z`, `0-9`, `.`, `_`, and `-` replaced by `_` and cut to 100 characters, then `-` and the first 8 characters of the uuid, then `.` and the extension of the list in lowercase (thus `CON.pdf` becomes `CON-0193a2b4.pdf`, which is no device name of Windows), give it the mode `0444`, and give that path. Thus no text of an agent that an opener can read as a command reaches it. For a path with `reveal` in such a tree, the server MUST give the real path of the descriptor and its pinned folder. The previews dir is `{data root}/previews` for the production channel and `{data root}/previews-dev` for the dev channel, and the server MUST remove each preview older than 24 hours at its start and at each new preview. For a path `/project/{sourceId}/{entry}/{path in folder}`, the server MUST let `ReadAccess` decide on the staged file, then MUST map the entry to its item, MUST open the original file of that item with the open rule of a pass and the source rules, and MUST give the real path of that descriptor, never a path under the sources dir. An original that is gone, refused, or outside the real path of its item MUST give `degraded` with `not_found`. A path that `ReadAccess` gives as `out_of_scope` or `not_found` MUST give `degraded` with the reason, and MUST serve no byte. A client that reads the bytes through the server (Flamme) MUST read the path that the resolve gave through `GET /api/v1/fs/read`, and no route under `{A}` MUST give the bytes of a file. The report page route MUST keep its real-path check against the session folder as its only root. The routes under `/api/v1/fs` MUST stay outside this rule, because they serve the picker of the person and no path of an agent.

#### Scenario: A project file of a card opens the original

- **GIVEN** a card of analysis `a1` that names `/project/s1/trial/counts.csv`, where `trial` is the entry of the folder item `/data/trial` of the Local files source `s1`
- **WHEN** a client resolves the card
- **THEN** the server gives `/data/trial/counts.csv`

#### Scenario: The TUI and Flamme show the same bytes

- **GIVEN** a card of analysis `a1` that names `/project/s1/trial/counts.csv`, and an edit of `/data/trial/counts.csv` after the last pass
- **WHEN** the TUI resolves the card and opens the path, and Flamme resolves the card and reads the path through `GET /api/v1/fs/read`
- **THEN** both show the edited bytes of `/data/trial/counts.csv`

#### Scenario: An agent file that can run is revealed

- **GIVEN** a card of analysis `a1` that names `runs/r1/s1/output/x.command`, a file with the execute bit that the step wrote
- **WHEN** a client resolves the card
- **THEN** the entry has `action` `reveal` and the `folder` `runs/r1/s1` of the workspace, and the TUI reveals the file and starts no program

#### Scenario: A document of an agent opens from a private copy

- **GIVEN** a card of analysis `a1` that names `runs/r1/s1/figures/volcano.pdf`
- **WHEN** a client resolves the card, and a script of the step then swaps `volcano.pdf` for a link to another file
- **THEN** the entry has `action` `open` and a path under the previews dir, and the file at that path holds the bytes of the decision

#### Scenario: An agent name with a command character opens from a clean name

- **GIVEN** a card of analysis `a1` that names `runs/r1/s1/figures/x&calc&y.pdf`
- **WHEN** a client resolves the card
- **THEN** the entry has `action` `open` and a path under the previews dir whose file name starts with `x_calc_y-` and ends with `.pdf`

#### Scenario: A path of another project is refused

- **GIVEN** a card of analysis `a1` that names `/a9/runs/r1/s1/output/x.csv`, where `a9` is in another project
- **WHEN** a client resolves the card
- **THEN** the entry is `degraded`, and the server serves no byte of it

#### Scenario: A link in a report session folder is refused

- **GIVEN** a report session folder that holds a symbolic link to a file of another analysis
- **WHEN** a client asks the report page route for that link
- **THEN** the server answers 403, and serves no byte of the target

### Requirement: An output of another analysis shows apart

The TUI MUST show the name of the producing analysis beside each file reference that carries `fromAnalysis`. The name is optional: with no name, the TUI MUST show "from another analysis". It MUST resolve and open that file in the open analysis, through its path `/{analysisId}/{path}`, thus ReadAccess of the open analysis decides each open with the current project. A file of the own analysis and a project file MUST show no such mark. The API MUST pass `fromAnalysis` to each client with no change, thus Flamme can do the same.

#### Scenario: A sibling output in a reply

- **GIVEN** a reply that names a file of analysis `qc` of the same project
- **WHEN** the TUI renders the reply
- **THEN** the file shows "from qc", and its open shows the file of `qc`

#### Scenario: A sibling output after its analysis left the project

- **GIVEN** a reply that names a file of analysis `qc`, and `qc` then moved to another project
- **WHEN** the person opens the file from that reply
- **THEN** the open is refused as out of scope, and no file of `qc` opens

#### Scenario: A sibling output with no name

- **GIVEN** a reply that names a file whose `fromAnalysis` has only the id `a2`
- **WHEN** the TUI renders the reply
- **THEN** the file shows "from another analysis", and its open resolves the path in `a2`

### Requirement: The realizations keyed by a resource id serve a source scope

For a source scope, the CLI MUST give the package farm `source-{sourceId}`, made at the first profile when it is absent and removed with the source. The sandbox gate of a source MUST check the image, the store, the transfers, and the farm of the source, and no input count. The usage recorder MUST write `scope_kind = 'source'` and `scope_id = sourceId`, and the source list MUST show the model cost of each source from these rows. The usage view of an analysis MUST have no `dataProfile` grain. The run authorizer MUST give a source scope the identity `{ user: "inflexa-source-profile" }`.

#### Scenario: A source profile charges its own scope

- **WHEN** the profile of source `s1` calls a model
- **THEN** the usage ledger has a row with `scope_kind` `source` and `scope_id` `s1`

### Requirement: PROV records project and sibling reads

The provenance bridge MUST keep the canonical path `/project/{sourceId}/{path in source}` of a project input with `source: "project"`. It MUST strip the root `/{siblingId}/` of a sibling read and name the producing analysis in `analysisId`. The bus MUST have no `prov.input_added` and no `prov.input_removed` event.

#### Scenario: Two analyses read one project file

- **GIVEN** the analyses `a1` and `a2` of one project, whose runs read `/project/s1/counts.csv`
- **WHEN** the PROV documents of `a1` and `a2` are exported
- **THEN** both name the entity `/project/s1/counts.csv` with the same hash

### Requirement: The CLI gives the view of a project with no analysis

For the scope of a project, the port MUST give each index root that it gives for an analysis of the project, the 50 analyses of the project with the newest `last_activity_at`, and each asked analysis of the project. No analysis is the own one, thus `output` MUST be `null`. The rules for an analysis with a legacy mark and for a source with no pass MUST be those of an analysis scope.

#### Scenario: The view of a project
- **GIVEN** a project with a Local files source and 51 analyses, and an analysis of another project
- **WHEN** the harness resolves the view of the project, and asks for the analysis with the oldest activity and for the one of the other project
- **THEN** the view has the source, the 50 analyses with the newest activity, and the oldest one, and it does not name the analysis of the other project

### Requirement: The CLI gives the pinned findings to the harness

The CLI MUST bind the gate `listPinnedFindings`. For a session of an analysis, it MUST give the pins of the kind `finding` of each analysis of the project, the newest first. It MUST give no pin of a file. A failed read of SQLite MUST be a failure of the gate.

#### Scenario: Pins of two analyses

- **GIVEN** a pinned finding in each of two analyses of a project, and a pinned file
- **WHEN** a turn of the first analysis asks for the pins
- **THEN** the gate gives the two findings, and not the file
