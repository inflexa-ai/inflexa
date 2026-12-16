## ADDED Requirements

### Requirement: A source is one folder or one file that a person names

A source MUST be one folder or one file that a person names, attached to one or more projects. The CLI MUST attach no source by default: not the folder of an analysis, not the folder of a project, and not the home folder.

#### Scenario: A new folder project has no source

- **WHEN** a person makes the first analysis in the folder `/data/trial`
- **THEN** the project of that folder has no source, and no file of `/data/trial` is staged

### Requirement: One source for each real path

The server MUST store the canonical real path of a source, and one real path MUST have at most one source, whatever anchors exist above it. Two projects that name one location MUST share that source. A passive heal of an anchor MUST NOT rewrite the path of a source. Only `inflexa relocate` MUST rewrite the path of each source at or under its old prefix, in its transaction, and MUST merge a source that lands on the path of an existing source into that source, also when one prefix holds the other. The merge MUST queue nothing: the start sweep removes the root, the records, and the profile of the merged row.

#### Scenario: Two projects share one source

- **GIVEN** project `p1` with the source `/data/counts`
- **WHEN** a person attaches `/data/counts` to project `p2`
- **THEN** `p1` and `p2` name the same source id, and the source has one root

#### Scenario: A later anchor does not split a source

- **GIVEN** the source `/data/trial/counts` of project `p1`, attached when `/data/trial` had no anchor
- **WHEN** the first analysis is made in `/data/trial`, and a person attaches `/data/trial/counts` to its project
- **THEN** both projects name the same source

#### Scenario: A passive heal keeps the source paths

- **GIVEN** the source `/data/trial/counts` of project `p2`, and the anchored folder `/data/trial-v1` that was at `/data/trial` before a move, with a new folder at `/data/trial`
- **WHEN** the anchor of `/data/trial-v1` heals to its new path
- **THEN** the source of `p2` keeps the path `/data/trial/counts`

#### Scenario: A relocate moves the sources

- **GIVEN** the source `/data/trial/counts` and the anchored folder `/data/trial`
- **WHEN** the person moves the folder to `/archive/trial`, and runs `inflexa relocate --from /data/trial --to /archive/trial`
- **THEN** the source has the path `/archive/trial/counts`, the same id, and the same root

#### Scenario: A relocate to the parent folder keeps each source

- **GIVEN** the sources `/a/b/x` and `/a/b/b/x`
- **WHEN** the person runs `inflexa relocate --from /a/b --to /a`
- **THEN** the sources have the paths `/a/x` and `/a/b/x`, with their ids

### Requirement: The server refuses a source that exposes the machine, the CLI, or an analysis output

The server MUST refuse with 400 `validation_error` a source whose given path has a segment that starts with a dot, or whose canonical real path does not resolve; breaks the path rule of the harness (the length and the forbidden characters, each control character among them); is the root folder, the home folder, or a folder that holds the home folder; is, holds, or is under the data root, the default data root, or the config folder of the CLI; or has a segment that starts with a dot. It MUST normalize each given path (a relative path of the agent joined to the real path of the folder of the analysis first), apply the dot rule to the normalized path, then resolve it with `realpath(3)`, which opens no file, and then apply the rules to the real path. Thus one location gets one answer, whatever the form of its path. It MUST decide "is", "holds", and "is under" by the identity `(st_dev, st_ino)` of the source and of each folder above it, against the identity of each protected folder and of each folder above it, thus a second path to a protected folder (a bind mount, an automount) is refused too. For an attach of the agent, the server MUST join a relative path to the real path of the folder of the analysis, MUST resolve the real path and apply the rules before it asks the person, and MUST refuse the attach when the real path is not the joined or the given path. A refused source MUST add no row. A pass MUST apply the rules again before it makes or writes a file, and MUST record the rule that refuses the source in the state of its channel. A source that the rules refuse MUST stage nothing, mount nothing, start no profile, keep the staged files of an earlier pass, and show the state `refused` with its rule. For a source with no pass in the channel, the source list MUST apply to the stored path the rules that read no disk: the dot rule, the path rule, and a compare with the real paths of the protected folders.

#### Scenario: The home folder is refused

- **WHEN** a client attaches the home folder as a source
- **THEN** the server answers 400 `validation_error`, and the project has no new source

#### Scenario: The data root is refused

