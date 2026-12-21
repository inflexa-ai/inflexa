## ADDED Requirements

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

## MODIFIED Requirements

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
