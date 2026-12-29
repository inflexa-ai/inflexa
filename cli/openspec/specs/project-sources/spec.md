# project-sources Specification

## Purpose
TBD - created by archiving change mandatory-project. Update Purpose after archive.

## Requirements

### Requirement: The entry of an item is fixed at its add

Each item MUST have an entry: the name of the item in the staged tree of its source. A file item MUST stage at `files/{entry}`, and a folder item MUST stage its tree at `files/{entry}/{path in folder}`. The staged tree MUST be organized by source folder: one folder for each distinct parent folder of added files, named after that parent folder (`{mountDir}/{fileName}`), and an added folder keeps its own name (`{mountDir}`). Only two distinct folders with the same folded name get a short deterministic suffix (`{name}-{8hex}`). If a case clash within one folder or an uncleaned tombstone blocks a file's path under its parent's mount, that file falls back to an isolated `{name}-{12hex}` mount derived from its item id so the add never fails or reuses a tombstoned entry. The server MUST decide the entry in the transaction of the add, and MUST never change it on an existing row. An entry MUST never be empty. An item that the source holds already MUST NOT be added again, and keeps its entry.

#### Scenario: Files of one folder share one staged folder

- **GIVEN** project `p1` with no source
- **WHEN** a person adds `/a/study/counts.csv` and `/a/study/meta.csv`
- **THEN** the entries are `study/counts.csv` and `study/meta.csv`, both under `files/study/`

#### Scenario: Two folders with the same name get a short suffix

- **GIVEN** the Local files source of `p1` with the item `/a/x/counts.csv` and its entry `x/counts.csv`
- **WHEN** a person adds `/b/x/counts.csv`
- **THEN** the new item has the entry `x-<8hex>/counts.csv`, and the first item keeps `x/counts.csv`

#### Scenario: An entry never lands inside another entry

- **GIVEN** the item `/d/y`, a folder, with the entry `y`
- **WHEN** a person adds `/d/y/counts.csv`
- **THEN** the file item gets `y-<8hex>/counts.csv`, and no entry is under the entry `y`

#### Scenario: An entry stays when items come and go

- **GIVEN** the items `/a/x/counts.csv` (entry `x/counts.csv`) and `/b/x/counts.csv` (entry `x-<8hex>/counts.csv`)
- **WHEN** a person removes the first item
- **THEN** the second item keeps the entry `x-<8hex>/counts.csv`, and its PROV path stays `/project/{sourceId}/x-<8hex>/counts.csv`

#### Scenario: A file item has a path

- **WHEN** a person adds the file `/data/counts.csv`
- **THEN** the source stages `files/data/counts.csv`, and its record has the path `data/counts.csv`

### Requirement: One key for each item, and only a relocate rewrites it

The server MUST store the canonical real path of each item, unique in its source. A passive heal of an anchor MUST NOT rewrite the path of an item. Only `inflexa relocate` MUST rewrite the path of each item at or under its old prefix, in its transaction. When a whole parent folder moves keeping its folder name and no other parent folder shares its mount, the moved item keeps its id and entry; when a relocate changes an item's parent folder or splits a parent folder, the server MUST tombstone the old row and insert a new live row under the mount of the new parent folder so a mount never holds two distinct parent folders. When the new path of a moved item is already a live item of the same source, the moved item MUST become a tombstone, and the next pass MUST remove the staged files of its entry, the same as a remove.

#### Scenario: A later anchor does not split an item

- **GIVEN** the item `/data/trial/counts` of project `p1`, added when `/data/trial` had no anchor
- **WHEN** the first analysis of project `p2` is made in `/data/trial`
- **THEN** the item of `p1` keeps its path and its entry

#### Scenario: A passive heal keeps the item paths

- **GIVEN** the item `/data/trial/counts` of project `p2`, and the anchored folder `/data/trial-v1` that was at `/data/trial` before a move, with a new folder at `/data/trial`
- **WHEN** the anchor of `/data/trial-v1` heals to its new path
- **THEN** the item of `p2` keeps the path `/data/trial/counts`

#### Scenario: A relocate moves the items

- **GIVEN** the item `/data/trial/counts` with the entry `counts`, and the anchored folder `/data/trial`
- **WHEN** the person moves the folder to `/archive/trial`, and runs `inflexa relocate --from /data/trial --to /archive/trial`
- **THEN** the item has the path `/archive/trial/counts`, the same id, and the entry `counts`

#### Scenario: A relocate onto an item of the same source

- **GIVEN** the items `/a/b/x` (entry `x`) and `/a/c/x` (entry `c/x`) of one source
- **WHEN** the person runs `inflexa relocate --from /a/b --to /a/c`
- **THEN** one item `/a/c/x` with the entry `c/x` stays, and the next pass removes the staged files of the entry `x`

### Requirement: The server refuses an item that exposes the machine, the CLI, or an analysis output

The server MUST refuse with 400 `validation_error` an item whose given path has a segment that starts with a dot, or whose canonical real path does not resolve; breaks the path rule of the harness (the length and the forbidden characters, each control character among them), on each segment of the host path split with the separator of its form; is the root folder, the home folder, or a folder that holds the home folder; is, holds, or is under the data root, the default data root, or the config folder of the CLI; or has a segment that starts with a dot. It MUST normalize each given path (a relative path of the agent joined to the real path of the folder of the analysis first), apply the dot rule to the normalized path, then resolve it with `realpath(3)`, which opens no file, and then apply the rules to the real path. It MUST decide "is", "holds", and "is under" by the identity `(dev, ino)` of a `bigint` `stat` of the item and of each folder above it, against the identity of each protected folder and of each folder above it. For an add of the agent, the server MUST join a relative path to the real path of the folder of the analysis, MUST resolve the real path and apply the rules before it asks the person, and MUST refuse the add when the real path is not the joined or the given path. A refused item MUST add no row. A pass MUST apply the rules again to each item before it makes or writes a file of that item, and MUST record the rule that refuses an item in the state of the item. A refused item MUST stage nothing. When it has staged files from an earlier pass, the pass MUST mark the profile pending, clear the hashes of its records, rename its entry to `.trash/` under the publish lock, and then delete the records. The other items of the source MUST stage. For an item with no pass, the item list MUST apply to the stored path the rules that read no disk: the dot rule, the path rule, and a compare with the real paths of the protected folders.

#### Scenario: The home folder is refused

- **WHEN** a client adds the home folder as an item
- **THEN** the server answers 400 `validation_error`, and the source has no new item

#### Scenario: The data root is refused

- **GIVEN** the data root `/data/inflexa`
- **WHEN** a client adds `/data` as an item
- **THEN** the server answers 400 `validation_error`

#### Scenario: The output of an analysis is refused