- **GIVEN** the data root `/data/inflexa`
- **WHEN** a client attaches `/data` as a source
- **THEN** the server answers 400 `validation_error`

#### Scenario: The output of an analysis is refused

- **WHEN** a client attaches `/data/trial/.inflexa/analyses/qc/runs`
- **THEN** the server answers 400 `validation_error`, and the project has no new source

#### Scenario: A file source with a dot is refused

- **WHEN** a client attaches `/data/trial/.env`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A second path to the home folder is refused

- **GIVEN** the bind mount `/mnt/home-view` of the home folder
- **WHEN** a client attaches `/mnt/home-view` as a source
- **THEN** the server answers 400 `validation_error`, and the project has no new source

#### Scenario: A path that does not resolve is refused

- **WHEN** a client attaches `/data/trial/gone`, which does not exist
- **THEN** the server answers 400 `validation_error`, and the project has no new source

#### Scenario: A relative path of the agent joins the folder of the analysis

- **GIVEN** analysis `a1` in the folder `/data/trial`, which holds the folder `counts`
- **WHEN** the agent calls `manage_sources` to attach `counts`, and then `./counts`
- **THEN** each approval request shows `/data/trial/counts`

#### Scenario: A link cannot carry an attach of the agent

- **GIVEN** the symbolic link `/data/trial/ref` to the folder `/data/other`
- **WHEN** the agent calls `manage_sources` to attach `/data/trial/ref`
- **THEN** the server refuses the attach, asks the person nothing, and the project has no new source

#### Scenario: A migrated input that the rules refuse shows as refused

- **GIVEN** a source that migration 14 made from the input `/Users/ana`, the home folder
- **WHEN** a client lists the sources of the project
- **THEN** the source shows `refused` with the rule of the home folder, and it has no staged file

### Requirement: The walk of a folder source stages only regular files that are not hidden

The walk of a folder source MUST open each folder and each file by descriptor with the confinement rule of `ReadAccess` of the harness, and MUST list each folder through its descriptor. It MUST skip each entry whose name starts with a dot, each symbolic link, each entry that is not a regular file or a folder, each folder whose identity `(st_dev, st_ino)` is a protected folder of the source rules or a folder above one, and each noise folder: the ignored set of the harness (`node_modules`, `__pycache__`, `.cache`, `.ruff_cache`, `.ipynb_checkpoints`, `.Rproj.user`), `.git`, `.inflexa`, and the scratch trees of the workflow engines and the archive droppings (`work`, `.nextflow`, `.snakemake`, `__MACOSX`). It MUST also skip each file that the harness quarantines by its path (`quarantineReason`): AppleDouble `._*` files, partial downloads, editor temporary files, and the files under `__MACOSX` or `.Trash-*`. It MUST read names as bytes and refuse a name that is not valid UTF-8. It MUST NOT stage a file whose path breaks the path rule of the harness. It MUST skip an entry that it cannot read (`EACCES`, `EIO`, and others), and such an entry MUST keep its staged copy and its record. An entry that vanished during the walk (`ENOENT`) is gone. The report of the pass MUST count each skip and each refusal by its reason, with at most 100 paths of each reason, and the reason of a skipped symbolic link MUST tell the person to name the target of the link as a source. A file source MUST stage its file at `files/{base name}`. A depth-first walk MUST sort the entries of each folder by the bytes of the name, with the name of a subfolder compared as the name plus `/`.

#### Scenario: Dot entries and links stay out

- **GIVEN** a folder source with `counts.csv`, `.env`, `.git/config`, and a symbolic link `ref.csv`
- **WHEN** a pass stages the source
- **THEN** only `files/counts.csv` exists under the root of the source

#### Scenario: A swapped folder does not move the walk

- **GIVEN** a folder source whose subfolder `raw` a writer swaps for a symbolic link to the home folder during a pass
- **WHEN** the pass lists `raw`
- **THEN** the pass stages no file of the home folder

#### Scenario: The walk order is the order of the records

- **GIVEN** a folder source with the file `data.csv` and the folder `data` that holds `x.csv`
- **WHEN** a pass walks the source
- **THEN** the walk gives `data.csv` before `data/x.csv`, the order of `COLLATE "C"`

#### Scenario: A skipped noise folder is in the report

- **GIVEN** a folder source with `counts.csv` and a noise folder `node_modules`
- **WHEN** a pass stages the source
- **THEN** the report of the pass counts `node_modules` as a skipped noise folder

