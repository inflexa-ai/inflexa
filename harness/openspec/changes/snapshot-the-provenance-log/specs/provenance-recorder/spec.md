## ADDED Requirements

### Requirement: A quiet analysis gets a snapshot

When a recorder sent each kept fact of an analysis to the log, and it sent no other one for 60 seconds, it MUST make a snapshot. The newest leaf of the analysis at the start of the read MUST fix the end of the snapshot. The document MUST be the fold of each entry of the log from the first leaf through that leaf. The recorder MUST store the document with the host first, and then append one signed `snapshot` that names the digest of the document, the last entry, the version of the fold, and the version of the dialect. A snapshot of the same entries MUST be the same record, thus the log keeps it one time.

A snapshot is a copy of what the log holds. When the recorder cannot make one, it MUST write one record of the level warn and go on. It makes no second try before the next fact of the analysis.

#### Scenario: A run ends

- **WHEN** a run stores its last fact, and 60 seconds go by with no new one
- **THEN** the host has the document of all entries, and the log has one `snapshot` that names it

#### Scenario: A fact comes in the quiet time

- **WHEN** a fact comes 40 seconds after the last one
- **THEN** no snapshot is made before 60 seconds after the new fact, and it holds the two facts

#### Scenario: Entries of another writer

- **WHEN** another process appended entries of the analysis to the log
- **THEN** the document holds these entries too

#### Scenario: Another writer goes on

- **WHEN** another process appends an entry each time that the recorder reads a page
- **THEN** the read ends at the leaf that was the newest one at its start, and the snapshot names no later entry

#### Scenario: Two recorders send facts of one analysis

- **WHEN** a recorder sent its last fact, and another one sends a fact 40 seconds later
- **THEN** each one makes a snapshot 60 seconds after its own last fact, and the two are correct

#### Scenario: Two versions of the dialect

- **WHEN** the log has a snapshot of the same entries with another version of the dialect
- **THEN** the log keeps the first one, and the diagnostics have no warning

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

A snapshot is permanent, and a wrong one makes each later export of the analysis a conflict. The recorder MUST NOT sign a snapshot when a leaf is absent, when a leaf does not follow the one before it, when an envelope is not the one that its leaf commits, when a record has another kind, origin, or analysis than its leaf and its log, when the analysis is erased, or when it cannot read a record. The recorder does not examine the signatures of the entries, because the log did it before it took them.

#### Scenario: The host leaves out a leaf

- **WHEN** a page of the host has no leaf between two others, it gives the same page again, or it has no leaf before the end
- **THEN** no document is stored, no snapshot is signed, and the diagnostics have one warning

#### Scenario: The host gives another envelope

- **WHEN** an envelope is not the one that its leaf commits
- **THEN** no document is stored and no snapshot is signed

#### Scenario: The host gives the log of another analysis

- **WHEN** the host answers with the leaves of the analysis B for the analysis A
- **THEN** no document is stored and no snapshot is signed

#### Scenario: A document that no reader takes

- **WHEN** the document needs more than 128 MiB of memory
- **THEN** the recorder stops the fold, and no snapshot is signed

### Requirement: A snapshot stops no fact

The recorder MUST send the facts of each analysis while it makes a snapshot. It MUST make one snapshot at a time. At a stop of the harness it MUST start no new snapshot, and it MUST NOT read another page for the one that it makes.

#### Scenario: The host does not answer the read

- **WHEN** the read of the log for a snapshot of the analysis A gets no answer, and a fact of B comes
- **THEN** the log has the fact of B before the time limit of the read ends

#### Scenario: The harness stops during a snapshot

- **WHEN** the harness stops while the recorder reads the log for a snapshot
- **THEN** the recorder reads no other page and signs no snapshot