- **WHEN** a client adds `/data/trial/.inflexa/analyses/qc/runs`
- **THEN** the server answers 400 `validation_error`, and the source has no new item

#### Scenario: A file item with a dot is refused

- **WHEN** a client adds `/data/trial/.env`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A second path to the home folder is refused

- **GIVEN** the bind mount `/mnt/home-view` of the home folder
- **WHEN** a client adds `/mnt/home-view` as an item
- **THEN** the server answers 400 `validation_error`, and the source has no new item

#### Scenario: A path that does not resolve is refused

- **WHEN** a client adds `/data/trial/gone`, which does not exist
- **THEN** the server answers 400 `validation_error`, and the source has no new item

#### Scenario: A relative path of the agent joins the folder of the analysis

- **GIVEN** analysis `a1` in the folder `/data/trial`, which holds the folder `counts`
- **WHEN** the agent calls `manage_sources` to add `counts`, and then `./counts`
- **THEN** each approval request shows `/data/trial/counts`

#### Scenario: A link cannot carry an add of the agent

- **GIVEN** the symbolic link `/data/trial/ref` to the folder `/data/other`
- **WHEN** the agent calls `manage_sources` to add `/data/trial/ref`
- **THEN** the server refuses the add, asks the person nothing, and the source has no new item

#### Scenario: A migrated input that the rules refuse shows as refused

- **GIVEN** an item that migration 14 made from the input `/Users/ana`, the home folder
- **WHEN** a client lists the items of the project
- **THEN** the item shows `refused` with the rule of the home folder, and it has no staged file

#### Scenario: A refused item does not stop the other items

- **GIVEN** a Local files source with the item `/data/x.csv` and an item that migration 14 made from `/data/trial/.inflexa/analyses/qc/data`
- **WHEN** a pass runs
- **THEN** `files/data/x.csv` is staged, and the state of the second item is `refused` with its rule

#### Scenario: An item refused after a pass loses its staged files

- **GIVEN** a staged folder item, whose real path a later bind mount places under the data root
- **WHEN** a pass runs
- **THEN** the item shows `refused` with the rule, its staged files and its records are gone, and the profile of the source is pending

### Requirement: The walk of a folder item stages only regular files that are not hidden

The walk of a folder item MUST open each folder and each file by descriptor with the confinement rule of `ReadAccess` of the harness, and MUST list each folder through its descriptor. It MUST skip each entry whose name starts with a dot, except the metadata files of a Zarr store of version 2 (`.zgroup`, `.zarray`, `.zattrs`, `.zmetadata`), because no reader opens the store without them. It MUST also skip each symbolic link, each entry that is not a regular file or a folder, each folder whose identity `(dev, ino)` is a protected folder of the source rules or a folder above one, and each noise folder: the ignored set of the harness (`node_modules`, `__pycache__`, `.cache`, `.ruff_cache`, `.ipynb_checkpoints`, `.Rproj.user`), `.git`, `.inflexa`, and the scratch trees of the workflow engines and the archive droppings (`work`, `.nextflow`, `.snakemake`, `__MACOSX`). It MUST also skip each file that the harness quarantines by its path (`quarantineReason`): AppleDouble `._*` files, partial downloads, editor temporary files, and the files under `__MACOSX` or `.Trash-*`. It MUST read names as bytes and refuse a name that is not valid UTF-8. It MUST NOT stage a file whose path breaks the path rule of the harness. It MUST skip an entry that it cannot read (`EACCES`, `EIO`, and others), and such an entry MUST keep its staged copy and its record. An entry that vanished during the walk (`ENOENT`) is gone. The report of the pass MUST count each skip and each refusal by its reason, with at most 100 paths of each reason, and the reason of a skipped symbolic link MUST tell the person to add the target of the link as an item. A pass MUST walk the items in the byte order of their sort keys: the entry of a file item, and the entry and then `/` of a folder item. A depth-first walk MUST sort the entries of each folder by the bytes of the name, with the name of a subfolder compared as the name plus `/`, thus the walk gives the record keys `{entry}/{path in folder}` in the order of `COLLATE "C"`. Of two or more names of one folder with one fold (the NFC form and the case fold of the entries), it MUST stage the name that has a record already, else the first in byte order, and skip each other one with the reason `case_clash` in the report.

#### Scenario: Dot entries and links stay out

- **GIVEN** a folder item with the entry `trial`, with `counts.csv`, `.env`, `.git/config`, and a symbolic link `ref.csv`
- **WHEN** a pass stages the source
- **THEN** only `files/trial/counts.csv` exists for that item under the root of the source

#### Scenario: A swapped folder does not move the walk

- **GIVEN** a folder item whose subfolder `raw` a writer swaps for a symbolic link to the home folder during a pass
- **WHEN** the pass lists `raw`
- **THEN** the pass stages no file of the home folder

#### Scenario: The walk order is the order of the records

- **GIVEN** a folder item with the entry `t`, with the file `data.csv` and the folder `data` that holds `x.csv`
- **WHEN** a pass walks the source
- **THEN** the walk gives `t/data.csv` before `t/data/x.csv`, the order of `COLLATE "C"`

#### Scenario: A folder item sorts with its slash

- **GIVEN** a source with the folder item of the entry `data`, which holds `x.csv`, and the file item of the entry `data.csv`
- **WHEN** a pass walks the source
- **THEN** the walk gives `data.csv` before `data/x.csv`, the order of `COLLATE "C"`

#### Scenario: A later name of the same fold does not replace a staged name

- **GIVEN** a folder item whose file `a.csv` is staged
- **WHEN** the person adds `A.csv` to the folder, and a pass runs
- **THEN** `a.csv` stays staged with its record, and the report counts `A.csv` as skipped with the reason `case_clash`

#### Scenario: Two names that differ only in case

- **GIVEN** a folder item with the files `A.csv` and `a.csv`
- **WHEN** a pass stages the item
- **THEN** `A.csv` is staged, and the report counts `a.csv` as skipped with the reason `case_clash`

#### Scenario: A skipped noise folder is in the report

- **GIVEN** a folder item with `counts.csv` and a noise folder `node_modules`
- **WHEN** a pass stages the source
- **THEN** the report of the pass counts `node_modules` as a skipped noise folder

#### Scenario: Quarantined names and engine trees are not staged

- **GIVEN** a folder item with the entry `t`, with `counts.csv`, `._counts.csv`, `reads.bam.part`, and the folders `work/` and `__MACOSX/`
- **WHEN** a pass stages the source
- **THEN** only `files/t/counts.csv` exists for that item

#### Scenario: An unreadable entry keeps its copy