#### Scenario: Quarantined names and engine trees are not staged

- **GIVEN** a folder source with `counts.csv`, `._counts.csv`, `reads.bam.part`, and the folders `work/` and `__MACOSX/`
- **WHEN** a pass stages the source
- **THEN** only `files/counts.csv` exists under the root of the source

#### Scenario: An unreadable entry keeps its copy

- **GIVEN** a folder source whose file `a.csv` a pass staged, and whose mode the person then sets to 000
- **WHEN** a pass runs, and the server does not run as root
- **THEN** `files/a.csv` and its record stay, and the report names `a.csv` as unreadable

#### Scenario: A mount of the data root inside a source is skipped

- **GIVEN** a folder source `/data/trial` that holds a bind mount `/data/trial/view` of the data root
- **WHEN** a pass stages the source
- **THEN** no file of the data root is staged, and the report names `view` as a protected folder

#### Scenario: A file source has a path

- **WHEN** a person attaches the file `/data/counts.csv`
- **THEN** the source stages `files/counts.csv`, and its record has the path `counts.csv`

### Requirement: The root of a source is under the sources dir of the channel

The root of a source MUST be `{sources dir}/{sourceId}`, with `files/`, `profile/`, and `.staging/`, where the sources dir is `{data root}/sources` for the production channel and `{data root}/sources-dev` for the dev channel. The sources dir and each root MUST have the mode `0700`. Under `files/`, each folder MUST have the mode `0755` and each file the mode `0444`. The package farm of a source MUST be `source-{sourceId}` in the production channel and `source-dev-{sourceId}` in the dev channel. The staged bytes, the pending profile, and the report of the last pass MUST be kept for each channel. A source id MUST be a UUIDv7 that the call site mints, and the server MUST never use it again.

#### Scenario: Two channels stage apart

- **GIVEN** a source of `agent.db`, which the dev and the production channels share
- **WHEN** the server of each channel runs a pass of the source
- **THEN** each pass writes only under the sources dir of its own channel, only the records of its own Postgres, and only the state of its own channel

#### Scenario: Another user cannot reach a staged file

- **GIVEN** a staged file of source `s1`, and another user of the machine who knows the id `s1`
- **WHEN** that user opens `{sources dir}/s1/files/counts.csv`
- **THEN** the open fails with a permission error

### Requirement: Staging links each file, and copies only a file that cannot be linked

A pass MUST stage a file as a hard link to the file of the person: it MUST link the path of the file that the confinement rule opened into `.staging/` of the root, and MUST compare the `(dev, ino)` of the new link with the `fstat` of the open descriptor as `bigint`. When they differ, it MUST remove the link and try the file again at the end of the pass. When the link fails with `EXDEV`, `EPERM`, `EACCES`, `EMLINK`, `ENOTSUP`, or `EOPNOTSUPP`, it MUST copy the bytes from the open descriptor. It MUST never clone a file and MUST never stage a file by a symbolic link or a junction. It MUST hash the bytes from the open descriptor. It MUST rename the entry from `.staging/` to `files/{path}`. It MUST set no mode on a linked file, and MUST give a copied file the mode `0444`. A removal of a staged file MUST only unlink its name under the root. At its start, after the source rules pass, a pass MUST make `files/` when it is absent and MUST empty `.staging/`. The server MUST probe a link once for each process, by a link of a probe file inside the sources dir. The add routes and the probe routes MUST give `copyWarning`, and the approval request of `manage_sources` MUST show it, when the sources dir cannot link or the source is on another device than the sources dir. They MUST decide it after the source rules pass, from the `stat` of the source and the probe. The report of a pass MUST count the files that it copied and their bytes (`copied`, `copiedBytes`), and the view of a source MUST give the copy warning when the last pass copied a file.

#### Scenario: A linked file is the file of the person

- **GIVEN** a source `/data/trial` on the device of the sources dir, with the file `counts.csv`
- **WHEN** a pass stages the source
- **THEN** `files/counts.csv` has the inode of `/data/trial/counts.csv`, the disk holds no second copy, and the mode of `/data/trial/counts.csv` is unchanged

#### Scenario: An edit in place changes the staged bytes until the next pass

