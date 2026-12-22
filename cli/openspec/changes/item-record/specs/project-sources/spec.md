# Spec Delta

## ADDED Requirements

### Requirement: The start sweep removes what names no source

At each start, the server MUST run the sweep in the background at the ready edge of the runtime, and MUST serve each route during the sweep. The queues of the sources MUST start after the sweep. The sweep MUST remove each real folder of the sources dir whose name is a UUIDv7 and names no source row, after it removes its profile and its farm; MUST remove the profile of each source id of its Postgres that SQLite does not hold; and MUST run the orphan reconcile of the source ledger. It MUST NOT follow a symbolic link in the sources dir. A source row with no root folder MUST stay. A sweep that fails MUST log its error, and the queues of the sources MUST start in each case.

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

## MODIFIED Requirements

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

## REMOVED Requirements

### Requirement: The start sweep ends each disagreement of the stores
**Reason**: The records of the staged files go with the row of their source, thus the sweep finds none.
**Migration**: See the requirement "The start sweep removes what names no source".