- **GIVEN** a folder item whose file `a.csv` a pass staged, and whose mode the person then sets to 000
- **WHEN** a pass runs, and the server does not run as root
- **THEN** the staged file and its record stay, and the report names `a.csv` as unreadable

#### Scenario: A mount of the data root inside an item is skipped

- **GIVEN** a folder item `/data/trial` that holds a bind mount `/data/trial/view` of the data root
- **WHEN** a pass stages the source
- **THEN** no file of the data root is staged, and the report names `view` as a protected folder

#### Scenario: A Zarr store of version 2 keeps its metadata

- **GIVEN** an item with the folder `cells.zarr`, which holds `.zgroup`, `X/.zarray`, and `X/0.0`
- **WHEN** a pass runs
- **THEN** the three files are staged, and a file `.env` of the item is not

### Requirement: The root of a source is under the sources dir of the build

The root of a source MUST be `{sources dir}/{sourceId}`, with `files/`, `profile/`, and `.staging/`, where the sources dir is `{data root}/sources` for the production channel and `{data root}/sources-dev` for the dev channel. On POSIX, the sources dir and each root MUST have the mode `0700`, each folder under `files/` the mode `0755`, and each copied file the mode `0444`; a linked file MUST keep the mode of the file of the person. On win32 the CLI MUST set no mode. The package farm of a source MUST be `source-{sourceId}`. The dev build MUST read and write its own SQLite file, `agent.dev.db`, never `agent.db`. A source id MUST be a UUIDv7 that the call site mints, and the server MUST never use it again.

#### Scenario: The dev build has its own database

- **GIVEN** a data root with `agent.db` of a release build
- **WHEN** a dev build starts its server
- **THEN** it opens `agent.dev.db`, and `agent.db` is unchanged

#### Scenario: Another user cannot reach a staged file through the root

- **GIVEN** a staged file of source `s1` on POSIX, and another user of the machine who knows the id `s1`
- **WHEN** that user opens `{sources dir}/s1/files/counts.csv`
- **THEN** the open fails with a permission error

### Requirement: Staging links each file, and copies only a file that cannot be linked

A pass MUST stage a file as a hard link to the file of the person: it MUST link the path of the file that the confinement rule opened into `.staging/` of the root, and MUST compare the `(dev, ino)` of the new link with the `fstat` of the open descriptor as `bigint`. When they differ, it MUST remove the link and try the file again at the end of the pass. It MUST rename a proved link to `files/{path}` before the hash, with the record of the file with no hash, and then take the `fstat` of the descriptor again: that `fstat` MUST be the baseline of the hash and the version tag of the record, because a link and a rename change the change time of the inode on some file systems. A copy MUST hash while it streams into `.staging/`, MUST have the `fstat` of the open of the file as its baseline, and MUST be renamed to `files/{path}` after the check of its baseline. When the link fails with `EXDEV`, `EPERM`, `EACCES`, `EMLINK`, `ENOTSUP`, or `EOPNOTSUPP`, it MUST copy the bytes from the open descriptor, only for an item with the consent of the person to a copy ("A copy needs the consent of the person"). On win32 it MUST copy a file whose mode has no write bit (the read-only attribute), with the same consent. It MUST never clone a file and MUST never stage a file by a symbolic link or a junction. It MUST hash the bytes from the open descriptor, up to the size of the baseline. A removal of a staged file MUST only unlink its name under the root. At its start, a pass MUST make `files/` when it is absent and MUST empty `.staging/`. A staged entry MUST count as a link when its inode is the inode of the file of the item, and as a copy otherwise; no record and no column holds that mark. The server MUST probe a link once for each process, by a link of a probe file inside the sources dir. The add routes and the probe routes MUST give `copyWarning`, and the approval request of `manage_sources` MUST show it, when the sources dir cannot link, the item is on another device than the sources dir, or the item is in the source and its last pass counted an uncopied file. They MUST decide it after the source rules pass, from the `stat` of the item, the probe, and the state of the item. The report of each pass MUST count the staged copies of the source and their bytes (`copied`, `copiedBytes`), the unchanged ones too, and the view of the source MUST give the copy warning while its last report counts a copy.

#### Scenario: A linked file is the file of the person

- **GIVEN** an item `/data/trial` with the entry `trial`, on the device of the sources dir, with the file `counts.csv`
- **WHEN** a pass stages the source
- **THEN** `files/trial/counts.csv` has the inode of `/data/trial/counts.csv`, the disk holds no second copy, and the mode of `/data/trial/counts.csv` is unchanged

#### Scenario: A stable linked file is not staged again

- **GIVEN** a file that a pass linked, with no change after the pass
- **WHEN** the next pass runs
- **THEN** the version tag of the record equals the tag of the file, and the pass links, copies, and hashes nothing

#### Scenario: Another name of the file changes only its change time

- **GIVEN** a linked file of a source, and a second link that another tool makes to the same file
- **WHEN** a pass runs
- **THEN** the pass hashes the file, the hash is equal, the record gets the new tag, and no profile is marked pending

#### Scenario: An edit in place changes the staged bytes until the next pass

- **GIVEN** a linked file `counts.csv` with its hash
- **WHEN** the person writes into the file in place
- **THEN** the staged bytes are the new bytes, the record keeps the old hash until the next pass, and the next pass writes the new hash and marks the profile pending

#### Scenario: A replace by a rename keeps the old bytes until the next pass

- **GIVEN** a linked file `counts.csv` with its hash
- **WHEN** an editor writes a new `counts.csv` and renames it over the old one
- **THEN** the staged file keeps the old bytes and the old hash, and the next pass links the new file and marks the profile pending

#### Scenario: A swapped parent folder does not change the link

- **GIVEN** a file of an item that a pass opened, and a writer that swaps its parent folder for a symbolic link to another tree after the open
- **WHEN** the pass links the path of the file
- **THEN** the inode of the link is not the inode of the open descriptor, the pass removes the link, and no file of the other tree is staged

#### Scenario: A file that cannot be linked is copied and reported

- **GIVEN** a folder item with the consent to a copy, with a file that another user owns and that the person cannot write, on Linux with `protected_hardlinks`
- **WHEN** a pass stages the source, and a later pass finds no change
- **THEN** the file is a copy with the mode `0444`, the report of each pass counts it in `copied`, and the view of the source gives the copy warning

#### Scenario: An item on another volume is copied with a warning

- **WHEN** a client adds an item on another device than the sources dir, with `copy` that names its path
- **THEN** the response has a `copyWarning`, and a pass stages the bytes by a copy

#### Scenario: A refused path gets no probe

- **WHEN** a client sends a probe for the home folder
- **THEN** the server answers 400 `validation_error`, and opens no file of the home folder

### Requirement: A file that changes during its stage keeps no hash