- **GIVEN** a linked file `counts.csv` with its hash
- **WHEN** the person writes into the source file in place
- **THEN** the bytes under `files/counts.csv` are the new bytes, the record keeps the old hash until the next pass, and the next pass writes the new hash and marks the profile pending

#### Scenario: A replace by a rename keeps the old bytes until the next pass

- **GIVEN** a linked file `counts.csv` with its hash
- **WHEN** an editor writes a new `counts.csv` and renames it over the old one
- **THEN** `files/counts.csv` keeps the old bytes and the old hash, and the next pass links the new file and marks the profile pending

#### Scenario: A swapped parent folder does not change the link

- **GIVEN** a source file that a pass opened, and a writer that swaps its parent folder for a symbolic link to another tree after the open
- **WHEN** the pass links the path of the file
- **THEN** the inode of the link is not the inode of the open descriptor, the pass removes the link, and no file of the other tree is staged

#### Scenario: A file that cannot be linked is copied and reported

- **GIVEN** a folder source with a file that another user owns and that the person cannot write, on Linux with `protected_hardlinks`
- **WHEN** a pass stages the source
- **THEN** the file is a copy with the mode `0444`, the report counts it in `copied`, and the view of the source gives the copy warning

#### Scenario: A source on another volume is copied with a warning

- **WHEN** a client attaches a source on another device than the sources dir
- **THEN** the response has a `copyWarning`, and a pass stages the bytes by a copy

#### Scenario: A refused path gets no probe

- **WHEN** a client sends a probe for the home folder
- **THEN** the server answers 400 `validation_error`, and opens no file of the home folder

### Requirement: A file that changes during its stage keeps no hash

A pass MUST read the `fstat` of the open source file before its link or copy, and the `fstat` of the descriptor and the `lstat` of the path after it. When `dev`, `ino`, `size`, `mtimeNs`, or `ctimeNs` changed, it MUST remove the temporary file, keep the record with no hash, and try the file again at the end of the pass, at most two more times. A file that changes on each try MUST keep no hash, and the source MUST report it.

#### Scenario: A write during the stage is not paired with a hash

- **GIVEN** a source file that a program writes during each stage
- **WHEN** a pass stages the source
- **THEN** the record of the file has no hash, and the source reports the file

### Requirement: The record of a staged file names its bytes

For each staged file, the server MUST write a record of `cortex_source_files` with the version tag `{size}:{mtimeNs}:{ctimeNs}` of the source file, with no device and no inode number, because both change when a disk is connected again, the size, the SHA-256 of the staged bytes, and `staged_at`. It MUST clear the hash in a committed write before it changes or removes the bytes, and it MUST write the hash after the rename. When the record has an equal version tag and a hash, and the staged file exists, the stage of the file MUST end with no copy.

#### Scenario: An unchanged file is not copied again

- **GIVEN** a staged file whose source has the same version tag
- **WHEN** a pass runs
- **THEN** the pass copies no byte of that file, and its record keeps its `staged_at`

#### Scenario: A staged file that a person deleted is staged again

- **GIVEN** a record with a hash whose staged file a person deleted under the root
- **WHEN** a pass runs
- **THEN** the pass stages the file again, and its record has a hash

#### Scenario: An edit with the same size is staged again

- **WHEN** the person changes a byte of a staged source file in place
- **THEN** the next pass stages the file again, and its record has the new hash

### Requirement: A pass reads the records in pages and merges them with the walk

A pass MUST read the records of its source in keyset pages of at most 1000 paths in the order `path COLLATE "C"`, MUST walk the source in the byte order of the UTF-8 encoding of its paths, and MUST merge the two streams with no list of the whole source in memory. It MUST clear the hashes of one page in one statement and write the hashes of one page in one statement. At most 2 passes MUST run at a time, and a pass MUST copy at most 4 files at a time. A pass MUST write its counts, the skips and refusals of the walk by reason, and at most 100 unstable paths into the report of the channel.

#### Scenario: An unchanged pass reads pages only

- **GIVEN** a source of 5000 files with records of equal tags
- **WHEN** a pass runs
- **THEN** the pass reads the 5 pages that hold its records, and one more page that holds none, and writes no record

### Requirement: A pass mirrors the source and keeps an unreachable source

