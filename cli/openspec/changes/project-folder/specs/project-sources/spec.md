## ADDED Requirements

### Requirement: Each project has one Local files source, with the project folder and the items that a person names

A project MUST hold at most one source of the kind `local`, with the name `Local files`. The first item of a project MUST make that source, in the transaction of its add. An item MUST be the project folder ("The project folder is a standing item"), the download folder of the project ("A project has a download folder"), or one folder or one file of the local disk that a person or the agent adds, in any analysis of the project, and each item of a project MUST be an item of its Local files source. A source MUST belong to one project only: two projects that add one location MUST get two sources, each with its own staged links and its own profile. The CLI MUST add no other item by default: not the folder of an analysis that is not the project folder, and not the home folder. A source MUST have no limit of items. The source MUST stay while its project exists, also with no item.

#### Scenario: The first add makes the Local files source

- **GIVEN** project `p1` with no source
- **WHEN** a person adds `/data/counts.csv` and then `/data/raw` to `p1`
- **THEN** `p1` has one source of the kind `local` with the name `Local files`, and that source holds the two items

#### Scenario: Two analyses of one project add to one source

- **GIVEN** analyses `a1` and `a2` of project `p1`
- **WHEN** the agent of `a1` adds `/data/x.csv` after the approval of the person, and a person adds `/data/y.csv` in `a2`
- **THEN** both items are items of the one Local files source of `p1`

#### Scenario: Two projects never share a source

- **GIVEN** project `p1` with the item `/data/counts`
- **WHEN** a person adds `/data/counts` to project `p2`
- **THEN** `p1` and `p2` each have their own Local files source, with their own root and their own profile

#### Scenario: Many items are one mount

- **GIVEN** project `p1` whose Local files source holds 200 items
- **WHEN** the harness resolves the view of an analysis of `p1`
- **THEN** the view gives one source, and a sandbox mounts one folder for it

### Requirement: The project folder is a standing item

The server MUST hold the home folder of a project as a standing item of its Local files source. It MUST make sure of the item at the open of an analysis chat, before the pass of that open. The source rules MUST apply to it as to each item: a project whose home folder a rule refuses gets no standing item, and the open continues. A project with no home folder MUST have no standing item. When the anchor of the home folder heals to a new path, the next open MUST give the new path to the standing item, which keeps its id and its entry. When a live item has the new path already, that item MUST become the standing item, and the old one a tombstone. When the project folder is a live item that a person added, that item MUST become the standing item, with its entry and its consent. A source MUST have at most one live standing item. The item view MUST say that an item is the standing item.

#### Scenario: An empty folder needs no add step

- **GIVEN** the empty folder `/data/trial`
- **WHEN** a person makes an analysis there, opens its chat, and writes `counts.csv` into the folder, and a pass runs
- **THEN** `files/trial/counts.csv` is staged, and no person added an item

#### Scenario: A hidden file stays out

- **GIVEN** the project folder `/data/trial` with `counts.csv`, `.env`, and `.inflexa/analyses/qc/runs/r1/out.csv`
- **WHEN** a pass runs, and an agent lists the project files and starts a sandbox
- **THEN** neither the list nor the sandbox shows `.env` or a path of `.inflexa`, and both show `counts.csv`

#### Scenario: A project in the home folder

- **GIVEN** a project whose home folder is the home folder of the person
- **WHEN** the person opens a chat of it
- **THEN** the source has no standing item, no file of the home folder is staged, and the chat opens

#### Scenario: The project folder moves

- **GIVEN** the standing item `/data/trial` with the entry `trial`
- **WHEN** the person moves the folder to `/archive/trial`, and opens a chat there
- **THEN** the standing item has the path `/archive/trial`, the same id, and the entry `trial`

#### Scenario: A folder that a person added before

- **GIVEN** an item `/data/trial` that a person added to the project whose home folder is `/data/trial`
- **WHEN** a person opens a chat of the project
- **THEN** that item is the standing item, and the source holds no second item of that path

### Requirement: A project has a download folder

A project MUST have a download folder. With no setting, it MUST be `downloads` in the project folder, or `downloads` in the folder of the analysis when the project has no home folder. `GET /api/v1/projects/:projectId/download-folder` MUST give the path and whether a person set it. `PUT /api/v1/projects/:projectId/download-folder` with `{ path }` MUST set an absolute path of an existing folder that the source rules pass, and MUST answer 400 `validation_error` for another path. `inflexa project downloads show [--project <p>]` and `inflexa project downloads set <folder> [--project <p>]` MUST be clients of these routes. The agent policy MUST be `auto` for `project downloads show`, with `--project` and `--json` in `safeFlags`, and `blocked` for `project downloads set`, because the folder decides what each analysis reads. A set download folder that is under no live item MUST become an item of the source at the set, and the server MUST queue a pass, because a sandbox mounts only a source that exists at its start. A download folder that is under no live item at a download MUST become an item at that download. A download MUST end in the folder in which it started, also when the setting changes during it.

#### Scenario: The default folder

