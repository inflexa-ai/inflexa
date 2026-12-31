# prov-log Specification

## Purpose
The append-only, signed log of the provenance entries of one database: an RFC 6962 tree with a signed checkpoint for each of its sizes, and the store that the recorder of the harness writes to and reads from. The formats belong to `@inflexa-ai/prov-kernel`.

## Requirements

### Requirement: One log with a random origin
A database SHALL hold one open log, which the first request for its origin makes. The origin MUST be `inflexa.ai/prov/install/` and 64 random hexadecimal digits. It MUST NOT come from an installation id, a machine, or a person. It never changes. Each analysis of the database has this one log. Thus a database that a person deletes and that starts again has another origin. A copy of the database has the origin of the first one: this requirement does not find two copies that each grow.

#### Scenario: The first request makes the log
- **WHEN** the store gets a request for the origin, and the database has no log
- **THEN** it makes the log and gives its origin, and each later request for each analysis gives the same origin

#### Scenario: Two processes make the first request at one time
- **WHEN** two processes ask for the origin of a database with no log
- **THEN** the two get one origin, and the database has one log

### Requirement: An append writes all of its leaves with their checkpoint, or nothing
An append of signed entries SHALL write one leaf for each new entry, in the order of the request, at the next indexes of the log. In the same transaction it MUST write the tree hashes, the exact text of each entry with its nonce, and a checkpoint of the new size that the key of the CLI signed. Thus the database never holds a tree size with no signed checkpoint after an append. Each leaf MUST name the leaf before it of the same analysis. A success MUST say that a loss of power cannot remove the entries, also when the request brought no new entry. An append whose entries are in the database, but not on the disk for certain, is a `retry`. A database with no WAL MUST NOT take a leaf, because no later flush proves a commit that did not go to the WAL. The first failure of a commit or of a flush MUST give one ERROR in the log of the CLI, with the folder and the reason. The next ERROR comes only after a flush that was good. An append of a new entry for an analysis with no row in `analyses` is no such failure: it MUST be a `retry` with no ERROR.

#### Scenario: Entries of two analyses
- **WHEN** the store appends entries of two analyses in turn
- **THEN** each leaf has the next index of the log and follows the last leaf of its own analysis
- **AND** the newest checkpoint opens with the public key of the CLI, and its root is the root of all leaves

#### Scenario: Each checkpoint is the start of the next one
- **WHEN** a log has checkpoints from many appends
- **THEN** a consistency proof from the stored tree hashes holds between each checkpoint and the newest one

#### Scenario: A write fails in the middle
- **WHEN** the database refuses the checkpoint of an append
- **THEN** the append gives `retry`, and no leaf, no hash, and no entry of it stays

#### Scenario: The disk refuses the flush
- **WHEN** the commit of an append is good, and the flush to the disk fails
- **THEN** the append gives `retry`, and the same request again gives `retry` until the flush is good
- **AND** then it is a success with no second leaf

#### Scenario: A database with no WAL
- **WHEN** the database has no WAL, and the store gets the same request two times
- **THEN** each answer is `retry`, no leaf is in the database, and the log of the CLI has one ERROR with the folder of the database and the journal mode
- **AND** the same request is a success with one leaf when the database has its WAL again

#### Scenario: Two processes append at one time
- **WHEN** more than one process appends to one log, also for one analysis
- **THEN** each entry has one leaf, the indexes have no hole, and each checkpoint is a start of the newest one

### Requirement: An append signs only on a sound log
Before a signature, an append SHALL compare the root of the stored tree hashes with the newest checkpoint, and the newest leaf of the analysis with its tree hash. It MUST compare each stored entry that decides an answer with the commitment of its leaf, and the stored event, part, and count of parts with the signed predicate of that entry. A difference MUST be a `retry` with nothing written, because a new checkpoint would make the damage a part of the log for all time. An append does not read each old leaf: a verification of the full log finds a defect there. An append also does not prove a leaf that is not the newest, and it does not see a row that is absent or that a damage hides. The result there is a `retry`, a second leaf, or a second chain, and a verification of the full log finds it.

#### Scenario: A damaged log
- **WHEN** a tree hash of the root, the newest leaf of the analysis, the salt or the key of its subject, or the text, the nonce, the event, the part, or the count of parts of a stored entry that the append reads is not the one that the log wrote
- **THEN** the append gives `retry`, and the log does not change, also for a request whose entries are all in the log

#### Scenario: A stored entry that a damage hides
- **WHEN** the stored event of an entry has another name, and the same entry comes again
- **THEN** the append is a success with a second leaf, and the tree is valid