A pass MUST remove each staged file and its record when the walk of a reachable source no longer finds its file. A source is not reachable when its path is absent or cannot be read, when its `stat` fails with `ESTALE` or `EIO`, when the folder of a folder source with records is empty, or when the parent folder of a file source is absent or empty: an unmounted disk, and an autofs or NFS mount point that stays as an empty folder, look like this. For a source that is not reachable, the pass MUST keep each staged file and its record, and the source MUST show `unreachable`. A file source whose file is absent from a parent folder that holds other entries is gone, and the pass MUST remove its staged file and its record. An empty folder source with no record is an empty source: it is `ready`, and its profile completes as empty. A source whose path is now of the other kind (a file source that is now a folder, or a folder source that is now a file) MUST show `unreachable` and keep its staged files, because the kind of a source is the kind at its attach; a new attach of the path changes the kind.

#### Scenario: A deleted file leaves the staged files

- **WHEN** the person deletes `counts.csv` from a folder source that holds other files, and a pass runs
- **THEN** `files/counts.csv` and its record are gone

#### Scenario: An empty folder to fill later is ready

- **WHEN** a person attaches the empty folder `/data/new-run`, and a pass runs
- **THEN** the source shows `ready` with no staged file, and its profile completes as empty

#### Scenario: An empty mount point keeps the staged files

- **GIVEN** a folder source `/mnt/lab` that a pass staged, and the disk of the mount point `/mnt/lab` is not mounted, thus `/mnt/lab` is an empty folder
- **WHEN** a pass runs
- **THEN** each staged file and its record stay, and the source shows `unreachable`

#### Scenario: A removed disk keeps the staged files

- **GIVEN** a source on an external disk that is not connected
- **WHEN** a pass runs
- **THEN** each staged file stays, and the source shows `unreachable`

### Requirement: One queue for each source, and passes only on an act of the person

The server MUST run each pass and each cleanup of one source in one queue for that source. A pass MUST start only at the attach of the source, at a refresh that a person asks for, and at the open of an analysis chat (for each source of its project). The pass of a chat open MUST take a pass of the same source that waits in its queue and has not started, because that pass reads the source as it is when it starts. Thus repeated chat opens queue at most one pass of a source behind the pass that runs. A start of the server MUST stage nothing. A pass MUST wait for the Postgres pool of the runtime, and MUST NOT wait for a transfer of the package store. No turn and no run launch MUST wait for a pass.

#### Scenario: Two refreshes queue

- **GIVEN** a pass of source `s1` that runs
- **WHEN** a client asks for a refresh of `s1`
- **THEN** a second pass runs after the first

#### Scenario: Repeated chat opens queue one pass of a source

- **GIVEN** a pass of source `s1` that runs
- **WHEN** three chat opens of an analysis of its project come before the pass ends
- **THEN** one more pass of `s1` runs after the first, and a later refresh queues its own pass

#### Scenario: A turn does not wait

- **GIVEN** a pass of a large source that runs
- **WHEN** the person sends a message in an analysis of the project
- **THEN** the turn starts, and each file that the pass did not rename yet reads as absent

### Requirement: A pending profile survives a stop

A pass MUST mark the profile of its source pending, for its channel, in a committed write before it changes a record or a staged file: at its start when it is the first pass of the source in the channel, when the profile of the source is absent, or when the profile is `failed` and the pass comes from an attach or a refresh, and else before its first clear of a hash of a file that changed, appeared, or went. Thus a stop during a pass never leaves a changed record with no mark. A pass of a chat open MUST NOT retry a failed profile. A pass of a refused source MUST NOT set the mark, and the trigger and the start sweep MUST skip a refused source. The server MUST call `triggerSourceProfile` of the harness for a pending source after a 500 ms debounce, in the queue of the source, when the runtime is ready and the sandbox gate passes, with the local auth of its background work. It MUST clear the mark when the harness gives `started`, `requested`, or `completed`. The start sweep MUST arm the trigger of each pending source of its channel.

#### Scenario: An open with no change triggers nothing

- **GIVEN** a source with a completed profile and no change on disk
- **WHEN** a person opens an analysis chat of the project
- **THEN** a pass runs, and no profile starts

#### Scenario: A stop between the pass and the trigger

- **GIVEN** a pass that changed a file and set the mark
- **WHEN** the server stops before the trigger, and starts again
- **THEN** the profile of the source starts after the start sweep

#### Scenario: A stop during a pass keeps the mark