- **GIVEN** a project whose home folder is `/data/trial`
- **WHEN** a person runs `inflexa project downloads show` in `/data/trial`
- **THEN** the command prints `/data/trial/downloads`, and makes no folder

#### Scenario: A folder on another disk

- **WHEN** a person runs `inflexa project downloads set /Volumes/lab/refs`
- **THEN** the source has the item `/Volumes/lab/refs`, and a file that an agent then downloads is in `/Volumes/lab/refs`

#### Scenario: The setting changes during a download

- **GIVEN** a download that started in `/data/trial/downloads`
- **WHEN** a person sets `/Volumes/lab/refs` before the download ends
- **THEN** the file is in `/data/trial/downloads`, and it is a file of the project with its hash

#### Scenario: A folder that a rule refuses

- **WHEN** a person sets the home folder as the download folder
- **THEN** the server answers 400 `validation_error`, and the setting does not change

#### Scenario: The agent cannot move the folder

- **WHEN** the agent runs `inflexa project downloads set /Users/me/Documents` through `run_inflexa`
- **THEN** the policy refuses the command, and the setting does not change

### Requirement: A completed download is a project file at once

The server MUST stage each completed file of a download when the harness gives it, with no wait for a pass of the source. It MUST link the file as a pass does, MUST write its record with the hash that the harness gives, and MUST NOT read the file to compute a hash. It MUST apply the rules of the walk to the path of the file, and MUST give the harness the reason of each file that they leave out. A pass that runs at the same time MUST NOT remove a file that arrived after the pass listed its folder. When a file needs a copy and the project has no consent to one, the server MUST stage nothing for it, and the reason MUST name the missing consent. After it staged a file, the server MUST queue a pass of the source, thus the state of the source counts the file with no other chat open, and that pass MUST start no model.

#### Scenario: A download during a long pass

- **GIVEN** a pass of a large project folder that runs
- **WHEN** a download into the download folder completes
- **THEN** a step reads the file at its `/project/...` path before the pass ends, and the file stays after the pass

#### Scenario: The next pass reads no byte of the download

- **GIVEN** a staged download with no change after it
- **WHEN** a pass runs
- **THEN** the version tag of the record equals the tag of the file, and the pass hashes nothing

#### Scenario: A file in a folder that the walk skips

- **WHEN** a repository copy holds `node_modules/x.js`
- **THEN** the server gives the harness a reason for that file, and no agent can read it

### Requirement: A project has one answer about a copy

When the sources dir cannot link the files of the project folder or of the download folder, the server MUST NOT copy them before the person answered for the project. `GET /api/v1/projects/:projectId/copy-question` MUST give the copy warning while the project has no answer and a file needs a copy, and `null` in each other case. `PUT /api/v1/projects/:projectId/copy-answer` with `{ copy }` MUST store the answer. `copy: true` MUST give the consent to the standing item and to the nearest live item that holds the download folder, also when that item comes later. The grant MUST use the stored answer of its moment, thus an older `copy: true` MUST NOT work against a newer `copy: false`. `copy: true` MUST also queue a pass. With `copy: false`, the files stay uncopied, and the question MUST NOT come again. A later add of the folder with a consent MUST still permit the copy.

#### Scenario: The question comes one time

- **GIVEN** a project folder on another volume than the sources dir, and no answer
- **WHEN** a person opens a chat, answers `no`, and opens the chat again
- **THEN** the first open gives the copy warning, the second gives none, and no file is copied

#### Scenario: A yes copies the files

- **GIVEN** the same project folder with no answer
- **WHEN** the person answers `yes`
- **THEN** a pass copies the files of the project folder, and a later download into it is a copy with no new question

### Requirement: A pending profile waits for a message of a person

A pass MUST mark the profile of its source pending in a committed write before it changes a record or a staged file: at its start when it is the first pass of the source, when the profile of the source is absent, or when the profile is `failed` and the pass comes from an add, a remove, or a refresh, and else before its first clear of a hash of a file that changed, appeared, or went. Thus a stop during a pass never leaves a changed record with no mark. A pass of a chat open MUST NOT retry a failed profile. After each pass that changed a file, and after each staged download, the server MUST call `refreshIndexRootFacts` of the harness, which starts no model and no sandbox. The server MUST call `triggerIndexRootProfile` of the harness for a pending source only after a message of a person in an analysis of the project, or after a refresh that a person asks for. The trigger MUST run in the queue of the source, thus after a pass that runs, when the runtime is ready and the sandbox gate passes, with the local auth of its background work. The reply to the message MUST NOT wait for it. It MUST clear the mark when the harness gives `started`, `requested`, or `completed`. A start of the server MUST trigger no profile: the mark waits for the next message. The profile of the source covers each item; the harness absorbs again only the files that changed (harness decision 9).

#### Scenario: An open with no change triggers nothing

- **GIVEN** a source with a completed profile and no change on disk
- **WHEN** a person opens an analysis chat of the project
- **THEN** a pass runs, and no profile starts

#### Scenario: An open starts no model

- **GIVEN** a new project folder with files
- **WHEN** a person opens its chat, and sends no message
- **THEN** the facts of the source name the files, and no model call and no sandbox runs

