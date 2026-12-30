# prov-log-fold Specification

## Purpose

The fold makes the one document of an analysis from the signed entries of its log, with bytes that no order of arrival and no dependency can change. The capability also holds what a recorder needs to write such entries: the delta of one event, and the division of a large delta.

## Requirements

### Requirement: The arrival does not change the document

`createFoldV1` SHALL give a document and a report that depend on the set of the added entries only. The position in the log, the page of the read, a second delivery of one entry, and the division into parts SHALL have no effect.

#### Scenario: Two and three writers in each order

- **GIVEN** the entries of two or three writers, in one scope or in more scopes
- **WHEN** they are added in each order
- **THEN** each order gives the same document text and the same report

#### Scenario: An entry is delivered two times

- **WHEN** an entry is added a second time, at any point
- **THEN** the document and the report do not change

#### Scenario: A delta is divided

- **WHEN** the records of a delta are in parts, and the parts are added in any order among the other entries
- **THEN** the document and the report equal those of the whole delta

### Requirement: The key of an entry decides between two values

A single attribute (each formal attribute of PROV-JSON, `inflexa:status`, and `inflexa:durationMs`) SHALL have one value in the document. When entries give different values, the entry with the greatest key SHALL give the value, and for `prov:startTime` the entry with the smallest key. The key SHALL be (`scope`, `order`, `eventId`), with text compared by UTF-16 code units. For equal keys, the greatest canonical text SHALL give the value, and for `prov:startTime` the smallest.

#### Scenario: A late pause arrives after a completion

- **GIVEN** a pause with `order` 5 and a completion with `order` 9 of one run
- **WHEN** the pause arrives after the completion
- **THEN** the run has the status, the end time, and the duration of the completion

#### Scenario: A run starts two times

- **WHEN** two entries of one scope give two start times to one run
- **THEN** the run has the start time of the smaller `order`

#### Scenario: Two scopes write one attribute

- **GIVEN** two chats that download one file
- **THEN** the generation of the file names the activity of the greater scope, for each arrival

#### Scenario: Two events have one scope and one order

- **THEN** the greater `eventId` gives the status and also the end time

### Requirement: The fold loses no record and no value in silence

Records SHALL merge by section and id. Each attribute that is not single SHALL hold each value of each entry: the list as written when all entries give the same list, else the union, sorted by the canonical text of a value, with no duplicate. A list of one SHALL be written as its value, and an empty list SHALL be no attribute. Anonymous relations with equal content SHALL be one relation, with an id from one count for the document that depends on the content only. The report SHALL name each single attribute that got more than one value, one time.

#### Scenario: The golden history through the log

- **WHEN** each event of the golden history becomes a delta, and the deltas are folded
- **THEN** the document has the same statements as the golden document

#### Scenario: Two recorders have two versions

- **WHEN** two entries declare one agent with two versions
- **THEN** the agent has both versions, in the sorted order

#### Scenario: A list keeps its order

- **WHEN** one entry gives a list of tools, and a retry gives the same list
- **THEN** the document has the list as written

#### Scenario: An attribute is amended

- **WHEN** a completion replaces the status of a pause
- **THEN** the report names the section, the id, and the attribute

### Requirement: A snapshot and a tail give the full document or an error

The fold of a prefix SHALL be the snapshot text. A fold that starts from that text and gets the other entries SHALL give the document of the full history, or the error `history`. It SHALL give `history` only when an added entry has another value for a single attribute of the snapshot. The report of such a fold SHALL name only the attributes that the added entries amended.

A text SHALL be accepted as a snapshot when its own fold is the same text, and each other text SHALL give the error `snapshot`. The fold does not decide if a history of entries exists for the text. That trust comes from the signature and the digest of the snapshot, which the caller checks first.

#### Scenario: Each cut of a history

- **WHEN** a history is cut at any point, and the tail is added to the fold of the prefix
- **THEN** the result is the document of the full history, or the error `history`

#### Scenario: A union makes a document deeper than its deltas

- **GIVEN** an entry with the deepest value that a payload can hold, and an entry with another value of that attribute
- **WHEN** their document is used as a snapshot
- **THEN** the fold accepts it

#### Scenario: A run resumes after a snapshot

- **GIVEN** a snapshot that holds the pause of a run
- **WHEN** the completion of the run is added
- **THEN** the result is the error `history`

#### Scenario: A text is not a fold

- **WHEN** a text is not RFC 8785 text, has no prefix table, or has a section with no record
- **THEN** the result is the error `snapshot`

#### Scenario: A run ends before the snapshot and a run ends after it

- **GIVEN** a snapshot that holds a run with an amended status
- **WHEN** the entries of a second run with an amended status are added
- **THEN** the document is that of the full history, and the report names the second run only

#### Scenario: A tail with no amended attribute

- **WHEN** no two entries of a history give different values to a single attribute
- **THEN** no cut gives `history`

### Requirement: One delta decides its refusal