- **GIVEN** a pass that wrote the hash of a changed file
- **WHEN** the server stops before the end of the pass, and starts again
- **THEN** the profile of the source starts after the start sweep

#### Scenario: A refused source starts no profile

- **GIVEN** a source that the source rules refuse, with no staged file
- **WHEN** a pass runs, and the server starts again
- **THEN** no profile of the source starts

#### Scenario: A refresh retries a failed profile

- **GIVEN** a source whose profile is `failed`, with no change on disk
- **WHEN** a person asks for a refresh
- **THEN** the profile of the source starts again

#### Scenario: A chat open does not retry a failed profile

- **GIVEN** a source whose profile is `failed`, with no change on disk
- **WHEN** a person opens an analysis chat of the project, two times
- **THEN** a pass runs each time, and no profile starts

### Requirement: A source with no project is deleted

A detach MUST take the lock of the project (`project-view`), and MUST refuse with 409 `busy` and `details.reasons` while an analysis of the project has live work, because a sandbox of that work mounts the root of the source. When a detach leaves a source with no project, the server MUST delete its row in the transaction of the detach, with the guard that no link remains in the delete statement. After the commit, in the queue of the source and after each queued pass, it MUST cancel the pending trigger of the source, call `removeSourceProfiles` for it, delete its records from `cortex_source_files`, remove its package farm, and remove its root last. A queued pass of a source whose row is gone MUST write nothing.

#### Scenario: The last detach deletes the source

- **GIVEN** source `s1` attached only to project `p1`
- **WHEN** a client detaches `s1` from `p1`
- **THEN** the profile, the records, the farm, the root, and the row of `s1` are gone

#### Scenario: A detach during a run

- **GIVEN** source `s1` of project `p1`, and a run of an analysis of `p1` whose workflow is live
- **WHEN** a client detaches `s1` from `p1`
- **THEN** the server answers 409 `busy` with the reason `run`, and `s1` stays

### Requirement: The start sweep ends each disagreement of the stores

At each start, the server MUST run the sweep in the background at the ready edge of the runtime, and MUST serve each route during the sweep. The queues of the sources MUST start after the sweep. The sweep MUST delete each source row with no project the same as a detach; MUST remove each real folder of the sources dir whose name is a UUIDv7 and names no source row, after it removes its profile, its records, and its farm; MUST remove the profile of each source id of its Postgres that SQLite does not hold, and the records of those ids with one statement for each chunk of ids; and MUST run the orphan reconcile of the source ledger. It MUST NOT follow a symbolic link in the sources dir. A source row with no root folder MUST stay. A sweep that fails MUST log its error, and the queues of the sources MUST start in each case.

#### Scenario: A setup route serves during the sweep

- **GIVEN** a server whose start sweep runs
- **WHEN** a client calls a route under `/api/v1/setup`
- **THEN** the route answers with no wait for the sweep

#### Scenario: The sweep removes a root with no row

- **GIVEN** a folder of the sources dir whose name is a UUIDv7 that names no source
- **WHEN** the server starts
- **THEN** the folder, its profile, and its records are gone

#### Scenario: The sweep removes records with no row and no folder

- **GIVEN** records of `cortex_source_files` for a source id that SQLite does not hold, with no folder
- **WHEN** the server starts
- **THEN** those records are gone

#### Scenario: A failed sweep starts the queues

- **GIVEN** a start sweep whose read of Postgres fails
- **WHEN** a client attaches a source
- **THEN** the server logs the error of the sweep, and the pass of the source runs

### Requirement: A large source raises an alert and is staged

A pass MUST NOT fail for the size of a source. It MUST keep the staged bytes of the source for its channel. When they pass 500 GB, the source view MUST give `sizeAlert: true`, and the server MUST log the alert once for each pass.

#### Scenario: A source of 600 GB

- **WHEN** a pass stages a source of 600 GB
- **THEN** each file is staged, and the source view gives `sizeAlert: true`

### Requirement: The routes and the commands of the sources