A pass MUST compare the `fstat` of the descriptor and the `lstat` of the path after the hash with the baseline. When `dev`, `ino`, `size`, `mtimeNs`, or `ctimeNs` differ, it MUST remove a copy from `.staging/`, keep a published link, keep the record with no hash, and try the file again at the end of the pass, at most two more times. A file that changes on each try MUST keep no hash, and the report MUST name it.

#### Scenario: A write during the stage is not paired with a hash

- **GIVEN** a file of an item that a program writes during each stage
- **WHEN** a pass stages the source
- **THEN** the record of the file has no hash, and the report names the file

#### Scenario: A file that grows during the hash

- **GIVEN** a file of an item that a program appends to with no pause
- **WHEN** a pass stages the source
- **THEN** each hash reads at most the size of its baseline, the pass ends, and the record of the file has no hash

### Requirement: The record of a staged file names its bytes

For each staged file, the server MUST write a record in the table `staged_files` of its SQLite database with the version tag `{size}:{mtimeNs}:{ctimeNs}` of the baseline, with no device and no inode number, because both change when a disk is connected again, the size, the SHA-256 of the staged bytes, and `staged_at`. It MUST clear the hash in a committed write before it changes or removes the staged entry, and it MUST write the hash after the rename. When the record has an equal version tag and a hash, and the staged file exists, the stage of the file MUST end with no link and no copy. For a linked file, the record names the bytes from its pass until the first edit in place after it. The delete of a source MUST delete its records.

#### Scenario: A staged file that a person deleted is staged again

- **GIVEN** a record with a hash whose staged file a person deleted under the root
- **WHEN** a pass runs
- **THEN** the pass stages the file again, and its record has a hash

#### Scenario: An edit with the same size is staged again

- **WHEN** the person changes a byte of a file of an item in place
- **THEN** the next pass writes the new hash into its record

#### Scenario: A deleted source leaves no record

- **WHEN** a person deletes a source with staged files
- **THEN** the database holds no record of that source

### Requirement: A pass reads the records in pages and merges them with the walk

A pass MUST read the records of its source in keyset pages of at most 1000 paths in the order `path COLLATE "C"`, MUST walk the items in the byte order of the UTF-8 encoding of their record keys, and MUST merge the two streams with no list of the whole source in memory. It MUST clear the hashes of one page in one statement and write the hashes of one page in one statement. At most 2 passes MUST run at a time, and a pass MUST stage at most 4 files at a time. A pass MUST write its counts, the skips and refusals of the walk by reason, and at most 100 unstable paths into the report of the source, and the state and the counts of each item into `source_item_states`, never into the report.

#### Scenario: An unchanged pass reads pages only

- **GIVEN** a source of 5000 files with records of equal tags
- **WHEN** a pass runs
- **THEN** the pass reads the 5 pages that hold its records, and one more page that holds none, and writes no record

### Requirement: A pass mirrors the items and keeps an unreachable item

A pass MUST remove each staged file and its record when the walk of a reachable item no longer finds its file, and MUST remove the staged files and the records of the entry of an item that the source no longer holds. An item is not reachable when its path is absent or cannot be read, when its `stat` fails with `ESTALE` or `EIO`, when the folder of a folder item with records is empty, or when the parent folder of a file item is absent or empty: an unmounted disk, and an autofs or NFS mount point that stays as an empty folder, look like this. For an item that is not reachable, the pass MUST keep each staged file and its record, the report MUST give the item `unreachable` with its reason, and the other items of the source MUST stage. A file item whose file is absent from a parent folder that holds other entries is gone, and the pass MUST remove its staged file and its record. An empty folder item with no record is `ready`. A source with no item, or with only empty items, is `ready`, and its profile completes as empty. An item whose path is now of the other kind (a file item that is now a folder, or a folder item that is now a file) MUST show `unreachable` and keep its staged files, because the kind of an item is the kind at its add; a new add of the path changes the kind.

#### Scenario: A deleted file leaves the staged files

- **WHEN** the person deletes `counts.csv` from a folder item that holds other files, and a pass runs
- **THEN** the staged `counts.csv` and its record are gone

#### Scenario: A removed item leaves the staged files

- **GIVEN** the item `/data/raw` with the entry `raw`, staged
- **WHEN** a person removes the item, and the pass of the remove runs
- **THEN** each staged file under `files/raw/` and its record are gone, and the files of `/data/raw` stay

#### Scenario: An empty folder to fill later is ready

- **WHEN** a person adds the empty folder `/data/new-run`, and a pass runs
- **THEN** the item shows `ready` with no staged file

#### Scenario: An empty mount point keeps the staged files

- **GIVEN** a folder item `/mnt/lab` that a pass staged, and the disk of the mount point `/mnt/lab` is not mounted, thus `/mnt/lab` is an empty folder
- **WHEN** a pass runs
- **THEN** each staged file of the item and its record stay, and the item shows `unreachable`

#### Scenario: A removed disk keeps the staged files

- **GIVEN** an item on an external disk that is not connected, and a second item on the internal disk
- **WHEN** a pass runs
- **THEN** each staged file of the first item stays, the first item shows `unreachable`, and the second item stages

### Requirement: One queue for each source, and passes only on an act of the person

The server MUST run each pass and each cleanup of one source in one queue for that source. A pass MUST start only at the add or the remove of an item, at a refresh that a person asks for, at the open of an analysis chat (for the source of its project), and at the first read: a list of the sources of a project, that the script of the signed-in page asks for, gives a source with no report of a pass. The update from a release with no sources makes such a source, and without that pass the page shows a staging that no work moves. A list with the bearer token, a HEAD request, a prefetch, and a request of the page for an image or a document MUST start no pass, because no script of the page asked for it, and the agent can list the sources with no approval. The server MUST hold at most one first read, waiting or running, for all the sources, thus the first reads leave a pass to the acts of a person. The page lists again while a source stages, and that list starts the next first read. When the last pass of a source failed, a list MUST start no pass of it, thus the source waits for an act of the person or the next start of the server. A first read MUST start no profile. The pass of a chat open MUST take a pass of the same source that waits, for its queue, for the runtime, or for a free pass, and has not started, because that pass reads the source as it is when it starts. Thus repeated chat opens queue at most one pass of a source behind the pass that runs. A start of the server MUST stage nothing. A pass MUST wait for the Postgres pool of the runtime, and MUST NOT wait for a transfer of the package store. No turn and no run launch MUST wait for a pass.

#### Scenario: The first view of a source after an update

- **GIVEN** a source that the update made, with no report of a pass
- **WHEN** the project page lists the sources of its project two times
- **THEN** the list shows `staging`, one pass of the source runs, and no profile starts

#### Scenario: A first read that fails

