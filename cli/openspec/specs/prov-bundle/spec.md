# prov-bundle Specification

## Purpose
What stays of the history of an analysis after its delete: the bundle that the CLI writes and reads back before the provenance log erases the entries, the old signed document of an analysis with no folder, and the removal of these exports.

## Requirements

### Requirement: The CLI writes the bundle of an analysis
The system SHALL write the history of an analysis as a folder with the files of `prov-kernel/vectors/README.md`, "The bundle": `manifest.json`, `checkpoint.txt`, `policy.txt`, `subject.json`, `history/`, `head.tlog-proof`, and `head.intoto.json`. The bundle MUST hold each leaf of the analysis from the first one to the leaf of its head claim. A leaf that comes later MUST NOT be in it. A page of the history MUST have at most 4 MiB, counted in the bytes of its lines.

The checkpoint, the proof, and the head claim MUST be for one tree: the newest one when the writer started. The signing key of the CLI signs the checkpoint and the head claim. Thus the public key of that key is sufficient for a verification, also when an older key signed the stored checkpoint. The writer MUST NOT sign when the log does not contain the anchored tree, or when the stored tree is damaged (`prov-log`).

`document.prov.json` MUST be there only when the stored document has the SHA-256 that the newest `snapshot` of the history names, and is not above the maximum of the format. Another document would be a `conflict` for each verifier.

An analysis with no entry in the log has no bundle.

#### Scenario: The bundle of an analysis
- **WHEN** the log has entries of two analyses, and the writer makes the bundle of one of them
- **THEN** the verifier of the kernel, with a trust file of the public key only, gives `pass` for inclusion, completeness, and freshness
- **AND** the bundle has no text of the other analysis

#### Scenario: A long history
- **WHEN** the entries of an analysis are larger than one page
- **THEN** the history has more than one file, no file is above 4 MiB, and inclusion is a `pass`

#### Scenario: An entry during the write
- **WHEN** the log gets one more entry of the analysis after the writer started
- **THEN** the bundle ends at the leaf of its head claim, and freshness is a `pass`

#### Scenario: A new signing key
- **GIVEN** a log whose entries and newest checkpoint have the signature of an older key
- **WHEN** the writer makes the bundle, and a person verifies it with the public key of today only
- **THEN** inclusion and freshness are a `pass`

#### Scenario: A document of another snapshot
- **WHEN** the stored document is not the one that the newest `snapshot` names
- **THEN** the bundle has no `document.prov.json`, and no question has a `conflict`

#### Scenario: A rollback of the log
- **WHEN** the log does not contain the anchored tree
- **THEN** the writer gives an error, and no signature and no folder exists

### Requirement: The bundle holds the old signed document
When the analysis has a document from before the log, the bundle SHALL hold it as `legacy/provenance.json`, with the attestation `legacy/provenance.json.sig.json` that the key of today signs, as each export does. The bytes of the document MUST be the stored bytes. A failure of this copy is a failure of the bundle.

#### Scenario: An analysis from before the log
- **WHEN** an analysis has an old signed document and entries in the log
- **THEN** `inflexa prov verify-file` accepts `legacy/provenance.json`, and the verifier of the bundle gives the same result as without that folder

### Requirement: A bundle has its name only when it is complete, checked, and on the disk
The writer SHALL make the files in a temporary folder beside the place of the bundle. When the folder of that place is not there, this MUST be an error, and the writer MUST NOT make it, also when it goes away during the write: a workspace folder that goes away does not come back with only a bundle. It MUST flush each file and each folder to the disk. Then the verifier of the kernel MUST read the files back with the public key of the CLI. Only a `pass` for inclusion and for freshness gives the folder its name, with one rename. After the rename, the writer MUST flush the folder above. When it makes `deleted-analyses`, it MUST flush the data folder before the write. Each failure MUST be an error, also one after the rename, and the writer MUST remove what it made. When the removal fails, what stays is a temporary folder or a complete bundle.

Completeness is no condition, because a hole that the recorder left is a fact of the history, and no new try repairs it. When completeness is no `pass`, or a record of the history declares a loss (`gap`), the bundle SHALL have the text file `gaps.txt`, which says that the history is possibly not complete and gives the reasons of the verifier. That file changes no verdict. The writer SHALL also tell its caller. The check does not read `document.prov.json`: it is a copy, and the writer compares its SHA-256 before the write.

The name of each temporary folder, and of each bundle in `deleted-analyses`, MUST have the random id of its write (`<slug>-<id>.<random id>`), because two processes can write a bundle of one analysis. A writer, and a delete or a prune that stops, MUST NOT remove or change the folder of another write. In a workspace folder, the name is `provenance-bundle`. When that name is taken, the writer takes the next free one (`-2`, `-3`).

