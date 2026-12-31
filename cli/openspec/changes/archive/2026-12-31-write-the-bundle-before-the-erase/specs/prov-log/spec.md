## ADDED Requirements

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

## MODIFIED Requirements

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