The server MUST give `GET`, `POST`, and `DELETE` under `/api/v1/projects/:projectId/sources`, `GET /api/v1/projects/:projectId/sources/:sourceId` (the view of one source with the whole report of its last pass), `POST /api/v1/projects/:projectId/sources/:sourceId/refresh`, and `POST /api/v1/projects/:projectId/sources/link-probe`. A source view MUST carry the id, the path, the kind, `state` (`staging` with `{ done, total }`, `ready`, `unreachable`, or `refused` with its rule), the staged count, `stagedBytes`, `sizeAlert`, the report of the last pass, the state of the profile, and the model cost of the profile from the usage rows of the source. A view of the list MUST carry `lastPassCounts`, the counts of the report only, thus its size does not grow with the paths of a report. The view of one source MUST carry `lastPass`, the whole report, with at most 100 paths of each reason. `total` MUST be the file count of the last pass of the channel, or `null` before the first pass, because a walk that streams knows no count until it ends. Each client MUST show each path of a source view and of a report with each control character, line or paragraph separator, and bidi format character written as `\u{hex}`, and each other character as it is, with no quotes: the TUI and the commands through one function in `src/lib/` beside the name rule, and Flamme with the same rule. Thus `données` shows as it is, and a bidi mark cannot reorder the path. The commands `inflexa source ls|add|rm|refresh [--project <p>]` MUST be clients of these routes. Without `--project`, a command MUST use the project of the nearest folder at or above its working folder that has a marker, and MUST refuse with a message that asks for `--project` when that folder has no project or no such folder exists. `source rm` MUST match a source by its stored path or by the real path of its argument. The routes under `{A}/inputs` and the commands `inflexa inputs` and `inflexa profile` MUST be absent.

#### Scenario: Add a source to the project of the folder

- **GIVEN** the folder `/data/trial` with its project `trial`
- **WHEN** `inflexa source add counts.csv` runs in `/data/trial`
- **THEN** project `trial` has the source `/data/trial/counts.csv`

#### Scenario: A folder with no project

- **GIVEN** the folder `/data/new` with no project
- **WHEN** `inflexa source add counts.csv` runs in `/data/new`
- **THEN** the command asks for `--project`, exits non-zero, and makes no project

#### Scenario: A command in a subfolder of a project folder

- **GIVEN** the folder `/data/trial` with its project `trial`, and the subfolder `/data/trial/raw` with no marker
- **WHEN** `inflexa source add counts.csv` runs in `/data/trial/raw`
- **THEN** project `trial` has the source `/data/trial/raw/counts.csv`

#### Scenario: Remove a source on a gone disk

- **GIVEN** a source on an external disk that is not connected
- **WHEN** `inflexa source rm /Volumes/lab/counts` runs
- **THEN** the source leaves the project

### Requirement: A project holds at most 64 sources

The harness mounts at most 64 sources in a sandbox, the first in the order of the view. The server MUST refuse an attach that makes a project hold more than 64 sources with 409 `too_many_sources`, with the count, and with a message that asks the person to name the folder that holds the files. A source that the project holds already MUST NOT count again. `inflexa new` with paths, `POST /api/v1/analyses` with paths, the TUI picker, Flamme, and `manage_sources` MUST obey the same limit, and a refused creation MUST make no analysis and no project. The view and the source list MUST give the sources in the order of their attach to the project, newest first. A project that migration 14 left with more than 64 sources MUST keep each source, and the source list MUST tell the person that only the 64 newest sources mount.

#### Scenario: The 65th source is refused

- **GIVEN** project `p1` with 64 sources
- **WHEN** a client attaches the file `/data/trial/s65.csv` to `p1`
- **THEN** the server answers 409 `too_many_sources`, the message asks for the folder, and `p1` keeps 64 sources

#### Scenario: A creation with too many paths

- **WHEN** `inflexa new qc` runs with 65 file paths in a folder with no project
- **THEN** the command exits with the message of `too_many_sources`, and no analysis and no project exist

#### Scenario: The newest attach mounts first

- **GIVEN** project `p1` with the source `s1`, and then the source `s2` attached later
- **WHEN** the harness resolves the view of an analysis of `p1`
- **THEN** the view gives `s2` before `s1`

#### Scenario: A migrated project above the limit

- **GIVEN** a project that migration 14 left with 70 sources
- **WHEN** a client lists its sources
- **THEN** the list gives 70 sources, and tells that only the 64 newest mount

### Requirement: The agent attaches a source only after the approval of the person