- **GIVEN** a source with no report, whose pass of any cause failed
- **WHEN** the project page lists the sources again
- **THEN** no pass starts, and the next chat open or refresh queues one

#### Scenario: A list that is not of the project page starts no read

- **GIVEN** a source with no report of a pass
- **WHEN** `inflexa source ls`, a HEAD request, a prefetch, or an image of the page asks for the list
- **THEN** no pass starts

#### Scenario: Lists of many projects hold one first read

- **GIVEN** a server whose runtime is not ready, and projects whose sources have no report
- **WHEN** the page lists the sources of each project
- **THEN** one first read waits, and each other source starts its read at a list after that read ended

#### Scenario: A chat open takes a first read that waits for the runtime

- **GIVEN** a first read that waits for the runtime
- **WHEN** a person opens a chat of the project, and the runtime becomes ready
- **THEN** one pass of the source runs, and its profile starts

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

### Requirement: A person removes an item, and a source goes with its project

A remove of the standing item MUST give 409 `conflict` with a text that says that the project folder cannot be removed. A remove of each other item MUST take the lock of the project (`project-view`), and MUST refuse with 409 `busy` and `details.reasons` while an analysis of the project has live work, because a sandbox of that work mounts the root of the source. Under the lock, it MUST write a tombstone (`removed_at` of the item) in one committed statement, then rename `files/{entry}` to `.trash/{random}` of the root under the publish lock of the source, and then answer. A tombstoned item MUST be skipped by the item list and the walk, and a new add of its path MUST make a new item. The entry of a tombstone MUST NOT be used again while the tombstone row exists. A pass MUST take the publish lock for the check that the items of a batch of files are live and for the rename of those files into `files/`. A pass MUST remove `.trash/` and the records of the entry, mark the profile pending, and only then delete the tombstone row. When the harness refuses the refresh of the facts with `emptied`, the server MUST remove the profile of a source with no item left. An empty root of a source with an item MUST keep the profile, because the folder of that item can be a drive that is not mounted. The server, before it listens, and each pass, at its start, MUST rename the entry of each tombstone that still has `files/{entry}` to `.trash/`. A rename that fails MUST stop the start of the server with an error that names the entry. The delete of a project with no analysis MUST delete its sources in its transaction. After the commit, in the queue of each deleted source and after each queued pass, the server MUST cancel the pending trigger of the source, call `removeSourceProfiles` for it, delete its records from `cortex_source_files`, remove its package farm, and remove its root last. A queued pass of a source whose row is gone MUST write nothing.

#### Scenario: A person removes the last item

- **GIVEN** a source whose one item has notes
- **WHEN** a person removes the item, and its pass ends
- **THEN** the profile, the notes, and the items of the source are gone

#### Scenario: The folder of an item shows no file

- **GIVEN** a source whose one item is a folder with notes
- **WHEN** the folder shows no file, and a pass ends
- **THEN** the profile, the notes, and the items of the source stay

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

### Requirement: A large source raises an alert and is staged

A pass MUST NOT fail for the size of a source. It MUST keep the staged bytes of the source. When they pass 500 GB, the source view MUST give `sizeAlert: true`, and the server MUST log the alert once for each pass.

#### Scenario: A source of 600 GB

- **WHEN** a pass stages a source of 600 GB
- **THEN** each file is staged, and the source view gives `sizeAlert: true`

### Requirement: The routes and the commands of the Local files

The server MUST give `GET /api/v1/projects/:projectId/sources` (the sources of the project, each with its item count and no items), `GET /api/v1/projects/:projectId/sources/:sourceId/items` (the items in the order of their entries, a list with `page` and `perPage` and the envelope of each list of `local-server`), `POST /api/v1/projects/:projectId/sources` with `{ paths }` (adds items to the Local files source, and makes the source at the first add), `DELETE /api/v1/projects/:projectId/sources/:sourceId/items/:itemId` (removes an item), `POST /api/v1/projects/:projectId/sources/:sourceId/refresh` (runs a pass, and gives the view of the source with the whole report of that pass), and `POST /api/v1/projects/:projectId/sources/link-probe`. A source view MUST carry the id, the kind, the name, `state` (`staging` with `{ done, total }` while a pass waits or runs and while the source has no report of a pass, or `ready`), the staged count, `stagedBytes`, `sizeAlert`, `copyWarning`, the state of the profile of the source, and its item count. The commands show the state of the profile; the TUI does not. An item view MUST carry the id, the entry, the path, the kind, and the state of the item from the last pass (`ready`, `unreachable` with its reason, or `refused` with its rule), or the result of the string rules before the first pass. A view of the list MUST carry `lastPassCounts`, the counts of the report only, thus its size does not grow with the paths of a report. The answer of a refresh MUST carry `lastPass`, the whole report, with at most 100 paths of each reason. `total` MUST be the file count of the last pass, or `null` before the first pass. Each client MUST show each path of a view and of a report with each control character, line or paragraph separator, and bidi format character written as `\u{hex}`, and each other character as it is, with no quotes: the TUI and the commands through one function in `src/lib/` beside the name rule, and Flamme with the same rule. The commands `inflexa source ls|add|rm|refresh [--project <p>]` MUST be clients of these routes: `source ls` lists the items with the entry, the path, the kind, and the state of each; `source add <paths>` adds items; `source rm <path|entry>` removes an item; `source refresh` runs a pass of the source. Without `--project`, a command MUST use the project of the nearest folder at or above its working folder that has a marker, and MUST refuse with a message that asks for `--project` when that folder has no project or no such folder exists. `source rm` MUST match an item by its entry, by its stored path, or by the real path of its argument. When a win32 path of the argument does not resolve, `source rm` MUST compare the fold of the argument with the fold of each stored path, with the fold function of `entry_key`, and MUST NOT use `COLLATE NOCASE`. When the fold matches two or more items, it MUST refuse, name each path, and remove nothing. The routes under `{A}/inputs` and the commands `inflexa inputs` and `inflexa profile` MUST be absent.

#### Scenario: Add an item to the project of the folder

- **GIVEN** the folder `/data/trial` with its project `trial`
- **WHEN** `inflexa source add counts.csv` runs in `/data/trial`
- **THEN** the Local files source of `trial` has the item `/data/trial/counts.csv` with the entry `trial/counts.csv`

#### Scenario: A folder with no project

- **GIVEN** the folder `/data/new` with no project
- **WHEN** `inflexa source add counts.csv` runs in `/data/new`
- **THEN** the command asks for `--project`, exits non-zero, and makes no project

#### Scenario: A command in a subfolder of a project folder

- **GIVEN** the folder `/data/trial` with its project `trial`, and the subfolder `/data/trial/raw` with no marker
- **WHEN** `inflexa source add counts.csv` runs in `/data/trial/raw`
- **THEN** the Local files source of `trial` has the item `/data/trial/raw/counts.csv`

