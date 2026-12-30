# Spec Delta

## ADDED Requirements

### Requirement: The anchor keeps the newest checkpoint outside the data folder
The system SHALL keep the newest signed checkpoint of each log in a text file of its own in the folder `prov_anchors` of the config folder. The name of the file is the SHA-256 of the origin with the extension `.txt`, and its content is the exact text of the checkpoint in the log. Each success of an append MUST move the anchor after the flush of the log to the disk, also when the request brought no new entry. The anchor MUST move only to a checkpoint from before that flush, thus it is never ahead of its log. Right before the new text takes the name of the file, the append MUST compare again, and the anchor MUST move only to a larger tree. The new text MUST be on the disk before that comparison, thus a loss of power leaves the text before or the new text, and not a part of one. The folder MUST be in the config folder, because a restore of the data folder must not bring the anchor back. One limit stays: when a person gives the data folder and the config folder one place, a restore brings the log and its anchor back together, and nothing shows it. The check and the move of one log MUST NOT read or change the file of another log. A failure of the anchor MUST NOT fail an append: it is a WARN, and the next append tries again. A second limit stays: the appends that other processes end between that comparison and the new name go away from the anchor, and it is behind by them until the next success.

#### Scenario: An append moves the anchor
- **WHEN** two appends are a success
- **THEN** the file has the text of the newest checkpoint after each one, and the log of the CLI has no WARN

#### Scenario: A flush fails, and the same request comes again
- **WHEN** the flush of an append fails, and the same request comes again and is a success
- **THEN** the anchor stays at the size before the failure, and has the newest checkpoint after the success

#### Scenario: The anchor cannot be written
- **WHEN** the folder of the anchor refuses a write, and two appends run
- **THEN** each append is a success, its entries are in the log, and the log of the CLI has one WARN

#### Scenario: The disk refuses the flush of the anchor
- **WHEN** the new text of the anchor does not come to the disk
- **THEN** the append is a success, the anchor stays as it is, no other file stays in the folder, and the log of the CLI has one WARN

#### Scenario: Another process moves the anchor to a larger tree
- **WHEN** another process appends and moves the anchor after the flush of the new text and before the comparison
- **THEN** the anchor keeps the larger tree

#### Scenario: Two data folders with one config folder
- **WHEN** two databases each have a log, and each one appends, also after a damage of one anchor
- **THEN** the folder has one file for each log, each log passes its check, and no append changes the file of the other log

#### Scenario: Another process moves the anchor during a signature
- **WHEN** an append found a damaged anchor, and another process writes a checkpoint that this log does not contain before the append moves the anchor
- **THEN** the append leaves the file as it is, and the next append gives `retry`

### Requirement: A log that lost the anchored tree signs nothing
Before each signature of an append, also in a new try after another process appended first, the append SHALL compare the log with the anchor of its origin. The log contains the anchored tree when it has a checkpoint with exactly the text of the anchor, or with the same origin, size, and root under a text that the key of the CLI signed. If the log does not contain it, and the key of the CLI signed the text for this origin, the append MUST give `retry`, sign nothing, write nothing, and leave the anchor as it is, also when the log has each entry of the request already. The log of the CLI MUST have one ERROR with the two paths and the two sizes.

#### Scenario: An old copy of the database comes back
- **WHEN** a log of three entries goes back to its copy with one entry, and an append runs
- **THEN** the answer is `retry`, the log has one entry, and the anchor has the size 3

#### Scenario: The old copy has the log and no entry
- **WHEN** a log of one entry goes back to its copy with no entry, and an append runs
- **THEN** the answer is `retry`, and the log has no entry

#### Scenario: The newer database comes back
- **WHEN** the person puts the newer database back after such an answer
- **THEN** the same append is a success

#### Scenario: Another tree of the same size
- **WHEN** an old copy grew to the size of the anchor or past it with other entries
- **THEN** the answer is `retry`, and the anchor stays as it is

#### Scenario: The anchor shows a rollback before a new try
- **WHEN** another process appends during the signature, and the anchor then has a tree that the log does not contain
- **THEN** the answer is `retry`, and the append makes no second signature

#### Scenario: Another signer adds a signature
- **WHEN** a good anchor gets one more signature line of another key
- **THEN** the verdict is `pass`, and the next append is a success

### Requirement: The verdict of the anchor
The system SHALL tell what the anchor says about the log, from the one check that the append also uses. `pass`: the log contains the anchored tree. It MUST give the size of the anchor and the size of the log, because a rollback to a size between them does not show. `not checked` with the reason `UNANCHORED`: the file is absent, damaged, or not readable, also for a log with no entry. It MUST say which of the three it is. `conflict` with the reason `ANCHOR_NOT_IN_LOG`: the log does not contain the anchored tree. The question MUST NOT change the log or the anchor, and it MUST NOT make a signing key. With no key, nobody can test a text that the log does not have, thus it is `not checked` and not readable.

#### Scenario: No anchor
- **WHEN** a person deletes the file, and the log has entries
- **THEN** the verdict is `not checked` with `UNANCHORED`, and no file comes back from the question

#### Scenario: A rollback
- **WHEN** the log is shorter than the anchored tree
- **THEN** the verdict is `conflict` with `ANCHOR_NOT_IN_LOG` and the two sizes

### Requirement: The anchor repairs itself
A success of an append SHALL make a new anchor when the file is absent. When the text is not a checkpoint that the key of the CLI signed for this log, and the log does not have it, the file is damaged: the append MUST keep it as `<name>.damaged` and make a new one. If it cannot keep it, it MUST leave the file as it is. It gives a WARN in each of these cases for a log that has entries. When the path is not a file, when the file does not read, or when nobody can test its signature, the append MUST leave it as it is, because a checkpoint that nobody read can be evidence. When the path is not a file or the file does not read, the WARN MUST say what the person can do. When nobody can test the signature, the cause is not the file, and the WARN says that nobody could test it. The recorder tries again and again, thus the same WARN or ERROR about the anchor MUST come one time until an anchor is good again, and a later damage MUST show again.

#### Scenario: The file is damaged
- **WHEN** the file holds noise, no byte, or more than 64 KiB, and an append runs
- **THEN** the append is a success, the verdict after it is `pass`, the noise is in `<name>.damaged`, and each damage has its own WARN

#### Scenario: One changed byte
- **WHEN** one byte of the file changes, at each place in turn, or the file has more bytes or one byte less
- **THEN** the verdict is `not checked`, never `pass` and never `conflict`, and the next append makes a good anchor

#### Scenario: The anchor cannot be read
- **WHEN** a folder or a device has the name of the anchor, and two appends run
- **THEN** each append is a success, the file stays as it is, and the log of the CLI has one WARN

#### Scenario: The person has a new signing key
- **WHEN** the checkpoint of the anchor has the signature of the key before, and the log has that checkpoint
- **THEN** the verdict is `pass`, and the next append moves the anchor with no WARN