#### Scenario: The first message starts the profile

- **GIVEN** a source with a pending profile
- **WHEN** a person sends a message in an analysis of the project
- **THEN** the profile of the source starts in the background, and the turn starts with no wait

#### Scenario: A message during a pass

- **GIVEN** the first pass of a large project folder that runs
- **WHEN** a person sends a message
- **THEN** the profile starts after that pass, with no second message

#### Scenario: A stop between the pass and the trigger

- **GIVEN** a pass that changed a file and set the mark
- **WHEN** the server stops before the trigger, and starts again
- **THEN** no profile starts, and the next message of a person starts it

#### Scenario: A stop during a pass keeps the mark

- **GIVEN** a pass that wrote the hash of a changed file
- **WHEN** the server stops before the end of the pass, and starts again
- **THEN** no profile starts, and the next message of a person starts it

#### Scenario: A refresh retries a failed profile

- **GIVEN** a source whose profile is `failed`, with no change on disk
- **WHEN** a person asks for a refresh
- **THEN** the profile of the source starts again

#### Scenario: A chat open does not retry a failed profile

- **GIVEN** a source whose profile is `failed`, with no change on disk
- **WHEN** a person opens an analysis chat of the project, two times
- **THEN** a pass runs each time, and no profile starts

## MODIFIED Requirements

### Requirement: A person removes an item, and a source goes with its project

A remove of the standing item MUST give 409 `conflict` with a text that says that the project folder cannot be removed. A remove of each other item MUST take the lock of the project (`project-view`), and MUST refuse with 409 `busy` and `details.reasons` while an analysis of the project has live work, because a sandbox of that work mounts the root of the source. Under the lock, it MUST write a tombstone (`removed_at` of the item) in one committed statement, then rename `files/{entry}` to `.trash/{random}` of the root under the publish lock of the source, and then answer. A tombstoned item MUST be skipped by the item list and the walk, and a new add of its path MUST make a new item. The entry of a tombstone MUST NOT be used again while the tombstone row exists. A pass MUST take the publish lock for the check that the items of a batch of files are live and for the rename of those files into `files/`. A pass MUST remove `.trash/` and the records of the entry, mark the profile pending, and only then delete the tombstone row. The server, before it listens, and each pass, at its start, MUST rename the entry of each tombstone that still has `files/{entry}` to `.trash/`. A rename that fails MUST stop the start of the server with an error that names the entry. The delete of a project with no analysis MUST delete its sources in its transaction. After the commit, in the queue of each deleted source and after each queued pass, the server MUST cancel the pending trigger of the source, call `removeSourceProfiles` for it, delete its records from `cortex_source_files`, remove its package farm, and remove its root last. A queued pass of a source whose row is gone MUST write nothing.

#### Scenario: A remove during a run

- **GIVEN** an item of project `p1`, and a run of an analysis of `p1` whose workflow is live
- **WHEN** a client removes the item
- **THEN** the server answers 409 `busy` with the reason `run`, and the item stays

#### Scenario: A removed item is not mounted by the next work

- **GIVEN** a staged item `counts.csv` of project `p1`, and no live work
- **WHEN** a client removes the item, and a turn of an analysis of `p1` opens right after the answer
- **THEN** the sandbox of that turn finds no `counts.csv` under `/project/{sourceId}`, also before the pass of the remove ends

#### Scenario: A pass that read the item before the remove publishes nothing of it

- **GIVEN** a pass of a folder item that runs, and a remove of that item during the pass
- **WHEN** the pass comes to the next file of the item
- **THEN** the pass finds the item tombstoned under the publish lock, renames nothing into `files/`, and no file of the item is in `files/` after the pass

#### Scenario: A stop after the tombstone

- **GIVEN** a remove that wrote the tombstone, and a server that stopped before the rename
- **WHEN** the server starts again
- **THEN** the server renames the entry to `.trash/` before it listens, and a turn finds no file of the item

#### Scenario: The entry of a tombstone is not used again

- **GIVEN** the item `/a/x/counts.csv` with the entry `x/counts.csv`, removed, and its tombstone row not yet deleted
- **WHEN** a person adds `/b/x/counts.csv`
- **THEN** the new item gets `x-<8hex>/counts.csv` by the folder-clash rule, and the pass that deletes the tombstone removes no file of the new item

#### Scenario: The delete of an empty project deletes its source

- **GIVEN** project `p1` with no analysis and its Local files source `s1`
- **WHEN** a client deletes `p1`
- **THEN** the profile, the records, the farm, the root, and the rows of `s1` are gone

#### Scenario: The project folder stays

- **WHEN** a client removes the standing item of a project
- **THEN** the server answers 409 `conflict`, and the item and its staged files stay

## REMOVED Requirements

### Requirement: Each project has one Local files source, and an item is one folder or one file that a person names

**Reason**: The project folder is now an item of the source with no add step.
**Migration**: None.

### Requirement: A pending profile survives a stop

**Reason**: A change of a file no longer starts a model. The facts update at once, and the model waits for a message of a person.
**Migration**: None.