#### Scenario: Remove an item on a gone disk

- **GIVEN** an item on an external disk that is not connected
- **WHEN** `inflexa source rm /Volumes/lab/counts` runs
- **THEN** the item leaves the source

#### Scenario: Remove an item by its entry

- **GIVEN** the item `/b/y/counts.csv` with the entry `y/counts.csv`
- **WHEN** `inflexa source rm y/counts.csv` runs
- **THEN** the item leaves the source

#### Scenario: A typed path on win32 matches with the Unicode fold

- **GIVEN** the item `i1` at `D:\Données\x.csv`, and an absent disk `D:`
- **WHEN** `inflexa source rm D:\DONNÉES\x.csv` runs
- **THEN** `i1` leaves the source, which a compare with `COLLATE NOCASE` does not find

#### Scenario: Two fold matches are an ambiguity

- **GIVEN** the items `i1` at `D:\straße\x.csv` and `i2` at `D:\strasse\x.csv`, and an absent disk `D:`
- **WHEN** `inflexa source rm D:\STRASSE\x.csv` runs, and then `inflexa source rm D:\strasse\x.csv`
- **THEN** the first names the paths of `i1` and `i2` and removes nothing, and the second removes `i2` by the exact match

### Requirement: The agent adds an item only after the approval of the person

The conversation agent MUST have `manage_sources` in place of `manage_inputs`. It MUST list the items of the Local files source of the project of the analysis and add an item, and MUST remove none. When the last pass left out links, the list MUST give their count and the way to add their files, and `inflexa source ls` MUST print the same. It MUST ask the person before each add, also of a path in the folder of the analysis, MUST show the real path and the copy warning of the path in the request, and MUST offer no standing grant. The add MUST take only the real paths of the request that the person approved for that call and its project: a call whose check refused at the request, and whose path the disk then gives, adds nothing. An add MUST queue the pass of the source, the same as the add route. A runtime that no server holds has no queue: its add queues nothing, and the next chat open through the server queues the pass. It MUST have no `allowCopy` parameter, because the approval of the person covers the copy. The agent policy MUST be `auto` for `source ls` with `--project` and `--json` in `safeFlags`, `blocked` for `source add` and `source rm`, `approval` for `source refresh`, `blocked` for `analysis set-project`, and `blocked` for `relocate`, because a relocate rewrites the path of an item and thus what each analysis of its project reads.

#### Scenario: An add in the folder of the analysis waits for the person

- **WHEN** the agent calls `manage_sources` to add the folder of the analysis
- **THEN** the person sees the approval request, and the source has no new item until the person approves

#### Scenario: A path that appears after the check adds nothing

- **GIVEN** the agent calls `manage_sources` to add `later`, which does not exist, thus the tool asks nothing
- **WHEN** the folder `later` appears before the add runs
- **THEN** the tool adds nothing, and the source has no new item

#### Scenario: No standing grant

- **GIVEN** a person who approved one add of the agent
- **WHEN** the agent calls `manage_sources` to add another path
- **THEN** the person sees a new approval request

#### Scenario: The agent cannot remove an item

- **WHEN** the agent asks `manage_sources` to remove an item
- **THEN** the tool refuses, and the item stays

#### Scenario: The agent cannot rewrite an item path

- **WHEN** the agent runs `inflexa relocate --from /data/trial/counts --to /Users/me/Documents` through `run_inflexa`
- **THEN** the policy refuses the command, and the item keeps its path

#### Scenario: The agent cannot move an analysis

- **WHEN** the agent runs `inflexa analysis set-project p2` through `run_inflexa`
- **THEN** the policy refuses the command, and the project of the analysis stays

### Requirement: The Local files work on native Windows

On win32 the server MUST store the real path of an item in the canonical win32 form of `source_items.path`, as `realpath` gives it (the case of the disk, with each junction, link, and 8.3 name resolved, and the UNC form of a mapped network drive). The CLI MUST read the form of a stored path from its text, never from the platform of the process. The source rules MUST refuse each drive root and each UNC share root with the rule `root_or_home`. For an add of the agent on win32, the server MUST refuse an absolute path, a UNC path, and a path with a drive (`C:x`) on the string, before any call on the disk; MUST compare the real path with the joined path with no regard to case; and MUST refuse each other difference with `not_real_path`. A lookup of an item by a path that the person gives MUST resolve the path first, and on win32 MUST compare an unresolved path with the stored paths with no regard to case. On win32 a pass MUST use the `realpath` rule of the confinement of the harness: a check of the real path before the open, the same as the read tools of the harness. A pass on win32 MUST count a junction as a link, MUST match the ignored folder names with no regard to case, MUST link each file with `CreateHardLinkW` (through `fs.link`) and make no symbolic link and no junction, MUST copy a read-only file, MUST set no mode, and MUST count a file whose open, rename, or remove fails with `EBUSY` or `EPERM` as a file that could not stage, with its entry and its record kept with no hash, and try it again at the next pass.

#### Scenario: A win32 item keeps the case of the disk

- **GIVEN** the folder `C:\Data\Trial` on NTFS
- **WHEN** a client adds `c:\data\trial`
- **THEN** the item has the path `C:\Data\Trial`, and a second add of `C:\DATA\TRIAL` adds no item

#### Scenario: A drive root is refused

