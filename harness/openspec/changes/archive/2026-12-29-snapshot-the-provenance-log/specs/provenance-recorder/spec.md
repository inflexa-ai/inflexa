## ADDED Requirements

### Requirement: A quiet analysis gets a snapshot

When the log took a fact of an analysis from a recorder, the recorder MUST make a snapshot of the analysis. It MUST NOT make it before 5 minutes after the last fact that the log took from it. A fact that the recorder sends again, a fact that the log took only in part, and a gap that the log refuses MUST NOT change this time. The newest leaf of the analysis at the start of the read MUST fix the end of the snapshot. The document MUST be the fold of each entry of the log from the first leaf through that leaf. The recorder MUST store the document with the host first, and then append one signed `snapshot` that names the digest of the document, the last entry, the version of the fold, and the version of the dialect. A snapshot of the same entries MUST be the same record, thus the log keeps it one time.

A snapshot is a copy of what the log holds. When the recorder cannot make one, it MUST write one record of the level warn and go on. It makes no second try before the next fact of the analysis.

#### Scenario: A run ends

- **WHEN** a run stores its last fact, and 5 minutes go by with no new one
- **THEN** the host has the document of all entries, and the log has one `snapshot` that names it

#### Scenario: A fact comes in the quiet time

- **WHEN** a fact comes 4 minutes after the last one
- **THEN** no snapshot is made before 5 minutes after the new fact, and it holds the two facts

#### Scenario: The log refuses a gap

- **WHEN** the log took a fact of an analysis, and it refuses a gap of the same analysis at each pass
- **THEN** a snapshot comes 5 minutes after the fact that the log took

#### Scenario: The log takes a part of the facts

- **WHEN** the log takes the first request of an analysis and gives no answer to the next one for 5 minutes
- **THEN** a snapshot holds the entries that the log took, and the other facts still wait

#### Scenario: The log takes a part of a large fact

- **WHEN** a fact needs two requests, and at each pass the log takes the first one and gives no answer to the second one
- **THEN** a snapshot of the entries that the log took comes 5 minutes after the last fact that it took whole

#### Scenario: Entries of another writer

- **WHEN** another process appended entries of the analysis to the log
- **THEN** the document holds these entries too

#### Scenario: Another writer goes on

- **WHEN** another process appends an entry each time that the recorder reads a page
- **THEN** the read ends at the leaf that was the newest one at its start, and the snapshot names no later entry

#### Scenario: Two recorders send facts of one analysis

- **WHEN** a recorder sent its last fact, and another one sends a fact 4 minutes later
- **THEN** each one makes a snapshot 5 minutes after its own last fact, and the two are correct

#### Scenario: Two versions of the dialect

- **WHEN** the log has a snapshot of the same entries with another version of the dialect
- **THEN** the log keeps the first one, and the diagnostics have one record of the level info and no warning

#### Scenario: Two processes make a snapshot of the same entries

- **WHEN** two recorders make a snapshot after the same last entry
- **THEN** the log has one `snapshot`, and neither recorder reports an error

#### Scenario: A damaged snapshot

- **GIVEN** a log whose newest snapshot names a document with a changed byte
- **WHEN** a new fact comes and the recorder makes the next snapshot
- **THEN** its document is the fold of all entries, and the damaged one has no effect on it

#### Scenario: Only gaps

- **WHEN** the log of an analysis has gaps and no entry
- **THEN** no document is stored and no snapshot is made

### Requirement: A snapshot never disagrees with its log

A snapshot is permanent, and a wrong one makes each later export of the analysis a conflict. The recorder MUST NOT sign a snapshot when a leaf is absent, when a leaf does not follow the one before it, when an envelope is not the one that its leaf commits, when a record has another kind, origin, or analysis than its leaf and its log, when a leaf has another subject key than the one before it, when the analysis is erased, when it cannot read a record, when the fold refuses an entry, or when the host gives no number of the newest leaf. The recorder does not examine the signatures of the entries, because the log did it before it took them.

#### Scenario: The host leaves out a leaf

- **WHEN** a page of the host has no leaf between two others, it gives the same page again, or it has no leaf before the end
- **THEN** no document is stored, no snapshot is signed, and the diagnostics have one warning

#### Scenario: A host that does not give the end

- **WHEN** a page of the host has no number of the newest leaf, or a number that is less than 0
- **THEN** the read ends, no document is stored, no snapshot is signed, and the diagnostics have one warning

#### Scenario: The host gives another envelope

- **WHEN** an envelope is not the one that its leaf commits
- **THEN** no document is stored and no snapshot is signed

#### Scenario: The host gives the log of another analysis

- **WHEN** the host answers with the leaves of the analysis B for the analysis A
- **THEN** no document is stored and no snapshot is signed

#### Scenario: An entry that no document can hold

- **WHEN** the log has an entry of another writer, and the fold refuses its content
- **THEN** no document is stored and no snapshot is signed

#### Scenario: A document that no reader takes

- **WHEN** the document needs more than 128 MiB of memory
- **THEN** the recorder stops the fold, and no snapshot is signed

### Requirement: A snapshot stops no fact

The recorder MUST send the facts of each analysis while it makes a snapshot. It MUST make one snapshot at a time. At a stop of the harness it MUST start no new snapshot, and it MUST NOT read another page for the one that it makes. After the limit of the stop it MUST start no request to the host or to the signer.

#### Scenario: The host does not answer the read

- **WHEN** the read of the log for a snapshot of the analysis A gets no answer, and a fact of B comes
- **THEN** the log has the fact of B before the time limit of the read ends

#### Scenario: The harness stops during a snapshot

- **WHEN** the harness stops while the recorder reads the log for a snapshot
- **THEN** the recorder reads no other page and signs no snapshot