The fold SHALL refuse an entry for a reason in its own delta only, and `divideDelta` SHALL refuse the same deltas. The error SHALL have the path of a wrong thing, and when a delta has more than one, the path of one of them. The reasons are: a section or a record that is not an object, a `bundle`, a prefix outside the prefix table of the fold version, a blank node as an element or as the value of a formal attribute, a list in the list of an attribute, and a value that has no canonical text at its depth in a payload. A refused delta SHALL give no document, and the error SHALL name its `eventId`.

#### Scenario: Accepted deltas are never refused together

- **WHEN** `divideDelta` accepts two deltas, and the fold gets their parts
- **THEN** the fold gives a document

#### Scenario: An attribute has a list in its list

- **WHEN** a delta gives an attribute the value `[["a", "b"]]`, whose list of one has the text of two values
- **THEN** `divideDelta` and the fold refuse it, with the path of the attribute

#### Scenario: A delta binds a prefix to another IRI

- **WHEN** a delta binds `inflexa` to an IRI that is not the IRI of the fold version
- **THEN** `divideDelta` refuses it, before a signature
- **AND** the fold refuses an entry that holds it

### Requirement: No dependency changes the bytes in silence

The document SHALL be RFC 8785 text. The fold SHALL NOT import `tsprov`, and it SHALL NOT read `PROV_UNIFY_OPTIONS`. A golden corpus SHALL hold histories, with the text, the SHA-256, and the report of each document, and events with their deltas. It SHALL run in CI. The events SHALL cover each event type and each attribute that the kernel writes, and the histories SHALL give two values to each of these attributes and to each formal attribute of PROV-JSON. A published case SHALL NOT change. The delta of an event that a later kernel does not make any more SHALL stay as an entry that the fold accepts.

#### Scenario: The corpus runs in CI

- **WHEN** the tests of the kernel run
- **THEN** each history of the corpus gives its document byte for byte, and each event of the kernel gives its delta

#### Scenario: Another version of tsprov writes another delta

- **WHEN** a version of `tsprov` changes one byte of a delta
- **THEN** a test of the corpus fails

#### Scenario: A delta of an event that the kernel lost

- **GIVEN** the published golden history, with inputs that a user added and removed
- **WHEN** the fold reads its entries
- **THEN** the document is the published one, byte for byte

### Requirement: The document bounds the memory

The fold SHALL accept the entries one at a time, and it SHALL keep no entry. Its state SHALL grow with the document and not with the number of the entries.

#### Scenario: A long history of one document

- **WHEN** the entries of a history are added ten times
- **THEN** the state has about the size that it has after one time

### Requirement: The delta of one event depends on the event only

`applyProvEventDelta` SHALL give the delta of one event as a JSON object. It SHALL depend on the options of the model, the event, the filter of the host, and the names of the analysis that the caller gives, and on no earlier event. A `report_version_recorded` with `replaced` true SHALL give no generation, no attribution, and no specialization of the version, because an earlier entry holds them. An event that the kernel cannot apply SHALL give an error value.

#### Scenario: Two recorders write one event

- **WHEN** two recorders with different earlier events make the delta of one event
- **THEN** the two deltas have one canonical text

#### Scenario: An event with no analysis before it

- **WHEN** the first event of a log is the start of a run
- **THEN** its delta declares the analysis entity

#### Scenario: A version is recorded and then replaced

- **WHEN** the entries hold a `report_version_recorded` with `replaced` false and one with `replaced` true for one version
- **THEN** the document has one generation, one attribution, and one specialization of the version, and it has the two acts

#### Scenario: An event lacks its step

- **WHEN** a `file_written` with the generation `step` has no step
- **THEN** the result is the error `prov_apply_failed`

#### Scenario: A host changes its filter

- **WHEN** one event passes two filters
- **THEN** the two deltas have the same records and the same relations, and they differ only in the texts, `inflexa:leftOut`, and `inflexa:phiFilter`

### Requirement: A large delta divides by whole records

`divideDelta` SHALL give parts that each fit in the payload of one entry. All records of one id SHALL be in one part. The parts SHALL depend on the delta only, thus a retry gives the same parts. Each part SHALL be full: the first record of the next part does not fit in it. A delta whose records fit in one entry SHALL have one part with no `part` field. A record that does not fit, or a delta with more than 999 parts, SHALL give the error `too-large`.

#### Scenario: A delta above the limit

- **WHEN** a delta of 4 MiB is divided
- **THEN** each part gets a signature as an entry, and the fold of the parts equals the fold of the delta

#### Scenario: Two field orders of one delta

- **WHEN** a recorder divides one delta two times, with another order of its sections and its records
- **THEN** the parts are the same

#### Scenario: A record fills one entry

- **WHEN** one record of a delta has exactly the size of an entry, and the delta has a second record
- **THEN** each record has its own part

#### Scenario: A record above the limit

- **WHEN** one record is larger than the limit
- **THEN** the result is `too-large` with the path of the record