- **WHEN** a client on win32 adds `D:\` or `\\srv\share`
- **THEN** the server answers 400 `validation_error` with the rule `root_or_home`, and the source has no new item

#### Scenario: An agent path cannot name a network server

- **GIVEN** an analysis on win32
- **WHEN** the agent calls `manage_sources` to add `\\host\share\data`, `D:\data`, or `C:data`
- **THEN** the server refuses the add before any call on the disk, asks the person nothing, and contacts no server

#### Scenario: A junction in an item is not followed

- **GIVEN** a folder item on win32 with a subfolder that is a junction to `C:\Windows`
- **WHEN** a pass walks the item
- **THEN** the walk skips the junction as a link, and no file of `C:\Windows` is staged

#### Scenario: A read-only file is copied

- **GIVEN** a folder item on NTFS with a file that has the read-only attribute
- **WHEN** a pass stages the item
- **THEN** the staged file is a copy, the report counts it in `copied`, and the attribute of the file of the person is unchanged

#### Scenario: A staged file in use is tried again

- **GIVEN** a staged file of a source that another process holds open on win32, and a change of the file of its item
- **WHEN** a pass stages the file and the rename fails with `EBUSY`
- **THEN** the record keeps no hash, the report counts the file, and the next pass stages it when the file is free

#### Scenario: The record keys keep the slash on win32

- **GIVEN** a folder item `C:\trial` with the entry `trial` and the file `C:\trial\raw\a.csv`
- **WHEN** a pass stages it
- **THEN** the record has the path `trial/raw/a.csv`, and the staged file is `{root}\files\trial\raw\a.csv`

### Requirement: A copy needs the consent of the person

Each item MUST keep whether the person consented to a copy of its files. An add with the consent MUST store it only for the paths that its copy warning names. An add of a path of the same kind MUST keep a consent that the item has. An add that changes the kind of an item MUST store the consent of that add. An item that a migration finds MUST have no consent.

#### Scenario: The consent covers the warned paths only

- **GIVEN** an add with a consent of a path on another volume and a path on the volume of the sources dir
- **WHEN** the add ends
- **THEN** the first item has the consent, and the second has none

#### Scenario: A file item that became a folder needs a new consent

- **GIVEN** a file item with the consent
- **WHEN** a client adds the same path again as a folder, with no warning
- **THEN** the item has no consent

#### Scenario: An add without the consent keeps an earlier consent

- **GIVEN** an item with the consent to a copy
- **WHEN** a client adds the path of the item again with no `copy`, and its add gives no copy warning
- **THEN** the item keeps its consent

### Requirement: A pass copies no file of an item with no consent

When a file of an item with no consent needs a copy, the pass MUST stage nothing for it, MUST keep its staged entry and its record with no hash, as for an unreadable file, and MUST count it with the reason `uncopied`, as a skip of the item. The item state MUST count its uncopied files, and the `ready` state of the item view MUST give them as `uncopiedFiles`. While the last report counts an uncopied file, the view of the source MUST give a `copyWarning` that asks the person to add the item again.

#### Scenario: A clean probe does not let a pass copy

- **GIVEN** a folder item added with no consent, whose subfolder is a mount of another device
- **WHEN** a pass stages the source
- **THEN** the files of the subfolder are not staged, the report counts them in `uncopied`, the item counts them, and the view of the source gives the `copyWarning`

#### Scenario: An add again with the consent stages the copy

- **GIVEN** the item of the scenario above
- **WHEN** a client probes the path of the item, and adds it again with the `copyPaths` of the probe as `copy`
- **THEN** the probe gives a `copyWarning`, the item keeps its id and its entry, and the next pass copies the files of the subfolder

### Requirement: A client sends the consent only after the warning

Each client MUST send the consent only after the person saw the copy warning: the TUI after "Continue?", `inflexa source add` after its confirm, and Flamme after "Continue". The approval of an add of `manage_sources` MUST give the consent when its request showed the copy warning, and no consent otherwise. The approval MUST cover only the real paths and the kinds that its request showed: when a path or the kind of a path changes before the add, the add MUST add nothing and give `not_approved`.

#### Scenario: A file that became a folder after the approval adds nothing

- **GIVEN** an approved add of `manage_sources` of a file
- **WHEN** the file becomes a folder before the add
- **THEN** the tool gives `not_approved`, and the source has no new item

#### Scenario: The agent add gives the consent of its approval

- **GIVEN** a path on another volume than the sources dir
- **WHEN** the person approves the add of `manage_sources`, whose request shows the copy warning
- **THEN** the item has the consent to a copy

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

The server MUST stage each completed file of a download when the harness gives it, with no wait for a pass of the source. It MUST link the file as a pass does, MUST write its record with the hash that the harness gives, and MUST NOT read the file to compute a hash. It MUST apply the rules of the walk to the path of the file, and MUST give the harness the reason of each file that they leave out. For each staged file, it MUST give the harness the version that the harness gives for the staged copy (`diskVersionOf`). A pass that runs at the same time MUST NOT remove a file that arrived after the pass listed its folder. When a file needs a copy and the project has no consent to one, the server MUST stage nothing for it, and the reason MUST name the missing consent. After it staged a file, the server MUST queue a pass of the source, thus the state of the source counts the file with no other chat open, and that pass MUST start no model. The profile of the file waits for the next message or the next open.

#### Scenario: A download during a long pass

- **GIVEN** a pass of a large project folder that runs
- **WHEN** a download into the download folder completes
- **THEN** a step reads the file at its `/project/...` path before the pass ends, and the file stays after the pass

#### Scenario: The next pass reads no byte of the download

- **GIVEN** a staged download with no change after it
- **WHEN** a pass runs
- **THEN** the version tag of the record equals the tag of the file, and the pass hashes nothing

#### Scenario: A file that another write replaces during its stage

- **GIVEN** a download whose file the server stages
- **WHEN** another write replaces the staged file before the server reads its version
- **THEN** the stage of the file fails, and no version of the other bytes goes to the ledger

#### Scenario: A file in a folder that the walk skips

- **WHEN** a repository copy holds `node_modules/x.js`
- **THEN** the server gives the harness a reason for that file, and no agent can read it

#### Scenario: The lineage of a result reaches the download

- **GIVEN** a downloaded file that a step read, staged as a link or as a copy
- **WHEN** a person asks for the lineage of the output of the step
- **THEN** the walk names the file one time, with its download and its URL

### Requirement: A project has one answer about a copy

When the sources dir cannot link the files of the project folder or of the download folder, the server MUST NOT copy them before the person answered for the project. `GET /api/v1/projects/:projectId/copy-question` MUST give the copy warning while the project has no answer and a file needs a copy, and `null` in each other case. `PUT /api/v1/projects/:projectId/copy-answer` with `{ copy }` MUST store the answer. `copy: true` MUST give the consent to the standing item and to the nearest live item that holds the download folder, also when that item comes later. The grant MUST use the stored answer of its moment, thus an older `copy: true` MUST NOT work against a newer `copy: false`. `copy: true` MUST also queue the pass of a chat open, thus the first profile of the files needs no message. With `copy: false`, the files stay uncopied, and the question MUST NOT come again. A later add of the folder with a consent MUST still permit the copy.

#### Scenario: The question comes one time

- **GIVEN** a project folder on another volume than the sources dir, and no answer
- **WHEN** a person opens a chat, answers `no`, and opens the chat again
- **THEN** the first open gives the copy warning, the second gives none, and no file is copied

#### Scenario: A yes copies the files

- **GIVEN** the same project folder with no answer
- **WHEN** the person answers `yes`
- **THEN** a pass copies the files of the project folder, and a later download into it is a copy with no new question

### Requirement: An open of a chat or a message starts a pending profile

A pass MUST mark the profile of its source pending in a committed write before it changes a record or a staged file: at its start when it is the first pass of the source, when the profile of the source is absent or `pending` (an upgrade of the harness can clear it), or when the profile is `failed` and the pass comes from an add, a remove, or a refresh, and else before its first clear of a hash of a file that changed, appeared, or went. Thus a stop during a pass never leaves a changed record with no mark. A pass of a chat open MUST NOT retry a failed profile. After each pass that changed a file or found equal bytes with a new version tag, and after each staged download, the server MUST call `refreshIndexRootFacts` of the harness, which starts no model and no sandbox. The server MUST also call it after the first pass of each source after its start, and after each later pass until one refresh succeeds, because a stop or a failure can lose the refresh of an earlier pass. The server MUST call `triggerIndexRootProfile` of the harness for a pending source only after the pass of a chat open that found a staged file, after a message of a person in an analysis of the project, or after a refresh that a person asks for. Thus the first profile of a project folder starts by itself when its first scan ends, and an empty folder starts nothing. A later change MUST refresh the facts at once, and its profile MUST wait for the next message or the next open, thus a folder that changes all the time does not start a profile for each change. The trigger MUST run in the queue of the source, thus after a pass that runs, when the runtime is ready, the sandbox gate passes, and the model connection works, with the local auth of its background work. The open of the chat and the reply to the message MUST NOT wait for it. It MUST clear the mark when the harness gives `started`, `requested`, or `completed`. A start of the server MUST trigger no profile: the mark waits for the next message or the next open. The profile of the source covers each item; the harness absorbs again only the files that changed (harness decision 9).

#### Scenario: An open with no change triggers nothing

- **GIVEN** a source with a completed profile and no change on disk
- **WHEN** a person opens an analysis chat of the project
- **THEN** a pass runs, and no profile starts

#### Scenario: An open starts the profile with no message

- **GIVEN** a new project folder with files, and a model connection that works
- **WHEN** a person opens its chat, and sends no message
- **THEN** the open answers with no wait, the facts of the source name the files after the pass, and the profile of the source then starts in the background

#### Scenario: The open of an empty folder starts nothing

- **GIVEN** a new project folder with no file
- **WHEN** a person opens its chat
- **THEN** no profile, no model call, and no sandbox starts

#### Scenario: A later change waits for the next message or the next open

- **GIVEN** a source with a completed profile
- **WHEN** a pass that no chat open asked for finds a new file, for example the pass of a download or of an add
- **THEN** the facts of the source name the file, and the profile of the file starts only after the next message of a person or the next open of a chat

#### Scenario: A message starts a pending profile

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
- **THEN** no profile starts, and the next message of a person or the next open of a chat starts it

#### Scenario: A stop during a pass keeps the mark

- **GIVEN** a pass that wrote the hash of a changed file
- **WHEN** the server stops before the end of the pass, and starts again
- **THEN** no profile starts, and the next message of a person or the next open of a chat starts it

#### Scenario: A refresh retries a failed profile

- **GIVEN** a source whose profile is `failed`, with no change on disk
- **WHEN** a person asks for a refresh
- **THEN** the profile of the source starts again

#### Scenario: A chat open does not retry a failed profile

- **GIVEN** a source whose profile is `failed`, with no change on disk
- **WHEN** a person opens an analysis chat of the project, two times
- **THEN** a pass runs each time, and no profile starts

#### Scenario: A file with equal bytes and a new version

- **GIVEN** a source with a completed profile, and a second project that links the same file
- **WHEN** a chat of the first project opens
- **THEN** the pass refreshes the facts with no model, thus the item of the file has its version of now, and the profile is not marked pending

#### Scenario: A server that stops before the refresh

- **GIVEN** a source with a completed profile, whose last pass wrote its records before the server stopped
- **WHEN** the server starts again and a chat of the project opens two times with no change on disk
- **THEN** the first pass refreshes the facts, the second pass does not, and no profile starts

### Requirement: The profile of a source waits for the model connection

Before a trigger of a chat open or of a message, and at each fire of the timer, the server MUST make sure that the model connection works. It MUST make no model call for this: it reads the list of the models of the connection, and in `cliproxy` mode also the credential state of the proxy. The connection does not work when the credential is absent or refused, when the endpoint does not answer, or when the login of the proxy is dead, absent, or past its limit. A credential state of the proxy that does not read MUST NOT hold the profile. The check MUST NOT hold a pass of the source. A direct endpoint with no route that lists models MUST count as a connection that works. When the connection does not work, the server MUST start no profile, MUST show no error, MUST keep the mark, and MUST ask again after 30 s. Thus the profile starts when the connection comes, with no restart by a person. One open or one message starts one profile, and that profile covers the files of the source at its start, also the files that came during the wait. A refresh that a person asks for MUST NOT wait for the connection, because the failure of its profile names the cause.

#### Scenario: The connection comes later

- **GIVEN** a project folder with files, an open chat, and a login of the proxy that is dead
- **WHEN** the pass of the open ends, and the person later signs in
- **THEN** no profile and no error comes before the sign-in, and the profile starts after it with no message and no second open

#### Scenario: An endpoint with no list of models

- **GIVEN** a direct endpoint that answers 404 to the list of the models
- **WHEN** a person opens the chat of a project folder with files
- **THEN** the profile of the source starts

### Requirement: The start sweep removes what names no source

At each start, the server MUST run the sweep in the background at the ready edge of the runtime, and MUST serve each route during the sweep. The queues of the sources MUST start after the sweep. The sweep MUST remove each real folder of the sources dir whose name is a UUIDv7 and names no source row, after it removes its profile and its farm; and MUST remove the profile of each source id of its Postgres that SQLite does not hold. It MUST NOT follow a symbolic link in the sources dir. A source row with no root folder MUST stay. A sweep that fails MUST log its error, and the queues of the sources MUST start in each case.

#### Scenario: A setup route serves during the sweep

- **GIVEN** a server whose start sweep runs
- **WHEN** a client calls a route under `/api/v1/setup`
- **THEN** the route answers with no wait for the sweep

#### Scenario: The sweep removes a root with no row

- **GIVEN** a folder of the sources dir whose name is a UUIDv7 that names no source
- **WHEN** the server starts
- **THEN** the folder and its profile are gone

#### Scenario: The sweep removes a profile with no row and no folder

- **GIVEN** a profile for a source id that SQLite does not hold, with no folder
- **WHEN** the server starts
- **THEN** that profile is gone

#### Scenario: A failed sweep starts the queues

- **GIVEN** a start sweep whose read of Postgres fails
- **WHEN** a client adds an item
- **THEN** the server logs the error of the sweep, and the pass of the source runs

#### Scenario: A profile whose workflow ended

- **GIVEN** a source with a `running` profile row whose workflow DBOS gave up, and no change of its files
- **WHEN** the server starts, and a person refreshes the source
- **THEN** `inflexa source ls` shows `failed` before the refresh, and the refresh starts a new profile
