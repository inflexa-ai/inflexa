## ADDED Requirements

### Requirement: The delete of an analysis is an erase
Each delete of an analysis SHALL append a signed `redact` of the analysis, erase its content in each log, and delete its row, in one transaction. A delete that fails MUST change none of them. The delete of an analysis with no entry in a log MUST append nothing and MUST need no signing key. The success of a delete that erases MUST outlive a loss of power, and it moves the anchor as each append does. A delete whose commit is good and whose flush fails has an answer of its own, and the person MUST get an error that says that the analysis is deleted and that a loss of power can bring it back.

The store SHALL also say if the log takes the erase of an analysis now. For an analysis with entries, it SHALL do the delete and take it back. Thus the answer MUST be an error for each condition that stops the delete: a key that is damaged or cannot be read, a damaged tree, a lost checkpoint, an anchor that the log does not contain, a database with no WAL, a database that takes no write, and a disk that refuses a flush. One condition stays: the check writes no page to the disk, thus only the delete finds a disk that takes no page. The check MUST NOT change the database or the anchor. It can make the signing key of a person who has none. For an analysis with no entry in the log, it is a success with no look at these.

#### Scenario: The delete of an analysis with entries
- **WHEN** a person deletes one of two analyses that have entries
- **THEN** the log has a signed `redact` of that analysis, and no entry, id, or salt of it
- **AND** each other analysis verifies as before

#### Scenario: The delete of an analysis with no entry
- **WHEN** a person deletes an analysis that has no entry, and the signing key is damaged
- **THEN** the analysis is gone, and the log has no new leaf

#### Scenario: The flush of a delete fails
- **WHEN** the commit of a delete is good, and the flush to the disk fails
- **THEN** the answer says that the analysis is deleted and that a loss of power can bring it back, and the anchor does not move

#### Scenario: A log that takes no erase
- **WHEN** the key is damaged, or the database has no WAL, and a caller asks if the log takes the erase of an analysis with entries
- **THEN** the answer is an error with the reason, and a delete of that analysis gives the same error and changes nothing

#### Scenario: A check of a delete that cannot end
- **WHEN** a delete of an analysis with entries stops at a damaged tree, at a lost checkpoint, or at its last write
- **THEN** the check gives the same error before it, and the two change nothing

#### Scenario: An append at the same time
- **WHEN** another process appends an entry between the signature and the commit of a delete
- **THEN** the delete signs again on the new size, and the log is valid

### Requirement: A read of an analysis with no row
A read of an analysis that has no row in `analyses` SHALL give `retry`, also when the delete comes during the read. An empty page looks like a full history.

#### Scenario: A read after the delete
- **WHEN** the recorder reads the history of a deleted analysis
- **THEN** the answer is `retry`

### Requirement: The text of a deleted analysis leaves the disk
After each delete and at each start of the server, also with a setup that is not complete, the CLI SHALL write the database file again and cut its WAL when a cleanup is due. It SHALL wait for the end of the work of its server that it finds: the start of the server, a run, or a chat turn. One hour after the oldest delete that is due, it SHALL wait only for the start of the server. The log of the CLI SHALL say one time for each plan what holds the cleanup back. The cleanup SHALL NOT wait for the work of another process. A write of that process waits for the cleanup (`sqlite-connection`). One cleanup SHALL take the deletes that come one after the other. The stop of the server SHALL stop a cleanup that did not start. After it, `agent.db` and `agent.db-wal` MUST have no byte of the content of a deleted analysis. The random id of the analysis is no content, and it can stay in the free space of the table of the deleted analyses. A cleanup that fails MUST stay due and run again after one hour, and it MUST NOT make the delete fail. While another connection reads with no end, the new tries MUST NOT make the WAL larger. The first start after the update MUST run one cleanup.

#### Scenario: The bytes after a delete
- **WHEN** a delete of an analysis and its cleanup are complete
- **THEN** a search of the two files for its commands, its names, its event names, its nonces, and its salt finds nothing

#### Scenario: A stop before the cleanup
- **WHEN** the server stops after the delete and before the end of the cleanup
- **THEN** the next start runs the cleanup

#### Scenario: The cleanup fails
- **WHEN** another connection reads the database for longer than 5 s during a cleanup
- **THEN** the log of the CLI has one WARN, the delete stays a success, and the cleanup runs again after one hour, or at an earlier delete or start

#### Scenario: Deletes one after the other
- **WHEN** a second delete comes less than 2 s after the first one
- **THEN** one cleanup runs, 2 s after the second delete, and it removes the text of the two

#### Scenario: A delete while work runs
- **WHEN** a run or a chat turn is live after a delete
- **THEN** the cleanup waits, the log of the CLI has one line with that work, and the cleanup runs after the end of it

#### Scenario: A run that does not end
- **WHEN** a paused run is live for more than one hour after a delete, also with a new start of the server in that hour
- **THEN** the cleanup runs, and the run stays

#### Scenario: A write of another process during a cleanup
- **WHEN** another process writes to the database while a cleanup of less than 60 s runs
- **THEN** the write waits for the end of the cleanup, and it is a success

#### Scenario: A full disk
- **WHEN** the disk has less free space than 2 times the pages in use of the database
- **THEN** the cleanup cuts the WAL and does not write the database again, the log of the CLI has one WARN with the bytes that are necessary, and the cleanup stays due

#### Scenario: The first start after the update
- **WHEN** the server starts for the first time with the table of the deleted analyses, and no analysis was deleted since
- **THEN** one cleanup runs, and the next start runs none

## MODIFIED Requirements

### Requirement: The anchor keeps the newest checkpoint outside the data folder
The system SHALL keep the newest signed checkpoint of each log in a text file of its own in the folder `prov_anchors` of the config folder. The name of the file is the SHA-256 of the origin with the extension `.txt`, and its content is the exact text of the checkpoint in the log. Each success of an append MUST move the anchor after the flush of the log to the disk, also when the request brought no new entry. A refusal that a stored entry proves MUST move it too, because no later request brings that entry. The anchor MUST move only to a checkpoint from before that flush, thus it is never ahead of its log. Right before the new text takes the name of the file, the append MUST compare again, and the anchor MUST move only to a larger tree. The new text MUST be on the disk before that comparison, thus a loss of power leaves the text before or the new text, and not a part of one. The folder MUST be in the config folder, because a restore of the data folder must not bring the anchor back. One limit stays: when a person gives the data folder and the config folder one place, a restore brings the log and its anchor back together, and nothing shows it. The check and the move of one log MUST NOT read or change the file of another log. A failure of the anchor MUST NOT fail an append: it is a WARN, and the next append tries again. A second limit stays: the appends that other processes end between that comparison and the new name go away from the anchor, and it is behind by them until the next success.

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

#### Scenario: A refusal after a failed flush
- **WHEN** the commit of an entry is good and its flush fails, and the next request has the same event with another content
- **THEN** the answer is `refused` with `replay-differs`, and the anchor has the size of the log