### Requirement: One leaf for each part of an event
The log SHALL hold one leaf for each analysis, kind, `eventId`, and part. The content of an entry is the canonical text of its predicate without the field `writer`. The signatures, the bytes of the envelope, and the subject of the Statement are not a part of it. An entry with the content of the stored one MUST be a success with no new leaf. An entry with another content, or with another count of parts, MUST be refused with `replay-differs`, and nothing of its request is written. The same rules hold between two entries of one request.

#### Scenario: The same request again
- **WHEN** the store gets a request whose entries it has already, signed again
- **THEN** the append is a success, and the size of the log does not change

#### Scenario: A request with old and new entries
- **WHEN** one entry of a request is in the log and the next one is not
- **THEN** only the next one gets a leaf

#### Scenario: Another content for one event
- **WHEN** the third entry of a request has the `eventId` of a stored entry and another content
- **THEN** the answer is `refused` with the entry 2 and `replay-differs`, and the first two entries are not in the log

#### Scenario: One event two times in a request
- **WHEN** a request has one part of an event two times
- **THEN** the same content gives one leaf, and another content or another count of parts gives `refused` with the index of the second one

### Requirement: A refusal is only for a defect of one entry
The store SHALL give `refused` only when the entry itself can never be in the log: it is not readable, it is not a kind of a recorder, it is too large, or it differs from the stored one. Each other failure MUST be a `retry`, because the recorder replaces a refused entry with a gap for all time. This covers another key, another origin, another analysis, a key file that does not read, a key that does not sign, a database with no log, and each error of the database. A refusal because of a stored entry MUST say, as a success does, that a loss of power cannot remove that entry. When the flush fails, it is a `retry`.

#### Scenario: A defect of the entry
- **WHEN** an entry is not an envelope, has the kind `operator`, or is above the limit of the format
- **THEN** the answer is `refused` with its index and the reason `bad-entry` or `too-large`

#### Scenario: A refusal whose stored entry is not on the disk
- **WHEN** the flush of an entry failed, and the same event comes with another content while the flush still fails
- **THEN** the answer is `retry`, and it is `refused` with `replay-differs` after the flush is good

#### Scenario: A defect of the host
- **WHEN** an entry has the signature of another key, or names another origin or another analysis, or the key file is damaged, or the database gives an error
- **THEN** the answer is `retry`, and the log does not change

### Requirement: A read gives the leaves of one analysis in pages
The number of a leaf here is its `subjectSeq`: its place in the history of its analysis, and not its index in the log. A read SHALL give the leaves of an analysis with a number above the given one, in their order and of each kind, with the exact leaf record, the exact entry, and the nonce. The given number -1 asks for the first page. The read MUST also give the number of the newest leaf of the analysis, or -1 for an analysis with no leaf. A page has at most 4 MiB of entries, or one leaf. An error of the database MUST be a `retry`. It MUST NOT look like a log with no leaf.

#### Scenario: The history of an analysis
- **WHEN** the recorder reads an analysis page by page from the first leaf
- **THEN** each leaf follows the one before it, commits its entry with its nonce, and the kernel folds the entries into the document

#### Scenario: Large entries
- **WHEN** an analysis has five entries of 1 MiB
- **THEN** no page has more than 4 MiB of entries, and the pages together have the five leaves

#### Scenario: A leaf with no entry
- **WHEN** the entry of a leaf is not in the database
- **THEN** the read gives `retry`

### Requirement: The rows of the log are permanent, except for an erase
The database SHALL refuse each `UPDATE`, each `DELETE`, and each `INSERT` that replaces a row of the log, also through a second unique key. The one exception is an erase (see "An erase takes the content of an analysis"). It MUST refuse a leaf or a tree hash that is not at the next index of its log. The newest log is the open one, and the database MUST refuse a new leaf, a new tree hash, a new checkpoint, and a new subject of an older log. It MUST refuse a checkpoint of another size than the one of the log, and a checkpoint of a log in which a new leaf has no entry or the tree hashes are not complete. These triggers protect against a mistake in our code. They do not run for a `DROP TABLE` or for a tool that writes the file directly. A verification finds a changed row by the signatures and the tree, and a removed row when it counts the leaves.

#### Scenario: A change of a row
- **WHEN** a statement updates, deletes, or replaces a row of the log, or of a leaf, a tree hash, a checkpoint, a subject, or an entry
- **THEN** the database refuses the statement when it is no part of an erase, and the row stays as it was

#### Scenario: A replacement through the second key
- **WHEN** an `INSERT OR REPLACE` has a correct next index and the subject number of an old leaf
- **THEN** the database refuses it, and the old leaf stays

#### Scenario: A hole
- **WHEN** an insert has an index that is not the next one of its log
- **THEN** the database refuses it

#### Scenario: A leaf of an older log
- **WHEN** the database has two logs, and an append has the next index of the older one, or a statement adds a tree hash, a checkpoint, or a subject to the older one
- **THEN** the database refuses it, and nothing of it stays