The conversation agent MUST have `manage_sources` in place of `manage_inputs`. It MUST list and attach the sources of the project of the analysis, and MUST detach none. It MUST ask the person before each attach, also of a path in the folder of the analysis, MUST show the real path and the copy warning of the path in the request, and MUST offer no standing grant. It MUST read the limit of 64 sources before the request. The attach MUST take only the real paths of the request that the person approved for that call and its project: a call whose check refused at the request, and whose path the disk then gives, attaches nothing. An attach MUST queue the pass of each attached source, the same as the attach route. A runtime that no server holds has no queue: its attach queues nothing, and the next chat open through the server queues the pass. It MUST have no `allowCopy` parameter, because the approval of the person covers the copy. The agent policy MUST be `auto` for `source ls` with `--project` and `--json` in `safeFlags`, `blocked` for `source add` and `source rm`, `approval` for `source refresh`, `blocked` for `analysis set-project`, and `blocked` for `relocate`, because a relocate rewrites the path of a source and thus what each analysis of its project reads.

#### Scenario: An attach in the folder of the analysis waits for the person

- **WHEN** the agent calls `manage_sources` to attach the folder of the analysis
- **THEN** the person sees the approval request, and the project has no new source until the person approves

#### Scenario: A path that appears after the check attaches nothing

- **GIVEN** the agent calls `manage_sources` to attach `later`, which does not exist, thus the tool asks nothing
- **WHEN** the folder `later` appears before the attach runs
- **THEN** the tool attaches nothing, and the project has no new source

#### Scenario: No standing grant

- **GIVEN** a person who approved one attach of the agent
- **WHEN** the agent calls `manage_sources` to attach another path
- **THEN** the person sees a new approval request

#### Scenario: The agent cannot detach

- **WHEN** the agent asks `manage_sources` to detach a source
- **THEN** the tool refuses, and the source stays

#### Scenario: The agent cannot rewrite a source path

- **WHEN** the agent runs `inflexa relocate --from /data/trial/counts --to /Users/me/Documents` through `run_inflexa`
- **THEN** the policy refuses the command, and the source keeps its path

#### Scenario: The agent cannot move an analysis

- **WHEN** the agent runs `inflexa analysis set-project p2` through `run_inflexa`
- **THEN** the policy refuses the command, and the project of the analysis stays

### Requirement: The sources work on native Windows

On win32 the server MUST store the real path of a source in the canonical win32 form of `sources.path`, as `realpath` gives it (the case of the disk, with each junction, link, and 8.3 name resolved, and the UNC form of a mapped network drive). The CLI MUST read the form of a stored path from its text, never from the platform of the process. The source rules MUST refuse each drive root and each UNC share root with the rule `root_or_home`, and MUST compare identities as `(dev, ino)` of a `bigint` `stat` on each platform. For an attach of the agent on win32, the server MUST compare the real path with the joined path with no regard to case, and MUST refuse each other difference with `not_real_path`. A lookup of a source by a path that the person gives MUST resolve the path first, and on win32 MUST compare an unresolved path with the stored paths with no regard to case. On win32 a pass MUST use the `realpath` rule of the confinement of the harness, MUST count a junction as a link, MUST match the ignored folder names with no regard to case, MUST link each file with `CreateHardLinkW` (through `fs.link`) and make no symbolic link and no junction, MUST set no mode on the sources dir, a root, a folder, or a file, and MUST count a file whose open or rename fails with `EBUSY` or `EPERM` as a file that could not stage, with its record kept with no hash.

#### Scenario: A win32 source keeps the case of the disk

- **GIVEN** the folder `C:\Data\Trial` on NTFS
- **WHEN** a client attaches `c:\data\trial`
- **THEN** the source has the path `C:\Data\Trial`, and a second attach of `C:\DATA\TRIAL` gives the same source

#### Scenario: A drive root is refused

- **WHEN** a client on win32 attaches `D:\` or `\\srv\share`
- **THEN** the server answers 400 `validation_error` with the rule `root_or_home`, and the project has no new source

#### Scenario: A staged file in use is tried again

- **GIVEN** a staged file of a source that another process holds open on win32, and a change of its source file
- **WHEN** a pass stages the file and the rename fails with `EBUSY`
- **THEN** the record keeps no hash, the report counts the file, and the next pass stages it when the file is free

#### Scenario: The record keys keep the slash on win32

- **GIVEN** a folder source `C:\trial` with the file `C:\trial\raw\a.csv`
- **WHEN** a pass stages it
- **THEN** the record has the path `raw/a.csv`, and the staged file is `{root}\files\raw\a.csv`