#### Scenario: A stop during the write
- **WHEN** the process stops before the rename, and the writer runs again
- **THEN** no folder with the name of a bundle comes from the first try, its temporary folder stays as it is, and the bundle of the second one is complete

#### Scenario: Two writers at one time
- **WHEN** two writers make the bundle of one analysis in `deleted-analyses`
- **THEN** each one has its own complete bundle

#### Scenario: A damaged entry
- **WHEN** a stored entry does not have the commitment of its leaf
- **THEN** the writer gives an error that names the reason of the verifier, and no folder of it stays

#### Scenario: A hole of the recorder
- **WHEN** the history has an `order` that no entry has and no `gap` declares
- **THEN** the bundle exists, and its completeness is `not checked`
- **AND** `gaps.txt` in the bundle gives the reason, and the writer tells its caller about the gap

#### Scenario: A disk that takes no file
- **WHEN** a write, a flush, the rename, or the flush after the rename fails
- **THEN** the writer gives an error, and no folder of it stays

#### Scenario: A workspace folder that goes away
- **WHEN** the workspace folder goes away before the writer makes the temporary folder, `history`, or `legacy`
- **THEN** the writer gives an error, and the workspace folder is still absent

#### Scenario: A bundle of an earlier delete
- **WHEN** a bundle of the same analysis is in the place of the new one, a workspace folder or `deleted-analyses`
- **THEN** it stays as it is, and the new bundle has another name

### Requirement: The old document of an analysis with no folder goes to the data folder
An analysis with no entry in the log can have a signed document from before the log. When a delete keeps the files and no workspace folder can hold an export, and in a prune, the system SHALL write that document as `provenance.json` with its attestation `provenance.json.sig.json` into the folder `deleted-analyses/<slug>-<id>.<random id>`, whatever export the request names. That folder SHALL obey the rules of the folder of a bundle: a temporary name, the flushes, one rename, the random id of its write, and nothing that stays after a failure. An analysis with no document and no entry gets no folder.

The bytes of the document MUST be the stored bytes. When the database does not have the analysis now, for example because another process deleted it, the writer MUST NOT make a new document in its place. It SHALL leave nothing, and it SHALL tell its caller that the analysis is absent.

The slug in a name of `deleted-analyses` SHALL be cut to 80 characters, because a file name has a limit of 255 bytes. Only the owner SHALL be able to read that folder.

#### Scenario: An export of the old document that fails
- **WHEN** the disk refuses the document or its attestation
- **THEN** `deleted-analyses` has no part of it

#### Scenario: Two exports of one analysis
- **WHEN** an export of the old document is in `deleted-analyses`, and a delete of the same analysis writes one more
- **THEN** the first export stays as it is, and `inflexa prov verify-file` accepts the new one

#### Scenario: An analysis that goes away
- **WHEN** another process deletes the analysis before the writer starts, before the read of the old document, or during a bundle
- **THEN** the caller gets the answer that the analysis is absent, and `deleted-analyses` has no folder of this try

### Requirement: The removal of the exports takes only what the CLI wrote
The removal of the exports of an analysis from `deleted-analyses` SHALL take a file or a folder only when its name is the one that the CLI gives to an export of that analysis today: `<slug>-<id>.<random id>`, or `<slug>-<id>.<random id>.tmp` for a temporary folder, where the random id is a UUID of version 7. It SHALL also take the files `<slug>-<id>.json` and `<slug>-<id>.json.sig.json`, which an older CLI wrote for a lost folder. In a folder of an export, it SHALL remove the files of the format one by one, and a folder only when nothing is left in it. It MUST NOT follow a link. When `deleted-analyses` is a link to a folder that has such a name, the removal SHALL be an error that gives the names, and it SHALL remove nothing. A trial of the removal SHALL give this error too, and it SHALL remove nothing in each case. After the removal, the system MUST flush `deleted-analyses` to the disk.

#### Scenario: A file of a person with a similar name
- **WHEN** `deleted-analyses` has exports of the analysis, exports of another one, and files of a person whose names start with the name of an export
- **THEN** only the exports of the analysis are gone

#### Scenario: A note in a bundle
- **WHEN** a person put a file into a bundle
- **THEN** that file and the folders around it stay, and each file of the format is gone

#### Scenario: A link in place of a folder
- **WHEN** the folder `history` of a bundle, or `deleted-analyses` itself, is a link to a folder of the person
- **THEN** each file of that folder stays