#### Scenario: A checkpoint of an incomplete append
- **WHEN** a leaf after the last checkpoint has no entry, or the log has one tree hash too few or too many
- **THEN** the database refuses the checkpoint

### Requirement: An erase takes the content of an analysis and leaves the log valid
The append of a `redact` leaf SHALL erase its analysis in the same transaction, in each log of the database: each other entry with its nonce and its `eventId`, the id of the analysis, and its salt. The same transaction MUST delete the row of the analysis in `analyses`, and with it the document of its snapshot. The leaves, the tree hashes, the checkpoints, and the entry of the `redact` MUST stay, thus the tree and each other analysis verify as before.

A signed `redact` MUST be true: the database refuses a checkpoint of a `redact` whose analysis is not empty in that log. It MUST also refuse an erase of a row when the newest leaf of that analysis in the open log is not a `redact`, and a new entry for a leaf of an erased analysis. Only the entries of an analysis can go away: the database MUST refuse the delete of an entry of another subject, for example a record of the log or of a key. The id in the open log MUST go last, because the database finds the `redact` for an older log through it. The log holds a content only for an analysis with a row in `analyses`: the database MUST refuse the delete of an analysis before its erase, and an append MUST write no entry of an analysis that has no row, also when the log has earlier entries of it. An erase of such an analysis MUST still take its content and its document. The database MUST refuse a `redact` as the first leaf of a chain, thus also the `redact` of an analysis that the open log does not have.

SQLite copies old pages to a temporary file when a statement can end in its middle, or when it runs in a longer transaction. An erase MUST copy no erased text to such a file. Thus an append and a write of a snapshot document MUST refuse to run in the transaction of a caller, and that transaction MUST stay complete.

#### Scenario: The erase of one of two analyses
- **WHEN** an append has the `redact` of one of two analyses that have entries
- **THEN** no table of the log has an entry, a nonce, an `eventId`, the id, or the salt of that analysis, except for the entry of the `redact`
- **AND** the row of the analysis and the document of its snapshot are gone
- **AND** the root of all leaves is the root of the newest checkpoint, and the history of the other analysis reads as before

#### Scenario: A delete before the erase
- **WHEN** a statement deletes the row of an analysis that has entries in the log
- **THEN** the database refuses it, and the analysis and its entries stay

#### Scenario: A removal with no redact
- **WHEN** a statement deletes an entry, or empties the id and the salt, of an analysis whose newest leaf is not a `redact`
- **THEN** the database refuses it

#### Scenario: A redact of another subject
- **WHEN** an append has the `redact` of a subject that is no analysis
- **THEN** the database refuses it, and nothing of the append stays

#### Scenario: A redact with nothing to erase
- **WHEN** an append has the `redact` of an analysis that is erased already, or that never had an entry
- **THEN** the append fails, and no table changes

#### Scenario: A write in the transaction of a caller
- **WHEN** a caller with an open transaction appends to the log, or writes a snapshot document
- **THEN** the write fails with nothing written, no temporary file has a text, and the other writes of the transaction stay

#### Scenario: The temporary files of an erase
- **WHEN** an analysis with many entries is erased
- **THEN** no temporary file of SQLite has a text of it

#### Scenario: An erase that is not complete
- **WHEN** the checkpoint of a `redact` comes before the id and the salt of its analysis are gone
- **THEN** the database refuses the checkpoint, and nothing of the append stays

#### Scenario: An analysis with entries in an older log
- **WHEN** the database has two logs with entries of one analysis, and the open one gets the `redact` of the analysis
- **THEN** the content of the analysis is gone in the two logs

#### Scenario: A row that another tool deleted
- **WHEN** a tool that does not hold the foreign keys deleted the row of an analysis with entries and a document, and the store gets one more entry of it
- **THEN** the answer is `retry`, also for a new document, and the log and the document do not change
- **AND** the append of the `redact` takes the entries, the id, the salt, and the document

#### Scenario: A late entry
- **WHEN** the store gets an entry of an analysis that is erased and has no row, more than one time
- **THEN** each answer is `retry` with the reason, the log does not change, and the log of the CLI has no ERROR
- **AND** a flush that fails after it gives its ERROR

### Requirement: The document of a snapshot
The store SHALL keep the newest snapshot document of each analysis with its SHA-256. It MUST refuse a document with another digest, and a document of an analysis that the database does not have. The delete of an analysis MUST delete its document. A document is a copy: the log gives the same document again.

#### Scenario: A second document
- **WHEN** the store gets a new document of an analysis
- **THEN** the new one replaces the old one, and the same document again is a success

#### Scenario: A wrong digest
- **WHEN** the digest is not the one of the document
- **THEN** the answer is `retry`, and the stored document stays

#### Scenario: A deleted analysis
- **WHEN** the CLI deletes an analysis with a document, and the recorder then writes a document for it
- **THEN** the document is gone, and the answer is the `retry` of a late entry

### Requirement: The log adds no fact about a person
Outside the entry that the recorder signed, the log SHALL hold only hashes, random values, counts, signatures, the id of the analysis, the `eventId`, and the time at which the CLI made the log. It MUST NOT hold a name or an email address.

#### Scenario: The columns of a leaf
- **WHEN** an entry with an actor is in the log
- **THEN** the id of the actor is in the text of the entry only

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

### Requirement: The delete of an analysis is an erase
Each delete of an analysis SHALL append a signed `redact` of the analysis, erase its content in each log, and delete its row, in one transaction. A delete that fails MUST change none of them. The delete of an analysis with no entry in a log MUST append nothing and MUST need no signing key. The success of a delete that erases MUST outlive a loss of power, and it moves the anchor as each append does. A delete whose commit is good and whose flush fails has an answer of its own, and the person MUST get an error that says that the analysis is deleted and that a loss of power can bring it back.

Each caller SHALL say what it did with the history: it exported the leaves up to the one with a given hash, or it found no entry of the analysis in the log, and it exported the old document with a given chain hash, or it found none. Or the person gave the history up. When the newest leaf of the analysis is another one, when the log has no entry now, when the row has a document with another chain hash, or when a record of the analysis waits in the memory of the recorder, the delete MUST be an error with the reason, and it MUST change nothing. The caller MUST be able to tell this error from each other one, because it is proof that the row stays. The comparison MUST hold at the moment of the commit: also a record that the recorder takes during a signature of the delete stops it. With a history that the person gave up, the delete compares nothing.

The store SHALL also say if the log takes the erase of an analysis now. For an analysis with entries, it SHALL do the delete and take it back. Thus the answer MUST be an error for each condition that stops the delete: a key that is damaged or cannot be read, a damaged tree, a lost checkpoint, an anchor that the log does not contain, a database with no WAL, a database that takes no write, and a disk that refuses a flush. Two conditions stay: the check writes no page to the disk, thus only the delete finds a disk that takes no page, and only the delete compares the export. The check MUST NOT change the database or the anchor. It can make the signing key of a person who has none. For an analysis with no entry in the log, it is a success with no look at these.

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
- **WHEN** another process appends an entry of another analysis between the signature and the commit of a delete
- **THEN** the delete signs again on the new size, and the log is valid

#### Scenario: An entry after the export
- **WHEN** an entry of the analysis comes after its export, also between the signature and the commit of the delete, and also as the first entry of an analysis that had none
- **THEN** the delete is an error that says that the export does not have the newest entry, and the analysis, its entries, and the log stay

#### Scenario: A newer document after the export
- **WHEN** the recorder writes a newer document from before the log after the export, for an analysis with entries and for one with none
- **THEN** the delete is an error that says that the export does not have the newest record, and the analysis, its document, and the log stay

#### Scenario: A record during the signature
- **WHEN** the recorder takes a record of the analysis during a signature of the delete, and the record is only in memory
- **THEN** the delete is the same error, and the analysis and its entries stay
- **AND** a new delete after the record is in the database compares it with its export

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

### Requirement: The store proves the newest leaf of an analysis
The store SHALL give the proof of the newest leaf of an analysis: a checkpoint of the newest tree with a signature of the CLI, the inclusion proof of the leaf, a signed head claim, the id and the salt of the subject, and the hash of the leaf. The parts MUST be for one tree. An analysis with no entry gives no proof, and it needs no key. Before the signature, the store MUST make the same checks as an append: the anchor, the root of the stored tree, and the newest leaf of the analysis. It MUST also flush the log to the disk before the signature, because the proof leaves the database: after a loss of power, one key could else sign two trees of one size. The proof MUST NOT change the log or the anchor.

#### Scenario: Another process appends during the reads
- **WHEN** another process appends an entry of the analysis between the read of the checkpoint and the read of the newest leaf
- **THEN** the store reads the two again, and the proof is for the new tree

#### Scenario: A log that the store does not sign
- **WHEN** the log does not contain the anchored tree, or the root of the stored tree is not the one of the newest checkpoint
- **THEN** the answer is an error, and nothing is signed

#### Scenario: A disk that refuses the flush
- **WHEN** the disk refuses the flush of the log before the signature of a proof
- **THEN** the answer is an error, and nothing is signed

#### Scenario: No anchor
- **WHEN** the file of the anchor is absent, damaged, or cannot be read
- **THEN** the store gives the proof with a WARN, as an append does, and the file stays as it is
